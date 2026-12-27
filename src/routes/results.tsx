import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Headphones,
  Loader2,
  MapPin,
  Search,
  Star,
} from "lucide-react";
import { toast } from "sonner";
import { LoadingMessages } from "@/components/LoadingMessages";
import { MobileFrame } from "@/components/MobileFrame";
import { UnescoBadge } from "@/components/UnescoBadge";
import { isUnescoSite } from "@/lib/unesco";
import { reportClientError } from "@/lib/reportClientError";
import {
  attractionSlug,
  classifySearchQuery,
  detectQueryLanguage,
  fetchAttractions,
  fetchAttractionsWithMeta,
  fetchGuideFresh,
  fetchMoreAttractions,
  needsSignIn,
  setAttractionHint,
  type Attraction,
} from "@/lib/api";
import { usePreferredLanguage } from "@/hooks/usePreferredLanguage";
import { useLazyPlacePhoto } from "@/hooks/useLazyPlacePhoto";
import { useAuth } from "@/hooks/useAuth";
import { SignInPrompt } from "@/components/SignInPrompt";
import { useRequireSignIn } from "@/hooks/useRequireSignIn";
import { AttractionCardShell } from "@/components/AttractionCardShell";
import { AddToTripSheet } from "@/components/AddToTripSheet";
import { checkEmailVerified } from "@/components/EmailVerificationBanner";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { useSavedItems } from "@/hooks/useSavedItems";
import { isSaved, removeItem, saveItem } from "@/lib/savedStore";
import { getCachedGuide, onGuideCacheChange, removeCachedGuide } from "@/lib/guideCache";
import { useT } from "@/hooks/useT";

/**
 * URL state. Interest filtering moved to the attraction page (the bias
 * lives on the per-place guide, not the discovery list), so we no
 * longer surface it here. The `interests` key is kept in the URL
 * schema so old shared links don't crash validation, but it's ignored
 * on this page. The legacy `duration` filter (originally for audio-
 * guide length) was retired entirely — the guide now has a single
 * standard length.
 *
 * `page` drives client-side pagination — the full ≤30-item result set
 * is fetched once (and Supabase-cached in `cached_attractions` as a
 * single row), then sliced into PAGE_SIZE chunks here. URL-backed so
 * the browser back button steps through pages instead of jumping out
 * of /results.
 */
type Search = {
  q: string;
  interests?: string;
  page?: number;
};

/**
 * Pagination knobs. 10 results per page, capped at 3 pages — Beka's
 * spec: "10-ის მერე გადავიდეს შემდეგ ფეიჯზე, მაქსიმუმ შეიძლებოდეს 3
 * ფეიჯის ჩატვირთვა". The n8n /webhook/attractions prompt is asked to
 * return up to PAGE_SIZE * MAX_PAGES (= 30) attractions; anything past
 * that the LLM hands back is simply ignored on the client. The ceiling
 * lives here so a single source of truth drives both the prompt and
 * the slice — bumping PAGE_SIZE / MAX_PAGES is the only edit needed
 * to grow the catalogue (plus a one-line tweak to the n8n prompt's
 * "return up to N" instruction).
 */
const PAGE_SIZE = 10;
const MAX_PAGES = 3;
const MAX_RESULTS = PAGE_SIZE * MAX_PAGES;

/**
 * Resolves once the page is on screen and the device is online — right
 * away (after a short pause) if it already is. Used to retry a search
 * whose connection dropped while the app was in the background.
 */
function whenVisibleAndOnline(): Promise<void> {
  return new Promise((resolve) => {
    const ready = () => document.visibilityState === "visible" && navigator.onLine !== false;
    if (ready()) {
      setTimeout(resolve, 1000);
      return;
    }
    const check = () => {
      if (!ready()) return;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      resolve();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
  });
}

export const Route = createFileRoute("/results")({
  validateSearch: (search: Record<string, unknown>): Search => {
    const rawInterests = typeof search.interests === "string" ? search.interests : "";
    const rawPage =
      typeof search.page === "number"
        ? search.page
        : typeof search.page === "string"
          ? parseInt(search.page, 10)
          : 1;
    const page = Number.isFinite(rawPage) ? Math.min(MAX_PAGES, Math.max(1, rawPage)) : 1;
    // Interests + duration filters were retired from the discovery
    // page (the bias now lives on the per-attraction guide; duration
    // was retired entirely). Strip their stale empty entries from the
    // URL so /results?q=Tokyo doesn't render as
    // /results?q=Tokyo&interests=&page=1. We still accept `interests`
    // on parse so old shared links don't crash validation — it's just
    // silently dropped from the canonical URL.
    const out: Search = { q: typeof search.q === "string" ? search.q : "", page };
    if (rawInterests) out.interests = rawInterests;
    return out;
  },
  head: () => ({
    meta: [
      { title: "Search results — Lokali" },
      { name: "description", content: "Curated attractions matching your search across Tbilisi." },
      // Internal search results (2026-11-10): Search Console reported
      // /results and /results?q=London as "Soft 404". Search result pages
      // have nothing of their own to rank; links stay followable.
      { name: "robots", content: "noindex, follow" },
    ],
  }),
  component: ResultsPage,
});

function ResultsPage() {
  const { q, page = 1 } = Route.useSearch();
  const navigate = useNavigate();
  const t = useT();
  const preferredLanguage = usePreferredLanguage();
  // Auto-detect from the query itself so "Batumi" → en, "ბათუმი" → ka.
  // Without this, anonymous users fell back to Georgian regardless of
  // what they typed. Preferred language is used when the query is empty
  // or all punctuation.
  const language = detectQueryLanguage(q, preferredLanguage);

  const [results, setResults] = useState<Attraction[] | null>(null);
  const [loading, setLoading] = useState(true);
  /** Guests' daily allowance of new lists is used up — signing in gets one. */
  const [listNeedsSignIn, setListNeedsSignIn] = useState(false);
  // Background prefetch is in flight — drives the spinner on the
  // pagination dots so the user knows pages 2-3 are warming up.
  const [prefetching, setPrefetching] = useState(false);
  const [query, setQuery] = useState(q);
  // Tracks a canonical query WE wrote into the URL, so the search box
  // keeps the user's typed text and the fetch effect doesn't loop.
  const canonicalizedRef = useRef<string | null>(null);

  useEffect(() => {
    // Keep the box showing what the user typed — skip when WE rewrote q
    // to its canonical English form below.
    if (q !== canonicalizedRef.current) setQuery(q);
    let cancelled = false;
    setLoading(true);
    setListNeedsSignIn(false);
    setResults(null);
    setPrefetching(false);
    // Discovery list is unbiased — interest tilts only the per-place
    // guide on /attraction/$id. So no `interests` payload from here.
    // First call returns up to ~10 attractions. A background
    // fetchMoreAttractions() call kicks off as soon as page 1 lands,
    // and merges 20 more into state + cache so the user's first
    // search stays fast (~5-10s) while pages 2-3 still feel instant
    // by the time they tap Next.
    const startedAt = Date.now();
    const run = (attempt: number): Promise<void> =>
      fetchAttractionsWithMeta(q, language)
        .then(({ attractions, canonicalQuery }) => {
          if (cancelled) return;
          setResults(attractions);
          // Canonicalise the URL so "თბილისი" and "Tbilisi" share one
          // shareable ?q=Tbilisi address. The server already resolved the
          // canonical English name; we mirror it into the URL via replace
          // (no new history entry). The re-run with the canonical q gets
          // canonicalQuery === q back, so it never loops.
          if (
            canonicalQuery &&
            canonicalQuery !== q &&
            canonicalQuery !== canonicalizedRef.current
          ) {
            canonicalizedRef.current = canonicalQuery;
            navigate({
              to: "/results",
              search: { q: canonicalQuery, page },
              replace: true,
            });
          }
        })
        .catch((err: unknown): Promise<void> | void => {
          /* The connection itself dropped (no HTTP status — Safari says
           * "Load failed", Chrome "Failed to fetch"): try once more when
           * the app is back on screen and online. Beka 2026-12-13: an iOS
           * user searched "Athena", the list took 34 s to write, and the
           * request died at 33 s — iOS suspends an app about 30 s after
           * it goes to the background. The server finished and cached
           * the list anyway, so the second try is usually a cache hit.
           * One retry only, and only for this user's own search. */
          const status = (err as { status?: number } | null)?.status;
          if (attempt === 0 && status == null && err instanceof TypeError && !cancelled) {
            return whenVisibleAndOnline().then(() => (cancelled ? undefined : run(1)));
          }
          if (needsSignIn(err)) {
            if (!cancelled) {
              setListNeedsSignIn(true);
              setResults([]);
            }
            return;
          }
          /* Report BEFORE the early return. Beka 2026-10-15: "დღეს
           * დამიწერა AI temporary busy, მაგრამ ლოგებში ვერ ამოვიკითხე."
           *
           * This catch used to be `.catch(() => ...)` — it threw the
           * error away without even naming it, so a 502, a dead network,
           * the 120 s abort and malformed JSON all produced the same
           * toast and the same total silence in our logs. Every one of
           * those needs a different fix, and we could not tell them
           * apart.
           *
           * It also runs when `cancelled` is true (the user navigated
           * away mid-search), which is exactly when a real failure is
           * most likely to be dismissed as "they left". */
          reportClientError({
            where: "results:fetchAttractions",
            error: err,
            status: (err as { status?: number } | null)?.status ?? null,
            query: q,
            lang: language,
            durationMs: Date.now() - startedAt,
          });
          if (cancelled) return;
          // Friendly message instead of the raw "Request failed (502)".
          // The usual cause is the AI provider being overloaded / down.
          toast.error(t("toast.aiBusy"), {
            description: t("toast.aiBusyDesc"),
          });
          setResults([]);
        });
    // The first render is always English; the visitor's own language
    // arrives a moment later (useUiLang). Without this pause every
    // non-English visitor asked twice, in two languages — for a new
    // place that is two paid lists (Beka 2026-12-27).
    const timer = setTimeout(() => {
      void run(0).finally(() => {
        if (!cancelled) setLoading(false);
      });
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, language]);

  // pageCount stays at MAX_PAGES (3) regardless of how many rows
  // are loaded — pagination buttons always show 1/2/3 so the user
  // can click ahead and trigger on-demand fetch for that page.
  const pageCount = MAX_PAGES;
  const safePage = Math.min(MAX_PAGES, Math.max(1, page));
  const pagedResults = useMemo(() => {
    if (!results) return null;
    const start = (safePage - 1) * PAGE_SIZE;
    return results.slice(0, MAX_RESULTS).slice(start, start + PAGE_SIZE);
  }, [results, safePage]);

  // On-demand pagination. Page 1 always fires on mount via the
  // fetchAttractions() effect above; pages 2-3 only fetch when the
  // user actually clicks Next / 2 / 3. This replaces the previous
  // background-prefetch behaviour (which fired all 30 in one burst
  // right after page 1 landed) — the cumulative tokens-per-minute
  // routinely exceeded Anthropic Tier-1's 10K/min ceiling, so page 1
  // itself was being throttled by retries from the prefetch chunk.
  //
  // Trade-off: a user clicking Next pays the generation latency at
  // click time (~25-40 s on cold cache), but page 1 lands fast and
  // the bulk of users never request page 2/3.
  useEffect(() => {
    if (!results) return; // page 1 still loading
    if (results.length === 0) return;
    if (results.length >= MAX_RESULTS) return;
    // Already have enough rows for the requested page?
    const needed = safePage * PAGE_SIZE;
    if (results.length >= needed) return;
    // Don't double-fire while a fetch is already in flight.
    if (prefetching) return;

    let cancelled = false;
    setPrefetching(true);
    // Build the exclude list using the ENGLISH source names whenever
    // we have them (`name_en` is set on every row that went through
    // the translation pass). The /api/attractions extension call
    // forwards this list into Claude's prompt as "do not repeat" —
    // Claude generates against the English baseline, so a list of
    // localised names (e.g. "ძველი თბილისი", "Старый Тбилиси") never
    // matches and Claude keeps emitting the same first-10 attractions
    // again. Beka caught the page-2 prefetch returning duplicate
    // entries in Georgian / Russian locales for exactly this reason.
    // Falls back to `name` only when `name_en` is missing — i.e. the
    // English baseline path where no translation ran.
    const excludeNames = results.map((a) => a.name_en ?? a.name).filter(Boolean);
    // Fetch ONE page worth (10) instead of all-remaining. Smaller
    // generation payload = smaller translation chunk = lower chance
    // of hitting the rate limit on Tier-1.
    fetchMoreAttractions(q, language, excludeNames, PAGE_SIZE)
      .then((more) => {
        if (cancelled || more.length === 0) return;
        setResults((prev) => {
          if (!prev) return more.slice(0, MAX_RESULTS);
          const seen = new Set(prev.map((a) => a.name.trim().toLowerCase()));
          const fresh = more.filter((a) => {
            const n = a.name.trim().toLowerCase();
            if (!n || seen.has(n)) return false;
            seen.add(n);
            return true;
          });
          return [...prev, ...fresh].slice(0, MAX_RESULTS);
        });
      })
      .catch(() => {
        /* Silent — user stays on current page; pagination clamps */
      })
      .finally(() => {
        if (!cancelled) setPrefetching(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, language, safePage, results?.length]);

  // If the URL says page=3 but the data only has 1 page, rewrite the
  // URL so back/forward stays consistent. Replace (not push) so we
  // don't pollute history with a redirect step.
  useEffect(() => {
    if (!results) return;
    if (page === safePage) return;
    navigate({
      to: "/results",
      search: (prev: Record<string, unknown>) => ({ ...prev, q, page: safePage }),
      replace: true,
    });
  }, [results, page, safePage, q, navigate]);

  const goToPage = (next: number) => {
    const clamped = Math.min(pageCount, Math.max(1, next));
    if (clamped === safePage) return;
    navigate({
      to: "/results",
      search: (prev: Record<string, unknown>) => ({ ...prev, q, page: clamped }),
    });
    // Scroll back to the top so page 2 doesn't dump the user mid-list.
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const next = query.trim();
    if (!next) return;
    // Stage-0 classifier — same UX rule HomeScreen.submitSearch uses:
    // a typed landmark name routes straight to /attraction/<slug>,
    // and only city / region / country queries refresh /results.
    const result = await classifySearchQuery(next);
    if (result.kind === "attraction" && result.slug && result.name) {
      setAttractionHint(result.slug, {
        name: result.name,
        ...(result.city ? { city: result.city } : {}),
      });
      navigate({ to: "/attraction/$id", params: { id: result.slug } });
      return;
    }
    // New search → reset to page 1.
    navigate({
      to: "/results",
      search: { q: next, page: 1 },
    });
  };

  return (
    <MobileFrame>
      <div className="relative min-h-full bg-background pb-16 text-foreground">
        {/* Header — tightened per Beka's request: top padding cut from
            pt-12 to pt-7 (still clears the iOS notch but stops wasting
            space), buttons h-9 instead of h-10, search field py-2
            instead of py-2.5, and the meta line moved from mt-3 to
            mt-2. Net trim ≈ 30 px without changing the layout. */}
        <header className="sticky top-0 z-30 border-b border-border bg-background/85 px-6 pt-7 pb-3 backdrop-blur-xl">
          <div className="flex items-center gap-2.5">
            <Link
              to="/"
              aria-label={t("nav.back")}
              className="grid h-9 w-9 place-items-center rounded-full border border-border bg-card transition-smooth hover:bg-secondary"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
            <form
              onSubmit={submit}
              className="flex flex-1 items-center gap-2.5 rounded-full border border-border bg-card px-3.5 py-2 shadow-soft"
            >
              <Search className="h-4 w-4 text-muted-foreground" strokeWidth={2.2} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("results.placeholder")}
                // 200-char cap — keeps a paste of 50 KB of text from
                // flooding the n8n / Claude call. A real city name or
                // landmark stays well under this; the limit kicks in
                // only on accidental / abuse input.
                maxLength={200}
                className="flex-1 bg-transparent text-[13px] placeholder:text-muted-foreground focus:outline-none"
              />
            </form>
          </div>
          {/* Count line removed per Beka — "30 results for 'Bangkok'"
              felt like noise once the rest of the row already shows
              the query in the search field. The "Searching…" status
              still surfaces while loading. */}
          {loading && (
            <p className="mt-2 text-[10.5px] uppercase tracking-[0.2em] text-muted-foreground">
              {t("results.searching")}
            </p>
          )}
        </header>

        {/* Body */}
        <section className="px-6 pt-4">
          {loading && (
            <>
              <LoadingMessages className="mb-4 mt-2" />
              <SkeletonList />
            </>
          )}

          {!loading &&
            results &&
            results.length === 0 &&
            (listNeedsSignIn ? <SignInPrompt className="mt-8" /> : <EmptyState query={q} />)}

          {!loading && results && results.length > 0 && (
            <>
              {/* If we're fetching the next page on demand and don't
                  have its rows yet, swap in the skeleton + loading
                  messages so the user sees progress instead of an
                  empty list while the new chunk arrives. */}
              {prefetching && pagedResults && pagedResults.length === 0 ? (
                <>
                  <LoadingMessages className="mb-4 mt-2" />
                  <SkeletonList />
                </>
              ) : (
                <div className="flex flex-col gap-3">
                  {pagedResults?.map((a, i) => (
                    <ResultCard
                      // Stable key across pages: `${name}-${absoluteIndex}`,
                      // so React doesn't re-mount cards on a page swap.
                      key={`${a.name}-${(safePage - 1) * PAGE_SIZE + i}`}
                      attraction={a}
                      index={i}
                      language={language}
                      cityContext={q}
                    />
                  ))}
                </div>
              )}

              <Pagination
                page={safePage}
                pageCount={pageCount}
                onChange={goToPage}
                prefetching={prefetching}
                label={t("results.pageLabel", { n: safePage, total: pageCount })}
                prevLabel={t("results.prev")}
                nextLabel={t("results.next")}
                navLabel={t("results.pagination")}
                pageButtonLabel={(n) => t("results.goToPage", { n })}
              />
            </>
          )}
        </section>
      </div>
    </MobileFrame>
  );
}

/**
 * Pagination strip — Prev / page-number dots / Next. Renders only when
 * pageCount > 1 (single-page result sets get nothing extra). Numbered
 * dots are tappable so the user can jump straight to a page; chevrons
 * step ±1. Disabled state on the edge buttons keeps tap targets but
 * dims them so it's clear nothing happens.
 */
function Pagination({
  page,
  pageCount,
  onChange,
  prefetching,
  label,
  prevLabel,
  nextLabel,
  navLabel,
  pageButtonLabel,
}: {
  page: number;
  pageCount: number;
  onChange: (next: number) => void;
  // Background prefetch in flight. Renders a faded "ghost" dot for
  // each not-yet-loaded page so the user sees pagination is on the
  // way — Beka picked the prefetch path specifically so the user
  // never waits when they click Next.
  prefetching: boolean;
  label: string;
  prevLabel: string;
  nextLabel: string;
  /** aria-label for the surrounding <nav> (e.g. "Pagination") */
  navLabel: string;
  /** aria-label per page button — receives the page number as `n` */
  pageButtonLabel: (n: number) => string;
}) {
  const atStart = page <= 1;
  const atEnd = page >= pageCount;
  // While prefetching, show a placeholder for every page slot up to
  // MAX_PAGES so the strip's footprint doesn't pop wider once the
  // 20 extra results land.
  const totalSlots = prefetching ? Math.max(pageCount, MAX_PAGES) : pageCount;
  return (
    <nav aria-label={navLabel} className="mt-6 flex flex-col items-center gap-3 pb-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onChange(page - 1)}
          disabled={atStart}
          aria-label={prevLabel}
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-card text-foreground transition-smooth hover:border-primary/40 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        {Array.from({ length: totalSlots }, (_, i) => i + 1).map((p) => {
          const active = p === page;
          const ghost = p > pageCount; // not yet available — prefetching
          return (
            <button
              key={p}
              type="button"
              onClick={() => onChange(p)}
              disabled={ghost}
              aria-label={pageButtonLabel(p)}
              aria-current={active ? "page" : undefined}
              className={`h-10 min-w-[40px] rounded-full border px-3 text-[13px] font-bold transition-smooth ${
                active
                  ? "border-primary/60 bg-gradient-gold text-primary-foreground shadow-glow"
                  : ghost
                    ? "border-dashed border-border/60 bg-transparent text-muted-foreground/40 cursor-wait"
                    : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"
              }`}
            >
              {p}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => onChange(page + 1)}
          disabled={atEnd && !prefetching}
          aria-label={nextLabel}
          className="grid h-10 w-10 place-items-center rounded-full border border-border bg-card text-foreground transition-smooth hover:border-primary/40 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <p className="flex items-center gap-2 text-[10.5px] uppercase tracking-[0.18em] text-muted-foreground">
        {label}
        {prefetching && (
          <span className="inline-flex items-center gap-1 text-primary/80">
            <Loader2 className="h-2.5 w-2.5 animate-spin" />
          </span>
        )}
      </p>
    </nav>
  );
}

/**
 * Result card modeled on the Time Machine cards (TimeMachine.tsx). The
 * collapsed row is a compact image + title + meta strip; tapping the
 * row (or the chevron) reveals chips, a short story-style blurb, the
 * full description, and three actions: Save, Download, Details. The
 * Details button is a real Link → /attraction/$id (opens the rich
 * narrated page); Save/Download mutate local state.
 *
 * The score progress bar from Time Machine is intentionally omitted —
 * Beka asked for a calmer card now that the per-attraction "appeal
 * score" isn't shown anywhere else in the product.
 */
/**
 * Exported so the city detail page (/destinations/$slug) can reuse
 * the same Save / Download / Details card. Beka asked for the city
 * page's attraction list to look identical to /results — same card
 * shell, same buttons, same UNESCO badge, same offline pill — so
 * the user doesn't experience two different interaction shapes for
 * the same thing.
 */
export function ResultCard({
  attraction,
  index,
  language,
  cityContext,
}: {
  attraction: Attraction;
  index: number;
  language: string;
  // The user's original search query (e.g. "Batumi"). Passed to Google
  // Places to disambiguate generic attraction names.
  cityContext: string;
}) {
  /* Slug from the ENGLISH name, never the translated one. Beka
   * 2026-11-07: he searched "Side, Turkey" with the UI in Russian and
   * every tap burned a fresh 40-s Sonnet generation. Cause found in
   * his own data: Gemini translates the `name` field (deliberately —
   * cards must read in the user's language), and for Side it renders
   * the PLACE name as the adjective "боковой" (lateral):
   *
   *     Side Museum      → Боковой музей
   *     Side Mosque      → Боковая мечеть
   *     Side Lighthouse  → Боковой маяк
   *
   * The slug became the Russian string, so /attraction/$id carried it,
   * /api/guide received it, and normalizeToCanonicalEnglish round-
   * tripped it back as "bokovaya mosque" / "bokovoy lighthouse" —
   * names of places that do not exist. Cache miss every time, and the
   * junk row can never be hit again (20 taps that morning → 12 rows
   * with hit_count 1). Two of them resolved to the WRONG REAL PLACE:
   * "Храм Афины" (Temple of Athena, in Side) became Athens' Parthenon,
   * and the Vespasian Gate became Rome's Arch of Titus — so the guide
   * he heard was about the wrong country.
   *
   * `name_en` is preserved on every translated row by
   * translateAttractionsPayload for exactly this purpose, and the
   * photo lookup below already uses it (the Statue-of-Liberty fix).
   * The slug was the one technical handle still reading `name`.
   *
   * Changing this changes the URL for non-English users, which is
   * correct and also makes it shareable: a Russian and an English
   * visitor now land on the same /attraction/side-museum. */
  const slug = useMemo(
    () => attractionSlug(attraction.name_en ?? attraction.name),
    [attraction.name_en, attraction.name],
  );
  const online = useOnlineStatus();
  const savedItems = useSavedItems();
  /* The slug this card used BEFORE the English-name fix above. Anything
   * a non-English user saved until now is keyed by it, so without this
   * check their saved places would show an empty heart the first time
   * they see this build and could be saved a second time under the new
   * slug. Recognise both; new saves use `slug`. Identical strings for
   * English rows, where name_en is absent. */
  const legacySlug = useMemo(() => attractionSlug(attraction.name), [attraction.name]);
  const isFav =
    savedItems.some((s) => s.id === slug || s.id === legacySlug) ||
    isSaved(slug) ||
    isSaved(legacySlug);
  const t = useT();

  const [open, setOpen] = useState(false);

  // n8n-supplied image_url wins; otherwise lazily fetch from
  // Google / Wikipedia via the shared hook. Use the English name
  // when present — translated names like "თავისუფლების ქანდაკება"
  // misfired the photo lookup against Tbilisi's Freedom Square
  // instead of New York's Statue of Liberty. name_en is set by
  // translateAttractionsPayload on every translated row; English
  // baseline rows fall back to `name`.
  const fetched = useLazyPlacePhoto(attraction.name_en ?? attraction.name, {
    cityHint: cityContext,
    skip: !!attraction.image_url,
  });
  // <img onError> fires when the resolved URL 404s in the browser
  // (CDN miss, Wikipedia removed the file, etc.) — flip this and the
  // card falls back to the MapPin placeholder.
  const [imgFailed, setImgFailed] = useState(false);
  const photo = imgFailed ? null : (attraction.image_url ?? fetched);

  // The name every guide-cache operation on this card uses: the
  // lookup, the download, the un-download. English where we have it,
  // so all three agree with each other AND with what the attraction
  // page writes — see the note on `slug` above.
  const guideName = attraction.name_en ?? attraction.name;

  // Live "Offline" state — flips when a download finishes / cache cleared.
  const [cached, setCached] = useState(false);
  useEffect(() => {
    const refresh = () => setCached(!!getCachedGuide(guideName, language));
    refresh();
    return onGuideCacheChange(refresh);
  }, [guideName, language]);

  const [downloading, setDownloading] = useState(false);
  const [showTripSheet, setShowTripSheet] = useState(false);
  const { user } = useAuth();
  const requireSignIn = useRequireSignIn();

  const toggleSave = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isFav) {
      // Both keys — `isFav` accepts either, so un-saving has to clear
      // either, or a pre-fix save becomes impossible to remove here.
      removeItem(slug);
      if (legacySlug !== slug) removeItem(legacySlug);
      toast(t("toast.removedFromSaved"));
      return;
    }
    // Sign-in gate first — Beka's spec: no save without a session.
    // Anonymous mode counts; only the fully-signed-out path is blocked.
    if (!requireSignIn(user, "save")) return;
    // Email-verification gate next — keeps the saved store from
    // collecting orphan items the user can't sync until they confirm
    // their email. Anonymous + OAuth users pass this one too.
    if (!checkEmailVerified(user, t)) return;
    saveItem({
      id: slug,
      name: attraction.name,
      language,
      savedAt: Date.now(),
      attraction: { ...attraction, image_url: photo ?? attraction.image_url },
    });
    // Inline the resolved hero photo as a data URL so the /saved
    // tab can render the thumbnail when offline.
    void import("@/lib/savedStore").then(({ attachPhotoToSavedItem }) => {
      void attachPhotoToSavedItem(slug, photo ?? attraction.image_url ?? null);
    });
    toast.success(t("toast.saved"), {
      description: t("toast.savedDesc"),
    });
    // Offer to file it into a trip — the same sheet the attraction
    // page's Save opens. Beka 2026-11-08: "მოძიებული ლისტიდან რომ Save
    // ღილაკს, არ მიჩვენებს რომელ ტრიპში ჩავიწერო… დაამატე ლისტიდან
    // Save-ზე იგივე ფუნქციონალი." Same rule as there: any session
    // (which requireSignIn above has already guaranteed).
    if (user) setShowTripSheet(true);
  };

  const downloadOffline = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // UN-download path — clicking a cached tile clears the offline
    // script so the user can free space + force a re-fetch later.
    // No auth gate on the remove path (you should always be able to
    // delete YOUR cache). Beka caught the tile stuck on with no way
    // back.
    if (cached) {
      removeCachedGuide(guideName, language);
      setCached(false);
      toast(t("toast.removedFromOffline"));
      return;
    }
    // Sign-in gate for fresh downloads.
    if (!requireSignIn(user, "download")) return;
    if (!online) {
      toast.error(t("toast.youreOffline"), { description: t("toast.youreOfflineDesc") });
      return;
    }
    // Email-verification gate — offline downloads tie back to an
    // account once we wire cloud sync, so we want the email
    // confirmed before users start filling up the cache.
    if (!checkEmailVerified(user, t)) return;
    setDownloading(true);
    try {
      // English name for the FETCH (same reason as `slug` above — the
      // translated one mints a junk cache row for a place that does
      // not exist), translated name for what the user is told.
      const script = await fetchGuideFresh(guideName, language);
      if (script) {
        toast.success(t("toast.downloaded"), { description: attraction.name });
        setCached(true);
      } else {
        toast.error(t("toast.noGuide"));
      }
    } catch {
      toast.error(t("toast.downloadFailed"), {
        description: t("toast.tryAgain"),
      });
    } finally {
      setDownloading(false);
    }
  };

  // Story-style teaser preference: insider_desc → outside_desc → "".
  // Long-form description preference: description → outside_desc.
  // We split them so the italic teaser at the top reads like a vivid
  // first-line and the regular paragraph below carries the facts.
  const teaser =
    (typeof attraction.insider_desc === "string" && attraction.insider_desc) ||
    (typeof attraction.outside_desc === "string" && attraction.outside_desc) ||
    "";
  const description =
    attraction.description ||
    (typeof attraction.outside_desc === "string" &&
      attraction.outside_desc !== teaser &&
      attraction.outside_desc) ||
    "";

  const typeChip = typeof attraction.type === "string" && attraction.type ? attraction.type : null;
  const cityChip = cityContext || null;

  return (
    <>
      <AttractionCardShell
        open={open}
        onToggle={() => setOpen((v) => !v)}
        photo={photo}
        imgAlt={attraction.name}
        onImgError={() => setImgFailed(true)}
        animationStyle={{
          animation: `float-up 0.5s ${index * 0.06 + 0.05}s var(--transition-smooth) both`,
        }}
        toggleLabel={{ collapse: t("card.collapse"), expand: t("card.expand") }}
        topPill={
          cached ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-background/70 px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.14em] text-primary backdrop-blur-md">
              <Download className="h-2.5 w-2.5" /> {t("card.offline")}
            </span>
          ) : undefined
        }
        titleContent={
          <>
            <div className="flex items-center gap-2">
              <h3
                className="truncate text-[16px] font-semibold leading-tight text-foreground"
                style={{ fontFamily: "'Playfair Display', ui-serif, Georgia, serif" }}
              >
                {attraction.name}
              </h3>
              {isUnescoSite(attraction.name_en ?? attraction.name, {
                city: cityChip,
                type: attraction.type ?? attraction.category,
                description: attraction.outside_desc ?? attraction.description,
              }) && <UnescoBadge />}
            </div>
            <p className="my-1.5 inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
              <Headphones className="h-2.5 w-2.5" /> {t("card.audioGuide")}
            </p>
            <div className="flex flex-wrap items-center gap-2.5 text-[11px] text-muted-foreground">
              {attraction.duration && (
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-2.5 w-2.5" /> {attraction.duration}
                </span>
              )}
              {typeof attraction.rating === "number" && (
                <span className="inline-flex items-center gap-1 text-primary">
                  <Star className="h-2.5 w-2.5 fill-primary" /> {attraction.rating.toFixed(2)}
                </span>
              )}
              {cityChip && (
                <span className="inline-flex items-center gap-1">
                  <MapPin className="h-2.5 w-2.5" /> {cityChip}
                </span>
              )}
            </div>
          </>
        }
        actionCount={3}
        actions={
          <>
            <button
              onClick={toggleSave}
              aria-pressed={isFav}
              className={`flex flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-center text-[9px] font-semibold uppercase leading-tight tracking-[0.1em] transition-smooth whitespace-normal break-words ${
                isFav
                  ? "border-primary/60 bg-primary/15 text-primary"
                  : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"
              }`}
            >
              {isFav ? (
                <BookmarkCheck className="h-4 w-4 fill-current" />
              ) : (
                <Bookmark className="h-4 w-4" />
              )}
              {isFav ? t("card.saved") : t("card.save")}
            </button>

            <button
              onClick={downloadOffline}
              disabled={downloading}
              className={`flex flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-center text-[9px] font-semibold uppercase leading-tight tracking-[0.1em] transition-smooth whitespace-normal break-words ${
                cached
                  ? "border-primary/60 bg-primary/15 text-primary"
                  : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"
              } disabled:cursor-wait disabled:opacity-70`}
            >
              {downloading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : cached ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              {downloading ? t("card.saving") : cached ? t("card.offline") : t("card.download")}
            </button>

            <Link
              to="/attraction/$id"
              params={{ id: slug }}
              // Stash the city + photo hint in sessionStorage so the
              // attraction page renders the right slide-1 photo and
              // disambiguates the right city without dragging them
              // through the URL. Without `city` the photo lookup runs
              // city-blind and generic names like "Grand Palace"
              // resolve to a Tbilisi-area restaurant because the
              // Google Places key has Tbilisi region bias.
              onClick={(e) => {
                e.stopPropagation();
                setAttractionHint(slug, {
                  name: attraction.name,
                  // The English baseline travels WITH the hint. Without
                  // it the attraction page only ever saw the translated
                  // `name` and sent that to /api/guide — see the note on
                  // `slug` above for what "Side Mosque" came back as.
                  // The page prefers this for every technical handle
                  // (guide fetch, photo lookup, museum match) and keeps
                  // `name` for what the user reads.
                  ...(attraction.name_en ? { name_en: attraction.name_en } : {}),
                  city: cityContext,
                  ...(photo ? { photo } : {}),
                });
              }}
              className="flex flex-col items-center justify-center gap-1 rounded-xl bg-gradient-gold px-2 py-2.5 text-center text-[9px] font-semibold uppercase leading-tight tracking-[0.1em] text-primary-foreground shadow-glow transition-smooth hover:scale-[1.02] whitespace-normal break-words"
            >
              <ArrowRight className="h-4 w-4" />
              {t("card.details")}
            </Link>
          </>
        }
        body={
          <div className="border-t border-border px-4 pb-4 pt-4 mt-3">
            {(typeChip || cityChip) && (
              <div className="flex flex-wrap items-center gap-2">
                {typeChip && (
                  <span className="rounded-full border border-border bg-secondary/40 px-2.5 py-1 text-[9.5px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                    {typeChip}
                  </span>
                )}
                {cityChip && (
                  <span className="rounded-full border border-border bg-secondary/40 px-2.5 py-1 text-[9.5px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                    {cityChip}
                  </span>
                )}
              </div>
            )}

            {description && (
              <p className="mt-3 text-[12px] leading-[1.55] text-muted-foreground">{description}</p>
            )}
            {teaser && (
              <p className="mt-2 text-[12.5px] italic leading-[1.55] text-foreground/80">
                {teaser}
              </p>
            )}
          </div>
        }
      />
      {showTripSheet && user && (
        // Same place shape the attraction page sends, so a trip item
        // added from the list is indistinguishable from one added from
        // the detail page: the English-name slug, the city the search
        // was for, the photo the card is already showing.
        <AddToTripSheet
          place={{
            slug,
            name: attraction.name,
            city: (typeof attraction.city === "string" && attraction.city) || cityContext || null,
            imageUrl: photo ?? attraction.image_url ?? null,
            lat: typeof attraction.lat === "number" ? attraction.lat : null,
            lng: typeof attraction.lng === "number" ? attraction.lng : null,
          }}
          onClose={() => setShowTripSheet(false)}
        />
      )}
    </>
  );
}

function SkeletonList() {
  return (
    <div className="flex flex-col gap-3">
      {[0, 1, 2, 3].map((i) => (
        <div
          key={i}
          className="overflow-hidden rounded-2xl border border-border/60 bg-card"
          style={{ animation: `float-up 0.4s ${i * 0.06}s var(--transition-smooth) both` }}
        >
          <div className="flex items-center gap-3 p-3">
            <div className="h-[100px] w-[100px] shrink-0 animate-pulse rounded-xl bg-secondary" />
            <div className="flex flex-1 flex-col gap-2 pt-1">
              <div className="h-3.5 w-3/5 animate-pulse rounded bg-secondary" />
              <div className="h-3 w-2/5 animate-pulse rounded bg-secondary/70" />
              <div className="h-3 w-4/5 animate-pulse rounded bg-secondary/50" />
            </div>
            <div className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-secondary/70" />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyState({ query }: { query: string }) {
  const t = useT();
  return (
    <div className="mt-10 text-center">
      <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-card">
        <Search className="h-5 w-5 text-muted-foreground" />
      </div>
      <h2 className="mt-5 font-display text-[22px] text-foreground">{t("results.empty")}</h2>
      <p className="mt-2 px-6 text-[12.5px] text-muted-foreground">
        {t("results.emptyHelp", { query })}
      </p>
      <Link
        to="/"
        className="mt-6 inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-foreground transition-smooth hover:border-primary/40"
      >
        {t("results.backHome")}
      </Link>
    </div>
  );
}
