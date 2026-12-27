import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import "leaflet/dist/leaflet.css";
import { destroyLeafletMap } from "@/lib/destroyLeafletMap";
import {
  ArrowLeft,
  MapPin,
  Star,
  Clock,
  Play,
  Pause,
  Square,
  Rewind,
  FastForward,
  RotateCcw,
  X,
  Loader2,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Download,
  Lightbulb,
  Eye,
  Compass,
  Camera,
  Coffee,
  Shirt,
  Timer,
  BookOpen,
  Info,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Flag,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { LoadingMessages } from "@/components/LoadingMessages";
import { SignInPrompt } from "@/components/SignInPrompt";
import { rememberPageForSignIn } from "@/lib/afterSignIn";
import { startNarration } from "@/lib/narrationPlayer";
import { MobileFrame } from "@/components/MobileFrame";
import { UnescoBadge } from "@/components/UnescoBadge";
import { PracticalInfo } from "@/components/PracticalInfo";
import { GuideRating } from "@/components/GuideRating";
import { noteLocationViewed } from "@/lib/reviewPrompt";
import { READING_SIZES, setReadingStep, useReadingSize, useReadingStep } from "@/lib/readingSize";
import { isUnescoSite } from "@/lib/unesco";
import { LANGUAGE_COUNT_LABEL } from "@/lib/languages";
import {
  attractionSlug,
  detectQueryLanguage,
  fetchAttractions,
  fetchGuideData,
  fetchGuideFresh,
  needsSignIn,
  fetchMuseumHighlights,
  fetchPlaceDetails,
  fetchPlacePhoto,
  getAttractionHint,
  setAttractionHint,
  unslugAttraction,
  reportGuide,
  type Attraction,
  type GuideData,
  type MuseumHighlight,
  type PlaceDetails,
} from "@/lib/api";
import { whenHuman } from "@/lib/humanSignal";
import { authHeader } from "@/lib/authHeader";
import { findMuseumByName, type Museum } from "@/lib/topMuseums";
import { usePreferredLanguage } from "@/hooks/usePreferredLanguage";
import { getSaved, isSaved, removeItem, saveItem, updateItem } from "@/lib/savedStore";
import { useSavedItems } from "@/hooks/useSavedItems";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { useAuth } from "@/hooks/useAuth";
import { useLazyPlacePhoto, useLazyPlaceGallery } from "@/hooks/useLazyPlacePhoto";
import { useRequireSignIn, showSignInToast } from "@/hooks/useRequireSignIn";
import { haptic } from "@/lib/haptics";
import {
  audioId as makeAudioId,
  deleteGalleryImages,
  deleteOfflineItem,
  fetchAndCacheGallery,
  fetchAndCacheTour,
  getAudioBlobUrl,
  scriptId as makeScriptId,
} from "@/lib/offlineStore";
import { resolveAzureVoice } from "@/lib/azureVoices";
import { AddToTripSheet } from "@/components/AddToTripSheet";
import { supabase } from "@/integrations/supabase/client";
import {
  getCachedGuide,
  getCachedGuideData,
  looksUntranslated,
  onGuideCacheChange,
  removeCachedGuide,
} from "@/lib/guideCache";
import { DEFAULT_INTEREST, INTERESTS } from "@/lib/interests";
import { useT } from "@/hooks/useT";

type Search = { name?: string; city?: string; photo?: string };

/**
 * Dedupe museum highlights so the same artwork doesn't render
 * multiple times (Beka caught Louvre returning 6 entries for
 * Raft of the Medusa: "(study)", "(sketch by Géricault)", "(final
 * monumental canvas)", "(preparatory study with color)",
 * "(watercolor study)" — all the same painting).
 *
 * Normalisation: strip parenthetical suffixes, lowercase, drop
 * non-alphanumerics. Two entries that normalise to the same key
 * collapse into one — first occurrence wins, in the order Claude
 * returned them (which is also the order the prompt asks for —
 * icons first, then second-tier, then deep cuts).
 *
 * The prompt now forbids variant entries, but this guardrail
 * catches stale cached_museum_highlights rows from before the
 * UNIQUENESS section was added, and protects against any future
 * regression.
 */
function dedupeHighlights(items: MuseumHighlight[]): MuseumHighlight[] {
  const seen = new Set<string>();
  const out: MuseumHighlight[] = [];
  for (const h of items) {
    const raw = (h.name_en ?? h.name ?? "").trim();
    // Strip everything from the first `(` onward — "Raft of the
    // Medusa (study)" and "Raft of the Medusa (final canvas)"
    // both collapse to "raft of the medusa".
    const stripped = raw.replace(/\s*\([^)]*\)\s*$/g, "").trim();
    const key = stripped
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

/**
 * Extract the Wikimedia Commons base filename from a URL so that
 * the originalimage URL (`commons/X/Y/Louvre_Pyramid.jpg`) and the
 * srcset thumb URL (`commons/thumb/X/Y/Louvre_Pyramid.jpg/1280px-…`)
 * dedupe against each other in the hero carousel.
 *
 * Returns null when the URL isn't a Wikimedia Commons file we can
 * parse — the caller falls back to raw-URL dedupe in that case.
 */
function commonsBaseFilename(url: string): string | null {
  // Matches both:
  //   /wikipedia/commons/3/35/Louvre_Pyramid.jpg              (original)
  //   /wikipedia/commons/thumb/3/35/Louvre_Pyramid.jpg/…      (thumb)
  // The leading two path segments after `commons` are a one-char
  // shard + two-char shard (md5 prefix of the filename) — Wikimedia's
  // upload convention. We just want the filename that follows.
  const m = url.match(
    /\/wikipedia\/commons\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+\.(?:jpe?g|png|webp|gif))/i,
  );
  return m ? m[1].toLowerCase() : null;
}

export const Route = createFileRoute("/attraction/$id")({
  validateSearch: (search: Record<string, unknown>): Search => ({
    name: typeof search.name === "string" ? search.name : undefined,
    // City context — passed by /results when the user searched for a
    // city (e.g. "Bangkok"). The photo lookup uses this to disambiguate
    // names that resolve to the wrong country without context (Beka
    // caught "Grand Palace" matching a local restaurant in Tbilisi
    // because the Google Places key has Tbilisi region bias and we
    // weren't sending the actual destination city).
    city: typeof search.city === "string" ? search.city : undefined,
    // Photo URL handed over by the page that linked here (Results
    // card, Home museum strip, Saved row, city-detail attractions
    // list). When set, this URL becomes slide 1 of the hero
    // carousel so the click-through visually continues whatever
    // photo the user just tapped — no jarring swap to a different
    // angle of the same place. Beka's spec, 2026-05-20: "let the
    // user land on the same photo they came from". Empty / absent
    // is fine; the carousel still falls back to the gallery and
    // single-photo lookup chain.
    photo: typeof search.photo === "string" ? search.photo : undefined,
  }),
  // Server only: which /explore/ page covers this place (see
  // lib/exploreCanonical.ts). import.meta.env.SSR drops the lookup and its
  // ~300 KB table from the browser bundle. In the browser exploreUrl stays
  // undefined on client-side navigation; the server-rendered value is what
  // crawlers see and what hydration reuses.
  loader: async ({ params }) => ({
    exploreUrl: import.meta.env.SSR
      ? await (await import("@/lib/exploreCanonical")).exploreUrlFor(params.id)
      : undefined,
  }),
  head: ({ params, loaderData }) => {
    // unslugAttraction only swaps hyphens for spaces, so the raw value is
    // lower case ("the grand egyptian museum") and that is exactly how it
    // showed up in search results. Title-case it for display only — do NOT
    // change unslugAttraction itself, its output is used as a cache/lookup
    // key elsewhere and the DB rows are keyed lower case. 2026-09-25.
    const raw = unslugAttraction(params.id);
    const SMALL = new Set([
      "a",
      "an",
      "and",
      "at",
      "by",
      "de",
      "del",
      "der",
      "di",
      "for",
      "in",
      "la",
      "le",
      "of",
      "on",
      "or",
      "the",
      "to",
      "van",
      "von",
    ]);
    const title = raw
      .split(" ")
      .map((w, i) => (i > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
    // Bing flags descriptions under ~150 characters as too short; Google
    // truncates titles past ~60 and descriptions past ~160. Attraction
    // names range from "Ephesus" to "The Metropolitan Museum of Art", so
    // pick the longest variant that still fits instead of one fixed
    // string. 2026-09-25.
    const pick = (variants: string[], max: number) =>
      variants.find((v) => v.length <= max) ?? variants[variants.length - 1];

    const pageTitle = pick(
      [
        `${title} Audio Guide — Free, ${LANGUAGE_COUNT_LABEL} Languages | Lokali`,
        `${title} Audio Guide — Free | Lokali`,
        `${title} — Free Audio Guide | Lokali`,
        `${title} — Free Audio Guide`,
        `${title} — Lokali`,
      ],
      60,
    );
    // "Free The Grand Egyptian Museum audio guide" reads badly, so the
    // leading article is dropped for the description only — the title and
    // the heading keep the full name.
    const bare = title.replace(/^The\s+/i, "");
    const description = pick(
      [
        `Free ${bare} audio guide — history, what to look for and practical tips, narrated in ${LANGUAGE_COUNT_LABEL} languages. Works offline, no ticket and no tour group needed.`,
        `Free ${bare} audio guide — history, what to look for and practical tips, in ${LANGUAGE_COUNT_LABEL} languages. Works offline, no ticket needed.`,
        `Free ${bare} audio guide — history, what to look for and practical tips, in ${LANGUAGE_COUNT_LABEL} languages.`,
      ],
      158,
    );
    // string = the /explore/ page about this place; null = there is none
    // (or the name belongs to several places); undefined = not looked up
    // (client-side navigation, nothing a crawler sees).
    const exploreUrl = loaderData?.exploreUrl;
    return {
      meta: [
        { title: pageTitle },
        { name: "description", content: description },
        // No /explore/ page to defer to: keep this thin, client-rendered
        // page out of the index but let crawlers follow its links.
        ...(exploreUrl === null ? [{ name: "robots", content: "noindex, follow" }] : []),
        { property: "og:title", content: pageTitle },
        { property: "og:description", content: description },
        { property: "og:type", content: "article" },
        {
          property: "og:url",
          content: exploreUrl ?? `https://lokali.travel/attraction/${params.id}`,
        },
        {
          property: "og:image",
          content: "https://lokali.travel/images/museums/louvre.jpg",
        },
        { name: "twitter:card", content: "summary_large_image" },
        {
          name: "twitter:image",
          content: "https://lokali.travel/images/museums/louvre.jpg",
        },
      ],
      // Canonical: the full /explore/ page when one covers this place
      // (2026-10-22 — the app page server-renders ~40 words and was
      // competing with it in search). Noindexed pages carry no canonical.
      // Query params (?name=…&city=…&photo=…) never change the target, so
      // every permutation still folds into one URL. Domain is hard-coded
      // so it stays correct in SSR.
      links: exploreUrl ? [{ rel: "canonical", href: exploreUrl }] : [],
    };
  },
  component: AttractionPage,
});

function AttractionPage() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  // Hand-off hint stashed by the linking page just before navigation
  // (see setAttractionHint in lib/api.ts). Lets us render the right
  // photo/city/name without dragging them through the URL. The hint
  // stays in sessionStorage for as long as the tab lives, but the
  // linker overwrites it on every new card click, so cross-city slug
  // collisions (e.g. "Cathedral" in both Tbilisi and Rome) can't
  // serve a stale photo.
  //
  /* Read in an EFFECT, not in the useState initializer. Beka
   * 2026-10-29.
   *
   * The old line was literally
   *     useState(() => typeof window === "undefined" ? null : getAttractionHint(id))
   * and that server/client branch is the FIRST bullet in React's own
   * explanation of error #418. It guaranteed the two sides disagreed
   * whenever a hint existed: the server rendered the URL's name/city/
   * photo and the browser's first render used the hint's, so the
   * title, the city line and the hero image could all differ.
   *
   * Third instance of this bug on this page — `attraction` and
   * `guide` below were the other two. The lesson, written down so the
   * next one does not happen: on an SSR'd route, NOTHING that reads
   * localStorage or sessionStorage may be read during the first
   * render. Seed from the URL (which the server also sees), then
   * adopt device state in an effect. */
  const [hint, setHint] = useState<ReturnType<typeof getAttractionHint>>(null);
  /* Has the hint effect run yet? Beka 2026-11-07.
   *
   * Moving the hint read into an effect (above) fixed #418 but left the
   * FIRST render hintless, and the guide effect below fires on that
   * render — so the very first /api/guide call went out with no city
   * at all. Every cached_guides row his phone created that morning has
   * `city_normalized = ''`, which is exactly the blindness BUG 2 added
   * the city to the cache key to prevent.
   *
   * The fix is to wait one tick, not to move the read back into
   * render. Both effects run in the same commit (this one is declared
   * first), so the guide effect skips once and then runs with the real
   * hint. Nothing reads storage during render, so #418 stays fixed.
   *
   * Tracked as "which id the hint belongs to" rather than a plain
   * boolean, so that navigating from one attraction to the next (the
   * nearby-places markers do exactly that, same component, new `id`)
   * makes it false again for one render. A boolean would stay true and
   * let the guide effect fire once on the mismatched pair: the new
   * id's name with the previous place's city. */
  const [hintFor, setHintFor] = useState<string | null>(null);
  const hintLoaded = hintFor === id;
  useEffect(() => {
    setHint(getAttractionHint(id));
    setHintFor(id);
  }, [id]);
  const searchName = hint?.name ?? search.name;
  /* Canonical English from the linking card, when it had one. This is
   * what goes to /api/guide — see guideLookupName below. */
  const searchNameEn = hint?.name_en;
  const searchCity = hint?.city ?? search.city;
  const searchPhoto = hint?.photo ?? search.photo;
  const navigate = useNavigate();
  const preferredLanguage = usePreferredLanguage();
  const t = useT();
  // Reactive online flag — used to suppress "couldn't load place"
  // toasts when the user is offline AND we already have a cached
  // guide rendering. Beka reported the page worked fine offline
  // (cached script visible, hero photo cached) but still threw a
  // red error toast because fetchAttractions threw on the network
  // failure. With the cache hit, that toast is noise.
  const online = useOnlineStatus();
  // Auth gate for the audio player. Listening spends Azure TTS quota
  // + Cloudflare worker time, so it's behind any-session (anonymous
  // or real). Browsing the page is still open — only Begin journey /
  // Listen actually trip this. Beka asked for a clear message instead
  // of a silent no-op when a signed-out visitor taps the gold button.
  const { user, loading: authLoading } = useAuth();
  const requireSignIn = useRequireSignIn();

  const fallbackName = searchName ?? unslugAttraction(id);
  // Detect language from the place name itself so the n8n guide comes
  // back in the same language the user was browsing in. Falls back to
  // the user's preferred UI language when the name has no script hint.
  const language = detectQueryLanguage(fallbackName, preferredLanguage);

  /* Play Store review prompt — "this attraction was opened".
   * Deduped by slug inside reviewPrompt, so re-reading the same place
   * does not count twice toward the 3-location threshold.
   * The prompt itself fires further down, once `guide` exists. */
  useEffect(() => {
    if (!id) return;
    void noteLocationViewed(id);
  }, [id]);
  // Global per-user interest preference (single-select, persisted in
  // localStorage). Tilts the n8n guide toward a topic — e.g.
  // "photography" gets more on framing, light, materials than dates.
  // Defaults to History when unset (Lokali's heritage-tourist baseline).
  // Beka's spec: every fresh attraction page open should land on
  // Editor's Pick by default, regardless of what the user picked
  // last time. Local state (not global) — chip taps re-fetch a
  // bias-tilted guide for THIS attraction only and don't leak into
  // the next place the user opens.
  const [interest, setInterest] = useState<string>(DEFAULT_INTEREST);
  // Seed attraction from the local saved store if the user has this
  // slug bookmarked. This pins the hero photo + city to whatever was
  // captured at save time, so opening "Grand Palace" from Saved tab
  // shows the Bangkok skyline (the saved image), not whatever Wikipedia
  // happens to land on when /api/photo re-runs without city context.
  // Beka caught the same name resolving to Dadiani Palace (Georgia)
  // on one open and Bangkok Grand Palace on another — the cache row
  // key (name + city) differs when city is missing.
  /* NOTE: the saved-store seed is applied in an effect below, NOT in
   * this initializer. Beka 2026-10-29.
   *
   * getSaved() reads localStorage, and a useState initializer runs
   * during the FIRST render — which on the server has no localStorage.
   * So the server rendered a bare placeholder while the browser's
   * first render produced the full saved attraction (hero photo, city,
   * the lot). Different markup on each side, so React aborted
   * hydration and regenerated the whole page: error #418, variant
   * "HTML", logged on /attraction/iolani-palace, /attraction/wat-pho,
   * /attraction/victoria-peak and others.
   *
   * `searchName` is safe here — it comes from the URL, which the
   * server sees too. Only the localStorage part had to move. */
  const [attraction, setAttraction] = useState<Attraction | null>(() =>
    searchName ? { name: searchName } : null,
  );
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  // Geocoded coords fallback when /api/attractions doesn't include
  // lat/lng (Anthropic occasionally drops those fields for less-
  // famous places like the Batumi Ali-and-Nino statue). Resolved
  // client-side via Nominatim once attraction loads; null until
  // we hear back. Effectively merged into attraction.lat/lng for
  // the MapSection render.
  const [geocoded, setGeocoded] = useState<{ lat: number; lng: number } | null>(null);
  /**
   * Museum view switch (Beka 2026-08-08): "guide" = the narrated
   * overview of the museum itself, "works" = the must-see artwork
   * list. Only ever shown for museums that actually have highlights;
   * see isMuseumWithWorks / showGuideTab below.
   */
  const [museumTab, setMuseumTab] = useState<"guide" | "works">("guide");
  /** Anchor for the tab switcher — used to scroll the user to the top
   *  of the newly-shown tab so a switch never leaves them mid-list. */
  const museumTabsRef = useRef<HTMLDivElement | null>(null);
  /** Sentinel placed after the last About-tab section. */
  const guideEndRef = useRef<HTMLDivElement | null>(null);
  /**
   * Auto-advance guard (Beka 2026-08-08): reaching the end of the
   * About tab hands the user over to the Artworks tab — the natural
   * next step on a museum page. Fires AT MOST ONCE per page, and
   * never after the user has picked a tab themselves, so it can't
   * fight an explicit choice or ping-pong while they scroll around.
   */
  const autoAdvancedRef = useRef(false);
  const userPickedTabRef = useRef(false);

  const pickMuseumTab = (tab: "guide" | "works") => {
    userPickedTabRef.current = true;
    void haptic("light");
    setMuseumTab(tab);
    // Land at the top of the tab we just revealed.
    requestAnimationFrame(() => {
      museumTabsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };
  // Full guide payload (script + key_facts/tips/look_for/nearby).
  // Initialized from cache for instant first paint when revisiting a place.
  /* Same story as `attraction` above — the cache read moved to an
   * effect. getCachedGuideData() reads localStorage, so seeding here
   * gave the browser a full guide script on its first render while
   * the server had none: #418, variant "text". */
  const [guide, setGuide] = useState<GuideData | null>(null);
  const [loadingScript, setLoadingScript] = useState(false);
  /** No guide exists yet and only a signed-in user can have it written. */
  const [guideNeedsSignIn, setGuideNeedsSignIn] = useState(false);
  const script = guide?.script ?? "";

  /* Apply the two localStorage seeds — saved attraction and cached
   * guide — now that hydration is finished. Beka 2026-10-29.
   *
   * This effect is the whole point of the #418 fix above: the seeds
   * still happen, just one frame later, so the server's HTML and the
   * browser's first render agree and React keeps the page instead of
   * rebuilding it. The user-visible result is the same "instant on
   * revisit" paint the initializers were written for.
   *
   * Runs before the network effects below, so a cache hit still beats
   * the fetch and a revisit does not flash empty.
   *
   * Both setters are guarded: if the network has already answered in
   * the meantime, fresher data must not be overwritten by the cache. */
  useEffect(() => {
    const slug = attractionSlug(searchName ?? unslugAttraction(id));
    const seed = getSaved().find((s) => s.id === slug);
    /* A saved copy keeps the language it was saved in — English if it was
     * saved in English, or during the 2026-11 translation outage. Showing
     * that under a Georgian page is what Beka saw on Narikala ("ნაწილი
     * ქართულია და ნაწილი ინგლისური", 2026-11-28). Skip such a seed; the
     * network fills the page in the right language a moment later. */
    const seedText = `${seed?.attraction?.description ?? ""}\n${seed?.attraction?.insider_desc ?? ""}`;
    if (seed?.attraction && !looksUntranslated(seedText, language)) {
      setAttraction((cur) => (cur && cur.city ? cur : seed.attraction));
    }
    /* Keyed the same way the guide effect below keys it (English where
     * the hint supplied one), or this seed looks in a drawer nothing
     * was ever put in and every revisit flashes empty before the
     * network answers. `guideLookupName` itself is declared further
     * down and so cannot go in the deps array, which is evaluated
     * during render — this mirrors its first two branches, which is
     * all that is available this early. */
    const cached = getCachedGuideData(searchNameEn ?? fallbackName, language, interest);
    if (cached?.script) {
      setGuide((cur) => cur ?? cached);
    }
    // Intentionally keyed on the identity of the place only. Re-running
    // this on every language/interest change would let a stale cache
    // entry stomp a fresh fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, searchName, searchNameEn, fallbackName]);

  /* The Play Store review attempt used to live here (requested once a
   * guide had loaded). Since 2026-11-15 it is requested when an audio
   * guide finishes — see the `ended` handler in lib/narrationPlayer.ts,
   * which also carries the "in the reader's own language" check. */

  // What the InlineAudioPanel actually speaks. Originally just the
  // narrated `script`; Beka asked for the audio to also cover the
  // Key Facts, What to Look For, and Practical Tips sections so the
  // user can listen straight through without scrolling. We stitch
  // them on with translated section headers and double-newlines so
  // Azure's TTS gives each block a natural pause.
  const fullScript = useMemo(() => {
    if (!guide) return "";
    const parts: string[] = [];
    // Beka 2026-06-08: voice should open with the attraction title,
    // then the "About this place" copy, before diving into the tour
    // script itself — gives the listener context before the deep
    // narrative kicks in. We read directly from `attraction` here
    // (rather than the later-declared `a` / `name` shorthand) so
    // the useMemo callback doesn't trip a TDZ when those bindings
    // aren't initialised yet at component-evaluation time.
    const titlePart = (attraction?.name ?? searchName ?? fallbackName ?? "").trim();
    if (titlePart) parts.push(titlePart + ".");
    const aboutPart = (attraction?.outside_desc ?? attraction?.description ?? "").trim();
    if (aboutPart) parts.push("\n\n" + aboutPart);
    if (guide.script) parts.push("\n\n" + guide.script);
    const join = (items: string[]) =>
      items
        .map((s) => s.trim())
        .filter(Boolean)
        .join(". ");
    if (guide.key_facts?.length) {
      parts.push("\n\n" + t("attr.keyFactsTitle") + ".\n" + join(guide.key_facts) + ".");
    }
    if (guide.look_for?.length) {
      parts.push("\n\n" + t("attr.whatToLook") + ".\n" + join(guide.look_for) + ".");
    }
    if (guide.tips?.length) {
      parts.push(
        "\n\n" + t("attr.practical") + " " + t("attr.tips") + ".\n" + join(guide.tips) + ".",
      );
    }
    return parts.join("");
  }, [guide, t]);
  // Hero image — n8n's image_url wins; otherwise lazily fetch from
  // Google Places / Wikipedia, same flow as the result cards.
  // Photo lookups MUST use the English name (Google Places + Wikipedia
  // are far more reliable in English, and a localised search like
  // "თავისუფლების ქანდაკება" actually matched Tbilisi's Freedom Square
  // instead of the New York Statue of Liberty). `name_en` is set by
  // translateAttractionsPayload on every translated row; English
  // baseline rows just have `name`.
  // city hint: prefer attraction.city, fall back to the search bar's
  // city so generic-named places like "Grand Palace" land in the
  // user's actual destination (Bangkok), not the API key's regional
  // default (Tbilisi).
  const heroCity = (typeof attraction?.city === "string" ? attraction.city : null) || searchCity;
  // Choose a Wikipedia/Google-friendly query. Non-Latin display names
  // ("ლუვრი", "東京タワー", "Колизей") match the wrong article on
  // en.wikipedia.org's text search — Wikipedia falls back to a
  // Cyrillic / CJK / Georgian disambiguation page and we cache the
  // wrong thumbnail. Worse, the photo cache row is keyed by the raw
  // query, so a Georgian-keyed wrong photo loads first; then when
  // `name_en` arrives a second fetch lands the right one and the
  // user sees a flash.
  //
  // Fix: prefer `name_en` (canonical English baseline); fall back to
  // `name` / `searchName` / fallbackName only when they're ASCII —
  // when non-ASCII, return null so useLazyPlacePhoto SKIPS the
  // fetch until the translation arrives. The hero shows the
  // category-icon placeholder during the brief wait, which is
  // cleaner than the wrong-photo flash Beka caught on the Louvre.
  //
  // `searchNameEn` (2026-11-07) is the same thing arriving one step
  // earlier: the linking card now puts its `name_en` in the hint, so
  // the right photo can load on the FIRST render instead of waiting
  // for the attractions fetch to re-supply it.
  const heroLookupName = useMemo(() => {
    if (attraction?.name_en) return attraction.name_en;
    if (searchNameEn) return searchNameEn;
    const candidate = attraction?.name ?? searchName ?? fallbackName;
    if (candidate && /^[\x20-\x7E]+$/.test(candidate)) return candidate;
    return null;
  }, [attraction?.name_en, attraction?.name, searchNameEn, searchName, fallbackName]);
  const heroFetched = useLazyPlacePhoto(heroLookupName, {
    cityHint: heroCity,
    skip: !!attraction?.image_url,
  });
  const heroPhoto = attraction?.image_url ?? heroFetched;
  /* The name /api/guide is asked about. Beka 2026-11-07.
   *
   * This used to be `attraction?.name ?? fallbackName` — the DISPLAY
   * name, in the user's language. That is what sent "Боковая мечеть"
   * to the guide endpoint, where normalizeToCanonicalEnglish turned it
   * back into "bokovaya mosque": no cache row, a 40-s Sonnet
   * generation, and a junk row nobody can ever hit. Worse, two names
   * resolved to the wrong REAL place — "Храм Афины" (Temple of Athena,
   * in Side) came back as Athens' Parthenon, so the script he heard
   * was about another country.
   *
   * The display name stays as it is; only the lookup changes. Note the
   * guide still comes back in the user's language: `language` is
   * detected separately from `fallbackName`, and /api/guide generates
   * the English baseline then translates it. Sending canonical English
   * is what lets a Russian and a Japanese visitor share one cache row.
   *
   * Unlike heroLookupName this never returns null — the guide has to
   * be asked about something — so a translated name is still the last
   * resort, same as before. */
  const guideLookupName = useMemo(
    () => attraction?.name_en ?? searchNameEn ?? attraction?.name ?? fallbackName,
    [attraction?.name_en, searchNameEn, attraction?.name, fallbackName],
  );

  /* ── Where the place actually is ── Beka 2026-11-08 (#1).
   *
   * "კოორდინატები იყოს არა ზუსტი ლოკაცია, არამედ გუგლის
   * ადგილმდებარეობაზე მონიშნული… ცუდია როდესაც კოორდინატებს იღებ
   * რუკიდან და არა დასახელებით."
   *
   * Until now the pin, the coordinate link in the header and the
   * "Directions" button all came from `attraction.lat/lng` — numbers
   * Sonnet wrote into the attractions list — or failing that from a
   * Nominatim geocode of the name. Both links then dropped a bare pin
   * at those numbers (maps/search?query=48.86,2.33), so even when the
   * numbers were close, Google opened "a point near the Louvre", not
   * the Louvre: no name, no hours, no reviews, and directions to a
   * spot that may be the wrong side of the building.
   *
   * PracticalInfo was already asking Google Places about this exact
   * place on every view (for opening hours) and getting back Google's
   * own pin and the place's own Maps link — then using neither. This
   * reads that same answer (the request is shared; see
   * placeDetailsInFlight in lib/api.ts — no second paid call):
   *   - pin:  Google's location, the one Google Maps itself shows
   *   - link: Google's googleMapsUri, which opens the place card;
   *           failing that a search BY NAME, never by coordinates
   * Sonnet's / Nominatim's numbers stay as the fallback and as the
   * search's location bias.
   *
   * One guard: if Google's answer is more than 50 km from ours, its
   * text search matched a different place (same-named church in
   * another city), so the guide's own coordinates win and the link
   * falls back to the name search. */
  const detailsCity =
    (typeof attraction?.city === "string" ? attraction.city : null) || searchCity || undefined;

  /* "About this place" and "The story" from lists already in the cache
   * (Beka 2026-11-28, "კიდე მარტო the tour დააგენერირა"). Until now
   * they arrived only via fetchAttractions below, which for a name
   * nobody had searched builds a whole new list (~35 s, paid) and may
   * not even contain the place. /api/place-summary looks the place up in
   * its own and its city's cached list instead — free and fast. Used
   * only to fill sections the attraction record leaves empty. */
  const hasOwnText = Boolean(
    attraction?.outside_desc || attraction?.description || attraction?.insider_desc,
  );
  const [summary, setSummary] = useState<{ about?: string; story?: string } | null>(null);
  useEffect(() => {
    if (!hintLoaded || hasOwnText) return;
    let cancelled = false;
    setSummary(null);
    const qs = new URLSearchParams({ name: guideLookupName, lang: language });
    if (detailsCity) qs.set("city", detailsCity);
    fetch(`/api/place-summary?${qs.toString()}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ about?: string; story?: string }>) : null))
      .then((d) => {
        if (!cancelled && d && (d.about || d.story)) setSummary({ about: d.about, story: d.story });
      })
      .catch(() => {
        /* optional enrichment — the fetchAttractions path still runs */
      });
    return () => {
      cancelled = true;
    };
  }, [hintLoaded, hasOwnText, guideLookupName, language, detailsCity]);

  const fallbackLat =
    typeof attraction?.lat === "number" ? attraction.lat : (geocoded?.lat ?? null);
  const fallbackLng =
    typeof attraction?.lng === "number" ? attraction.lng : (geocoded?.lng ?? null);
  const [placeDetails, setPlaceDetails] = useState<PlaceDetails | null>(null);
  useEffect(() => {
    // Same wait as the guide effect: without the hint the city is not
    // known yet, and the server caches the answer by name + city.
    if (!hintLoaded) return;
    let cancelled = false;
    setPlaceDetails(null);
    fetchPlaceDetails(guideLookupName, detailsCity, fallbackLat, fallbackLng).then((d) => {
      if (!cancelled) setPlaceDetails(d);
    });
    return () => {
      cancelled = true;
    };
    // lat/lng deliberately left out: they are only a search bias, the
    // shared request is keyed on name + city, and re-running when the
    // background attractions fetch fills them in would change nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guideLookupName, detailsCity, hintLoaded]);

  const googlePlaceTrusted = useMemo(() => {
    if (
      !placeDetails ||
      typeof placeDetails.lat !== "number" ||
      typeof placeDetails.lng !== "number"
    ) {
      return false;
    }
    if (fallbackLat === null || fallbackLng === null) return true;
    return haversineKm(fallbackLat, fallbackLng, placeDetails.lat, placeDetails.lng) <= 50;
  }, [placeDetails, fallbackLat, fallbackLng]);

  const placeLatLng = useMemo<{ lat: number; lng: number } | null>(() => {
    if (googlePlaceTrusted && placeDetails?.lat != null && placeDetails?.lng != null) {
      return { lat: placeDetails.lat, lng: placeDetails.lng };
    }
    return fallbackLat !== null && fallbackLng !== null
      ? { lat: fallbackLat, lng: fallbackLng }
      : null;
  }, [googlePlaceTrusted, placeDetails, fallbackLat, fallbackLng]);

  const placeMapsHref =
    (googlePlaceTrusted && placeDetails?.mapsUrl) ||
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      [guideLookupName, detailsCity].filter(Boolean).join(", "),
    )}`;
  // Multi-photo gallery for the hero carousel — pulled from
  // Wikipedia's media-list endpoint. Beka asked for a carousel on
  // /attraction/$id mirroring what /destinations/$slug got, so the
  // user can swipe through several photos of the same place. The
  // gallery is best-effort: if Wikipedia has no usable article the
  // hook returns [] and the hero falls back to the single-photo
  // path (no carousel chrome shown).
  //
  // Skip when n8n shipped its own image_url (rare today; the prompt
  // returns null for image_url so this skip rarely fires) — the
  // single hero stays the source of truth there. Also skip when
  // heroLookupName is null (non-ASCII pre-translation guard).
  const heroGalleryRaw = useLazyPlaceGallery(heroLookupName, {
    cityHint: heroCity,
    skip: !!attraction?.image_url,
  });
  // Compose the final slide list. Order matters — slide 1 is what
  // the user lands on.
  //
  // Priority (Beka's spec, 2026-05-20):
  //   1. searchPhoto — the photo URL the linking page (Results
  //      card, Home museum strip, Saved row, …) passed through
  //      navigation. When set, this is slide 1 so the click-
  //      through continues visually from whatever photo the user
  //      just tapped — no jarring swap to a different angle.
  //   2. heroPhoto — REST-summary `originalimage`. Same source the
  //      /results cards use when they DON'T forward a photo, so
  //      slide 1 still matches what the user would have seen on
  //      Results / Home if they navigated without searchPhoto.
  //   3. Gallery URLs (media-list, sorted with leadImage first
  //      and historical engravings / drawings filtered out at
  //      the server) — slides 2-5.
  //
  // Dedupe by Wikimedia Commons base filename when extractable so
  // slide 1 and slide 2 don't render the same image with different
  // URL shapes (`commons/X/Y/file.jpg` vs
  // `commons/thumb/X/Y/file.jpg/1280px-file.jpg`).
  //
  // Cap at 5.
  const heroSlides = useMemo(() => {
    const out: string[] = [];
    const seenFilenames = new Set<string>();
    const pushIfNew = (url: string) => {
      const filename = commonsBaseFilename(url);
      // Dedupe by Wikimedia Commons base filename when we can
      // extract one; fall back to raw URL string for non-Commons
      // hosts (Google Places redirects, n8n-provided image_url).
      const key = filename ?? url;
      if (seenFilenames.has(key)) return;
      seenFilenames.add(key);
      out.push(url);
    };
    if (searchPhoto) pushIfNew(searchPhoto);
    if (heroPhoto) pushIfNew(heroPhoto);
    for (const url of heroGalleryRaw) {
      pushIfNew(url);
      if (out.length >= 5) break;
    }
    return out.slice(0, 5);
  }, [searchPhoto, heroPhoto, heroGalleryRaw]);

  // BACKGROUND ENRICHMENT (not a render gate — Beka 2026-08-08).
  // This asks /api/attractions for the list around `fallbackName` and
  // keeps the matching record for its extras: outside_desc / insider_desc
  // (About + Story), rating, duration, lat/lng, city.
  //
  // It is deliberately NOT allowed to hold up the page any more. When a
  // user searches a specific landmark ("kayakoy"), Stage-0 routes them
  // straight here, the guide comes back from cache in ~1 s, but this
  // call is a full Sonnet list generation that used to take 30-60 s —
  // and About/Stops were gated on it. Now the guide alone drives the
  // skeletons and whatever this returns is merged in whenever it lands
  // (often after the user has already started listening).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // Capture the cached-guide presence at effect-fire time so the
    // catch block below can tell "user is offline but has a working
    // page" from "user is online and the lookup just failed". We
    // capture from `guide` (the live state) rather than re-reading
    // cache because guide may have been hydrated from cache already.
    const hadCachedGuide = !!guide?.script;
    // Only for a person (first tap, key or wheel turn): for a name nobody
    // searched before this is a paid Sonnet list, and crawlers following
    // the /explore/ "open in the app" links triggered it on every visit
    // (Beka 2026-12-03). About and Story already come from the free
    // /api/place-summary cache, so nobody waits on this. lib/humanSignal.ts.
    whenHuman()
      .then(() => {
        if (cancelled) return [] as Attraction[];
        return fetchAttractions(fallbackName, language);
      })
      .then((list) => {
        if (cancelled) return;
        // Match the requested attraction against BOTH the localised
        // `name` AND the preserved `name_en`. Beka caught Hyde Park
        // displaying as "Serpentine Lake" — the URL had
        // ?name=Hyde+Park but the translated list came back with
        // every entry's `name` in Georgian. The English-vs-Georgian
        // exact-match failed, so an earlier `list[0]` fallback
        // (whichever attraction Sonnet ranked first) won. name_en is
        // preserved by translateAttractionsPayload exactly for this
        // kind of cross-locale handle matching.
        //
        // The list[0] fallback was REMOVED on 2026-05-19 after Beka
        // caught Vatican Museums → Sistine Chapel: museum cards
        // navigate here with the museum's name, but
        // /api/attractions for "Vatican Museums" returns the
        // landmarks INSIDE the museum (Sistine Chapel, Raphael
        // Rooms…) — none is literally named "Vatican Museums" so
        // the fallback grabbed Sistine Chapel and re-rendered the
        // page as that attraction. Keeping the URL-supplied name
        // as the source of truth means the hero photo + guide
        // fetch run for "Vatican Museums", which is correct.
        const target = fallbackName.toLowerCase();
        const exact = list.find(
          (a) =>
            a.name.toLowerCase() === target ||
            (typeof a.name_en === "string" && a.name_en.toLowerCase() === target),
        );
        if (exact) setAttraction(exact);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Beka 2026-06-13 — when offline, NEVER show this toast.
        // The top-bar offline banner already tells the user they're
        // disconnected; a red "failed to fetch" toast on top adds
        // noise without conveying anything new. We keep the toast
        // for genuine online failures (5xx from /api/attractions,
        // rate limit, etc.) so the user knows refresh might help.
        if (!online) return;
        // Guests' daily allowance of new lists is used up. The list is
        // only background enrichment here, so nothing to say.
        if (needsSignIn(err)) return;
        toast.error(t("attr.couldNotLoadPlace"), {
          description: t("toast.tryAgainPlease"),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fallbackName, language]);

  // Fetch the rich guide (cache-first) so we can show stops + chips.
  // Re-runs when `interest` flips: each interest namespace caches
  // separately, so swapping pulls a different (or fetches a fresh)
  // bias-tilted guide.
  useEffect(() => {
    // Wait for the hint. One skipped tick, and in exchange the call
    // below carries the city and the English name — see hintLoaded.
    if (!hintLoaded) return;
    const name = guideLookupName;
    // Pass the host city to the guide endpoint so Claude can anchor
    // the script to the right place. Without this, generic-named
    // places ("Riyki Park") get cross-continent facts because the
    // prompt sees only the attraction name. Prefer the attraction
    // record's own city, fall back to whatever city the search
    // landed on, mirror of the photo lookup's heroCity pattern.
    const cityHint =
      (typeof attraction?.city === "string" ? attraction.city : null) || searchCity || undefined;
    setGuideNeedsSignIn(false);
    const cached = getCachedGuideData(name, language, interest);
    if (cached && cached.script) {
      setGuide(cached);
      return;
    }
    // Clear stale guide so the previous interest's content doesn't
    // linger on screen while the new one is in flight.
    setGuide(null);
    let cancelled = false;
    setLoadingScript(true);
    fetchGuideData(name, language, interest, cityHint)
      .then((data) => {
        if (!cancelled) setGuide(data);
      })
      .catch((err: unknown) => {
        if (!cancelled && needsSignIn(err)) setGuideNeedsSignIn(true);
        /* otherwise silent — chips/stops are optional */
      })
      .finally(() => {
        if (!cancelled) setLoadingScript(false);
      });
    return () => {
      cancelled = true;
    };
  }, [guideLookupName, attraction?.city, language, interest, searchCity, hintLoaded]);

  // Hero photo handled by useLazyPlacePhoto declared above.

  // Museum highlights — only fetched when the attraction matches one
  // of the curated MUSEUMS in src/lib/topMuseums.ts. The match key is
  // the English-baseline name when available (`name_en`) so a
  // localised display name like "ლუვრი" still resolves to the
  // Louvre's id. Cached server-side per (museum, lang); first hit on
  // a fresh tuple takes ~30-60 s, every visitor after that ~50 ms.
  const matchedMuseum = useMemo<Museum | null>(
    () => findMuseumByName(attraction?.name_en ?? attraction?.name ?? fallbackName),
    [attraction?.name, attraction?.name_en, fallbackName],
  );
  const [highlights, setHighlights] = useState<MuseumHighlight[] | null>(null);
  const [loadingHighlights, setLoadingHighlights] = useState(false);
  /**
   * Tabs only make sense once we KNOW there are works to switch to.
   * Until the highlights land (or on a non-museum attraction) the
   * page stays exactly as it was — single scroll, no tab bar.
   */
  const isMuseumWithWorks = !!matchedMuseum && (highlights?.length ?? 0) > 0;
  /** Guide content shows unless the user actively picked the works tab. */
  const showGuideTab = !isMuseumWithWorks || museumTab === "guide";

  // Hand the reader over to the Artworks tab when they finish the
  // About tab. Uses a sentinel at the very end of the guide content
  // (after the map) rather than a scroll listener, so it costs
  // nothing while scrolling and fires exactly when that element is
  // actually on screen. Guards keep it one-shot and non-intrusive.
  useEffect(() => {
    if (!isMuseumWithWorks || museumTab !== "guide") return;
    if (autoAdvancedRef.current || userPickedTabRef.current) return;
    const el = guideEndRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (autoAdvancedRef.current || userPickedTabRef.current) return;
        autoAdvancedRef.current = true;
        io.disconnect();
        setMuseumTab("works");
        // Without this the user would be dumped at the BOTTOM of a
        // 50-item list. Put them at the top of what they just opened.
        requestAnimationFrame(() => {
          museumTabsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      },
      { rootMargin: "0px 0px -10% 0px", threshold: 0.6 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [isMuseumWithWorks, museumTab]);
  useEffect(() => {
    if (!matchedMuseum) {
      setHighlights(null);
      return;
    }
    let cancelled = false;
    setLoadingHighlights(true);
    setHighlights(null);
    fetchMuseumHighlights(matchedMuseum.id, language)
      .then((data) => {
        // Client-side dedupe as a guardrail. Beka caught Claude
        // returning 6 variant entries for the same Raft of the
        // Medusa — server-side prompt now forbids "(study)",
        // "(sketch)", "(preparatory)" etc. but this client dedupe
        // is a belt-and-braces fix so even older cached payloads
        // (or any future prompt regression) can't surface the
        // duplicates in the UI.
        if (!cancelled) setHighlights(dedupeHighlights(data));
      })
      .catch(() => {
        if (!cancelled) setHighlights([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingHighlights(false);
      });
    return () => {
      cancelled = true;
    };
  }, [matchedMuseum, language]);

  // Nominatim fallback when /api/attractions returned without lat/lng
  // (less-famous places sometimes miss the field). We send Nominatim
  // the English name + city if we have one; the public endpoint is
  // free up to ~1 req/sec which is well within an attraction page's
  // single-fetch budget. The 8-second AbortController bound prevents
  // a hung Nominatim from blocking the map indefinitely; users with
  // no result just see no map (same as before this fallback existed).
  useEffect(() => {
    // Skip when we already have coords, no name yet, or already
    // geocoded this attraction.
    if (typeof attraction?.lat === "number" && typeof attraction?.lng === "number") {
      setGeocoded(null);
      return;
    }
    const query = attraction?.name_en || attraction?.name || fallbackName;
    if (!query) return;
    const city = (typeof attraction?.city === "string" ? attraction.city : null) || searchCity;
    let cancelled = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const q = city ? `${query}, ${city}` : query;
    fetch(
      `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=1`,
      {
        signal: controller.signal,
        headers: { "Accept-Language": "en" },
      },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data: Array<{ lat: string; lon: string }> | null) => {
        if (cancelled || !data || !data[0]) return;
        const lat = parseFloat(data[0].lat);
        const lng = parseFloat(data[0].lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          setGeocoded({ lat, lng });
        }
      })
      .catch(() => {
        /* timeout / network / parse — silent; no map renders */
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [
    attraction?.lat,
    attraction?.lng,
    attraction?.name_en,
    attraction?.name,
    attraction?.city,
    fallbackName,
    searchCity,
  ]);

  // Inline audio player state. Replaces the old /player page — Play
  // now opens a sticky panel at the bottom of this screen so the user
  // can keep reading while listening, instead of teleporting away.
  const openPlayer = () => {
    if (starting) return;
    if (!script && guideNeedsSignIn) {
      showSignInToast(t("auth.createSignInTitle"), t("auth.listenSignInCta"), () => {
        rememberPageForSignIn();
        navigate({ to: "/auth" });
      });
      return;
    }
    if (!script) {
      toast.error(t("attr.tapBegin"));
      return;
    }
    // Auth gate — listening requires a session (anonymous OR real).
    // While useAuth is still resolving its initial getSession() we
    // pessimistically wait one frame instead of opening the player —
    // otherwise a hard refresh on a /attraction page could let an
    // already-signed-in user fall through the !user branch.
    if (authLoading) {
      // Auth is still resolving — a one-line nudge, no paragraph.
      toast(t("auth.listenSignInTitle"));
      return;
    }
    if (!user) {
      // Shared with useRequireSignIn so all four sign-in prompts in
      // the app look and behave identically. Beka 2026-11-01 — not an
      // error, so no red panel and no warning icon.
      showSignInToast(t("auth.listenSignInTitle"), t("auth.listenSignInCta"), () =>
        navigate({ to: "/auth" }),
      );
      return;
    }
    // Heavy haptic on a primary CTA — the "Begin journey" tap is
    // the moment the user is most invested. On Android this is a
    // firm thud through the vibrator; on iOS it's a Taptic
    // sharp-impact. No-op on the web.
    void haptic("heavy");
    setStarting(true);
    // Hand the script to the global player. Re-tapping Listen for the
    // same place is a no-op inside the store, so coming back to this
    // page and pressing it again does not restart from 0:00.
    startNarration({
      name: attraction?.name ?? fallbackName,
      script: fullScript || script,
      language,
    });
    // Tiny timeout so the gold button gets a brief loader flicker on
    // first press — feels more responsive than instant.
    setTimeout(() => setStarting(false), 250);
  };

  const a = attraction;
  // "~12 min" badge — prefer the n8n-supplied duration estimate
  const estMins = guide?.estimated_duration_seconds
    ? Math.round(guide.estimated_duration_seconds / 60)
    : null;

  return (
    // The audio player is no longer passed in here. MobileFrame
    // renders it from the global narration store, which is what lets
    // it keep playing (and stay visible) when the user switches tabs
    // — Beka 2026-10-04. Opening it is startNarration(), below.
    <MobileFrame>
      <div className="relative min-h-full bg-background pb-10 text-foreground">
        {/* Hero — carousel when we have a multi-photo gallery from
            Wikipedia's media-list, single image otherwise. The
            carousel chrome (arrows + dots) only renders when there
            are at least 2 slides; with just 1 photo the section
            looks identical to the old static hero. The back button
            and title block live as siblings of the image stack so
            they always sit on top regardless of which slide is
            currently active. */}
        <section className="relative h-[420px] w-full overflow-hidden">
          <HeroPhotoCarousel slides={heroSlides} alt={a?.name ?? fallbackName} />
          <div className="absolute inset-0 bg-gradient-hero" />

          <header className="relative z-10 flex items-start justify-between px-6 pt-safe">
            {/* Back button: prefer the city context (Bangkok / Tbilisi /
                ...) over the attraction name. Beka caught a chain of
                bugs that traced back to here:
                  1. Back used q={fallbackName} (e.g. "Khlong Lat
                     Mayom"), which sent the user to /results?q=Khlong...
                  2. /results then called /api/attractions with q="Khlong..."
                     as a "city" — Sonnet improvised attractions
                     "around Khlong Lat Mayom" instead of returning to
                     the user's actual Bangkok search.
                  3. ResultCard's Link copies cityContext=q forward as
                     `city` on the next attraction page. So clicking
                     a card on that misled results page produced
                     /attraction/<x>?name=...&city=Khlong+Lat+Mayom
                     — the previous attraction's name leaking into the
                     city slot of the next page. Photo lookups + cache
                     keys then broke everywhere downstream.
                Falling back to fallbackName is acceptable for a
                deep-linked attraction with no preserved city context. */}
            <button
              type="button"
              onClick={() => {
                // Prefer browser-history back so the user lands
                // exactly where they came from (Top Museums → MoMA
                // → Back returns to /museums, not to a "Paris
                // nearby" search). Falls back to /results with the
                // city context for deep-linked entries that have
                // no previous page (notification deep links, etc.).
                if (typeof window !== "undefined" && window.history.length > 1) {
                  window.history.back();
                  return;
                }
                navigate({
                  to: "/results",
                  search: { q: searchCity || fallbackName },
                });
              }}
              aria-label={t("nav.back")}
              className="grid h-10 w-10 place-items-center rounded-full border border-foreground/20 bg-background/30 backdrop-blur-md transition-smooth hover:bg-background/50"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            {/* Save / Download / Play live in the ActionRow below the hero
                so the user has one consolidated place to act. */}
          </header>

          <div className="absolute inset-x-0 bottom-0 z-10 px-6 pb-7 animate-float-up">
            {/* Category chip removed per Beka's feedback — the
                hero already carries the place name + meta row;
                showing "Museum" twice felt redundant. UNESCO badge
                stays because it's a globally recognised credential
                and worth the visual weight. */}
            {isUnescoSite(a?.name_en ?? a?.name ?? fallbackName, {
              city: typeof a?.city === "string" ? a.city : null,
              type: a?.type ?? a?.category ?? null,
              description: a?.outside_desc ?? a?.description ?? null,
            }) && (
              <div className="mb-1">
                <UnescoBadge variant="hero" />
              </div>
            )}
            <h1 className="mt-4 font-display text-[2.25rem] font-medium leading-[1.05] text-foreground">
              {a?.name ?? fallbackName}
            </h1>
            <div className="mt-3 flex flex-wrap items-center gap-3 text-[11px] text-foreground/75">
              {(estMins || a?.duration) && (
                <span className="flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" />
                  {estMins ? `~${estMins} min` : a?.duration}
                </span>
              )}
              {typeof a?.rating === "number" && (
                <>
                  <span className="h-3 w-px bg-foreground/25" />
                  <span className="flex items-center gap-1.5">
                    <Star className="h-3.5 w-3.5 fill-primary text-primary" />
                    {a.rating.toFixed(2)}
                  </span>
                </>
              )}
              {placeLatLng && (
                <>
                  <span className="h-3 w-px bg-foreground/25" />
                  {/* Tap → the place's own Google Maps card (Google's
                      googleMapsUri), or a search BY NAME — no longer a
                      bare pin at the guide's coordinates. See
                      placeMapsHref above.
                      Labelled "Google Maps", not "41.902, 12.484": Beka
                      2026-11-08 — the link is the place, so it should not
                      read like a coordinate. A brand name, identical in
                      every UI language, so no translation was needed. */}
                  <a
                    href={placeMapsHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 underline-offset-4 hover:text-primary hover:underline"
                    aria-label={t("attr.openInGmapsAria", { name: a?.name ?? fallbackName })}
                  >
                    <MapPin className="h-3.5 w-3.5" />
                    Google Maps
                  </a>
                </>
              )}
            </div>
          </div>
        </section>

        {/* Action row — Save / Download / Play, all in one place
            so the user always knows where to find them. */}
        <ActionRow
          name={a?.name ?? fallbackName}
          guideName={guideLookupName}
          attraction={a}
          heroPhoto={heroPhoto}
          heroSlides={heroSlides}
          cityHint={(typeof a?.city === "string" ? a.city : null) || searchCity || null}
          // Google's pin where we trust it — trip maps plot these.
          latHint={placeLatLng?.lat ?? null}
          lngHint={placeLatLng?.lng ?? null}
          language={language}
          interest={interest}
          starting={starting}
          onPlay={openPlayer}
        />

        {/* Museum tabs (Beka 2026-08-08). On a museum page the must-see
            works are the reason people came, but they used to sit
            below About + Story + the whole narration — a long
            thumb-scroll away. A jump button was the first idea;
            Beka's tab is better: the two things a museum visitor
            wants (read/listen about the place vs. walk the works)
            become peer views instead of one being buried under the
            other. Only rendered for museums we actually have
            highlights for; every non-museum attraction is unchanged. */}
        {isMuseumWithWorks && (
          <div ref={museumTabsRef} className="mt-5 scroll-mt-4 px-6">
            {/* Segmented switch. Beka 2026-08-08 asked for it to read
                unmistakably as a TOGGLE, so: a sunken track (inset
                shadow + darker bg) with a single raised gold pill
                that slides between the two halves, each with its own
                icon. The inactive half keeps a visible border and
                full-contrast text so it looks tappable rather than
                disabled. */}
            <div className="relative flex rounded-2xl border border-border bg-secondary/60 p-1 shadow-[inset_0_1px_3px_rgba(0,0,0,0.35)]">
              {/* Sliding indicator — animates between halves. */}
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-y-1 w-[calc(50%-0.25rem)] rounded-xl bg-gradient-gold shadow-glow transition-transform duration-300 ease-out ${
                  museumTab === "works" ? "translate-x-[calc(100%+0.5rem)]" : "translate-x-0"
                }`}
              />
              {(
                [
                  ["guide", t("highlights.tabGuide"), <Info key="i" className="h-4 w-4" />],
                  ["works", t("highlights.tabWorks"), <Sparkles key="s" className="h-4 w-4" />],
                ] as const
              ).map(([tab, label, icon]) => {
                const active = museumTab === tab;
                return (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => pickMuseumTab(tab)}
                    className={`relative z-10 flex flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-bold transition-colors duration-200 ${
                      active
                        ? "text-primary-foreground"
                        : "text-foreground/70 hover:text-foreground"
                    }`}
                  >
                    {icon}
                    <span>{label}</span>
                    {tab === "works" && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                          active
                            ? "bg-primary-foreground/20 text-primary-foreground"
                            : "bg-foreground/10 text-muted-foreground"
                        }`}
                      >
                        {highlights?.length ?? 0}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* ─── GUIDE TAB ─────────────────────────────────────────
            Everything from the interest picker down to the tips is
            the "about this place" view. On a museum page it hides
            when the user switches to the works tab; on every other
            attraction `showGuideTab` is permanently true so nothing
            about those pages changes. */}
        {showGuideTab && (
          <>
            {/* Interest picker — Beka's product call: bias the *guide* (not
            the discovery list) by user interest. Tap a chip → re-fetches
            the n8n /webhook/guide with that interest, and the script /
            chips come back tilted toward it. History default. */}
            <InterestPicker current={interest} onPick={setInterest} loading={loadingScript} />

            {/* Text size for the three prose sections below (Beka 2026-11-28). */}
            <div className="mt-6 flex justify-end px-6">
              <ReadingSizeControl />
            </div>

            {/* About — outside-view short description (n8n: outside_desc).
            FIRST: at-a-glance factual summary.
            Beka 2026-08-08 — no longer waits for the ATTRACTIONS
            endpoint. Gating on `loading` (the /api/attractions list)
            meant a user who searched a specific landmark sat on a
            skeleton for 30-60 s while Sonnet generated a whole
            city list for that one name — even though the guide was
            already cached and answered in ~1 s. The list is now pure
            background enrichment (see the fetchAttractions effect),
            so About/Stops render as soon as the GUIDE lands and the
            about text fills in later if the list adds anything. */}
            <AboutSection
              loading={loadingScript}
              aboutText={a?.outside_desc || a?.description || summary?.about || ""}
            />

            {/* The story — what a local would tell you (n8n: insider_desc).
            SECOND: longer, story-shaped intro before the audio guide
            content itself. */}
            <StorySection storyText={a?.insider_desc || summary?.story} />

            {/* The stops — the full narrated audio-guide content (n8n: script).
            THIRD: rendered as flowing prose, with no chapter cards or
            numbering — Beka's request was to keep the content but drop
            the divisions. */}
            <StopsSection script={script} loading={loadingScript} />
            {guideNeedsSignIn && !script && <SignInPrompt className="mx-6 mt-8" />}

            {/* Key facts — emerald chips */}
            <ChipsSection
              title={t("attr.keyFactsTitle")}
              emoji="💡"
              icon={<Lightbulb className="h-3 w-3" />}
              tone="emerald"
              items={guide?.key_facts}
            />

            {/* What to look for — sky chips */}
            <ChipsSection
              title={t("attr.whatToLook")}
              emoji="👀"
              icon={<Eye className="h-3 w-3" />}
              tone="sky"
              items={guide?.look_for}
            />

            {/* Tips — list with rotating icons */}
            <TipsSection items={guide?.tips} />

            {/* Report incorrect info — one-tap, only when a guide is loaded. */}
            {!!script && (
              <ReportInaccuracyButton
                slug={id}
                name={a?.name ?? fallbackName}
                nameEn={(a as { name_en?: string } | null)?.name_en ?? null}
                city={typeof a?.city === "string" ? a.city : null}
                language={language}
                interest={interest}
                script={script}
                userId={user?.id ?? null}
              />
            )}
          </>
        )}

        {/* Nearby section retired per Beka's request — felt redundant
            next to the Map below it, and the LLM-suggested neighbours
            were often unevenly curated. The `nearby_suggestions` field
            has now been stripped from the prompt + types + cache so
            we stop paying tokens to generate data we throw away. */}

        {/* Must-see highlights — only renders when the attraction is
            one of the curated MUSEUMS. Self-paginates 10 per page,
            three pages max. Quiet skeleton while the first fetch is
            in flight; nothing shown when the attraction isn't a
            museum we know about. */}
        {/* Works tab — always rendered for non-tabbed states (loading,
            or a museum whose highlights haven't arrived yet) so the
            skeleton still shows; hidden only when tabs are active and
            the user is on the guide tab. */}
        {matchedMuseum && (!isMuseumWithWorks || museumTab === "works") && (
          <MuseumHighlightsSection
            museum={matchedMuseum}
            highlights={highlights}
            loading={loadingHighlights}
            language={language}
          />
        )}

        {/* Practical info — opening hours, website, phone. Beka
            2026-09-01.

            ADDITIVE BY CONSTRUCTION. It fetches its own data from
            /api/place-details (Google Places → cached_place_details,
            a table created for this feature) and renders null when
            there's no match. It does NOT touch the guide payload, does
            not call Claude, and does not invalidate a single cached
            guide — his requirement was "არსებული ინფო არ დაზიანდეს და
            თავიდან არ მქონდეს გამოსაძახებელი".

            Placed directly above the map: hours/phone/website and
            "where is it" are the same practical question, and both
            belong after the story rather than interrupting it.

            Same name + city as the page's own placeDetails request, so
            the two share one call (2026-11-08). The ENGLISH name now,
            not the display one: the server caches by name + city, so
            "ლუვრი|paris" was a separate paid Google lookup from
            "louvre|paris" — and the English name is also the one Google
            matches best. */}
        {showGuideTab && (
          <PracticalInfo
            name={guideLookupName}
            city={detailsCity}
            lat={fallbackLat}
            lng={fallbackLng}
          />
        )}

        {/* "How was this guide?" — Beka 2026-09-19.
            Placed AFTER the guide and the practical block, before the
            map: the reader has finished the thing being rated. Asking
            mid-article would interrupt the story and collect verdicts
            from people who hadn't read it.

            Gated on `guide` existing so we never ask about a page
            that failed to generate — rating an error message is
            noise, and it would also poison the review-prompt signal. */}
        {showGuideTab && guide && (
          <GuideRating
            name={a?.name ?? fallbackName}
            city={(typeof a?.city === "string" ? a.city : null) || searchCity || null}
            language={language}
          />
        )}

        {/* Map — kept as the LAST section before the floating audio
            player / TabBar, per Beka's spec ("ჩამოსქროლვისას მხოლოდ
            რუკა გადმოდის footer-ის წინ"). Removing Nearby above made
            this naturally land at the bottom. */}
        {showGuideTab && (
          <MapSection
            lat={placeLatLng?.lat}
            lng={placeLatLng?.lng}
            mapsHref={placeMapsHref}
            name={a?.name ?? fallbackName}
            currentSlug={id}
            cityHint={(typeof a?.city === "string" ? a.city : null) || searchCity || undefined}
          />
        )}

        {/* End-of-About sentinel. When this scrolls into view on a
            museum page we hand the reader to the Artworks tab (see the
            IntersectionObserver effect). The switcher at the top stays
            put, so going back is always one tap. */}
        {isMuseumWithWorks && museumTab === "guide" && (
          <div ref={guideEndRef} aria-hidden="true" className="h-8" />
        )}

        {/* The audio player itself is rendered by MobileFrame from the
            global narration store — nothing for this page to mount.
            That keeps it visible at any scroll position, and on any
            other tab the user wanders off to. */}
      </div>
    </MobileFrame>
  );
}

/**
 * One consolidated row of actions — Save, Download, Play — so the
 * user always knows where to find them. Play is the primary gold
 * button (the headline action); Save and Download are secondary
 * outline buttons. Mirrors the pattern in NearYouCard so users see
 * the same controls everywhere they meet a guide.
 */
function ActionRow({
  name,
  guideName,
  attraction,
  heroPhoto,
  heroSlides,
  cityHint,
  latHint,
  lngHint,
  language,
  interest,
  starting,
  onPlay,
}: {
  name: string;
  /** The parent's `guideLookupName` — canonical English where we have
   *  it. Every guide-cache operation in here (the Offline pill's
   *  lookup, both download fetches, the stale-guide eviction) must use
   *  THIS and not `name`, or the row the page fetched and the row this
   *  row reads are two different rows.
   *
   *  Beka 2026-11-07: with the display name, tapping Download on a
   *  Russian card asked /api/guide about "Боковая мечеть" → "bokovaya
   *  mosque", a second 40-s generation of a place that doesn't exist,
   *  while the page itself had already cached the real one. `name`
   *  stays for what the user reads and for the saved-item slug (that
   *  one must not change — existing saved rows are keyed by it). */
  guideName: string;
  attraction: Attraction | null;
  /** Resolved hero photo URL (Wikipedia / Azure Blob / Google Places).
   *  Passed from the parent so Download can persist it as a data URL
   *  for offline rendering — without this the attraction page shows a
   *  broken image after airplane mode. */
  heroPhoto: string | null;
  /** Full hero-carousel photo URLs (≤5, dedup'd) from the parent's
   *  heroSlides memo. Save/Download feed these to fetchAndCacheGallery
   *  so the offline card carries the whole photo set (Beka 2026-07-05).
   *  Caught by tsc: the first version referenced the parent's memo
   *  directly from inside this child component, where it isn't in
   *  scope — it must arrive as a prop, like heroPhoto does. */
  heroSlides: string[];
  /** Page-resolved host city (attraction.city || searchCity). Beka
   *  2026-07-26: trip items were all landing in one "—" city group
   *  because the raw attraction rows almost never carry a `city`
   *  field — the resolved city lives in the PARENT's scope. Passed
   *  down so AddToTripSheet stamps a real city onto trip items. */
  cityHint: string | null;
  /** Page-resolved coordinates (attraction row, else the Nominatim
   *  geocode the page already did for MapSection). Beka 2026-07-26:
   *  trip items were saved with null lat/lng — the AI often returns
   *  null coords — so the trip map had nothing to plot. Stamping the
   *  resolved coords at add-time fixes the trip map. */
  latHint: number | null;
  lngHint: number | null;
  language: string;
  // Current interest bias — drives both the cache lookup (so the
  // "Offline" pill reflects whether THIS interest's guide is cached,
  // not just any version) and the download fetch.
  interest: string;
  starting: boolean;
  onPlay: () => void;
}) {
  const online = useOnlineStatus();
  const items = useSavedItems();
  const t = useT();
  // useAuth + useRequireSignIn declared HERE inside ActionRow rather
  // than at the parent AttractionPage. Beka caught the Save / Download
  // buttons silently no-op-ing in Georgian (and any non-ASCII name)
  // because my earlier patch referenced `user` / `requireSignIn` from
  // AttractionPage's closure — they aren't visible inside ActionRow
  // (it's a sibling top-level function, not nested), so the
  // references resolved to `undefined`. The gate then thought "no
  // session" and refused to flip state. Calling the hooks at this
  // level keeps them tied to the React tree correctly.
  const { user } = useAuth();
  const requireSignIn = useRequireSignIn();
  const id = useMemo(() => attractionSlug(name), [name]);
  const saved = items.some((s) => s.id === id) || isSaved(id);

  // Live cache state — re-renders when a download finishes / cache clears.
  // Re-runs on interest swap so a freshly-picked bias starts as
  // "Get" again until that bias is downloaded.
  //
  // Beka 2026-06-13 — the script alone is NOT enough to call the
  // tour "offline-ready". `fetchGuideData` writes the script to
  // guideCache as a side effect of normal browsing, so the button
  // used to flip green the moment the user opened the page (no
  // explicit Download). Tapping Play offline would then "failed to
  // fetch" because the mp3 was never downloaded.
  //
  // Now we require BOTH the script AND the audio mp3 on disk
  // (offlineStore Filesystem entry for any voice we resolved for
  // this attraction).
  const [cached, setCached] = useState(false);
  // "Add to trip?" sheet visibility — armed by a successful save /
  // download (Trips Phase 2). Never shown to guests.
  const [showTripSheet, setShowTripSheet] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const hasScript = !!getCachedGuide(guideName, language, interest);
      if (!hasScript) {
        if (!cancelled) setCached(false);
        return;
      }
      // Probe for an mp3 under any voice id we'd render this
      // attraction with. Two candidates cover the common cases:
      // language-default voice (anonymous) and Beka's Eka voice
      // (Georgian default). We don't need to know the user's
      // preference precisely; ANY mp3 on disk for this slug means
      // an explicit Download / auto-save actually completed.
      const candidates = [
        resolveAzureVoice(language, null) ?? "",
        "ka-GE-EkaNeural",
        "en-US-JennyNeural",
      ].filter(Boolean);
      const slug = id;
      let hasAudio = false;
      for (const v of candidates) {
        const url = await getAudioBlobUrl(makeAudioId(slug, language, v));
        if (url) {
          URL.revokeObjectURL(url); // probe only, free the handle
          hasAudio = true;
          break;
        }
      }
      if (!cancelled) setCached(hasScript && hasAudio);
    };
    void refresh();
    const unsubscribe = onGuideCacheChange(() => void refresh());
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [guideName, language, interest, id]);

  const [downloading, setDownloading] = useState(false);

  const toggleSave = async () => {
    // Medium haptic on save state change — it's a meaningful action
    // (now in your library / now gone) but not as primary as
    // "Begin journey". Same intensity for save and unsave so the
    // tactile signal is consistent.
    void haptic("medium");
    // UN-save is always allowed, no auth gate — Beka caught the
    // stuck-on Bookmark icon when the gate was placed BEFORE this
    // check (the user couldn't un-save their own tour). The gate
    // only protects the NEW-save path below.
    if (saved) {
      removeItem(id);
      toast(t("toast.removedFromSaved"));
      return;
    }
    // Auth gate for new saves — saving without a session leaves the
    // data orphan-able when cloud sync eventually ships. Anonymous
    // sessions pass; only the fully-signed-out path is rejected.
    if (!requireSignIn(user, "save")) return;

    // Beka 2026-06-11 audit fix — saving while offline used to
    // silently miss the audio download (the IIFE fired /api/tts,
    // got a network error, and swallowed it), leaving a saved row
    // with no playable audio. Block the save instead and ask the
    // user to retry online. The Saved tab still works offline;
    // we just refuse to register NEW saves without the network.
    if (!online) {
      toast.error(t("toast.youreOffline"), {
        description: t("toast.youreOfflineDesc"),
      });
      return;
    }

    // Resolve voice BEFORE saving so the row carries it. Without
    // this stamp the Preferences mirror falls back to the language
    // default voice, which won't match whatever Azure actually
    // rendered, and offline.html's Filesystem lookup misses.
    let voicePref: string | null = null;
    if (user) {
      try {
        const { data } = await supabase
          .from("profiles")
          .select("preferred_voice")
          .eq("user_id", user.id)
          .maybeSingle();
        if (data?.preferred_voice && /-[A-Z][A-Za-z]+Neural$/.test(data.preferred_voice)) {
          voicePref = data.preferred_voice;
        }
      } catch {
        /* fall back to language default */
      }
    }
    const voice = resolveAzureVoice(language, voicePref) ?? "";

    // Optimistic save with audioReady:false. The Saved tab paints
    // immediately; the audio download below resolves audioReady to
    // true on success or surfaces a retry toast on failure.
    saveItem({
      id,
      name,
      language,
      savedAt: Date.now(),
      attraction: attraction ?? { name },
      voice: voice || undefined,
      audioReady: false,
    });
    // Inline the current hero photo as a data URL so the /saved tab
    // can render it offline. Best-effort — fires after the save so a
    // slow network or CORS reject doesn't block the toast.
    //
    // Beka 2026-06-13 — use the resolved `heroPhoto` prop (Wikipedia /
    // Google Places fallback included) instead of `attraction.image_url`,
    // which is the raw n8n field and almost always null. Without the
    // fallback the photo never gets inlined and the Saved tab shows the
    // MapPin placeholder offline.
    void import("@/lib/savedStore").then(({ attachPhotoToSavedItem }) => {
      void attachPhotoToSavedItem(id, heroPhoto);
    });
    // Beka 2026-07-05 — persist the whole hero-carousel gallery (up
    // to 5 photos) to disk so the offline card carries the full
    // photo set, not just the single inlined hero. Runs in parallel
    // with the audio download below; best-effort — a failed image
    // never blocks the save, and galleryCount only gets stamped for
    // what actually landed on disk.
    void fetchAndCacheGallery(id, heroSlides)
      .then((n) => {
        if (n > 0) updateItem(id, { galleryCount: n });
      })
      .catch(() => {});
    // Beka 2026-06-08: Save → also pre-download the TTS audio + script
    // so the saved tour is fully playable on the plane. Same effect
    // the user used to get by hitting the separate Download button —
    // now bundled into Save so there's one action.
    //
    // 2026-06-11 atomicity fix: track success/failure and update the
    // saved row's `audioReady` flag accordingly. On failure show a
    // distinct toast so the user knows they need to retry from the
    // Saved tab once online.
    void (async () => {
      try {
        const { updateItem } = await import("@/lib/savedStore");
        if (!voice) {
          updateItem(id, { audioReady: false });
          toast.warning(t("attr.savedNoAudioTitle"), {
            description: t("attr.savedNoAudioDesc"),
          });
          return;
        }
        // Fresh guide fetch — don't trust the outer `fullScript` or
        // `script` closure variables since they may be stale or
        // undefined on a cold attraction page. If the fetch fails
        // (network drop, Anthropic 5xx) we bail with audioReady=false
        // so the user can retry from the Saved tab.
        const script = await fetchGuideFresh(guideName, language, interest);
        if (!script) {
          updateItem(id, { audioReady: false });
          toast.warning(t("attr.savedNoAudioTitle"), {
            description: t("attr.savedNoAudioDesc"),
          });
          return;
        }
        const ok = await fetchAndCacheTour({
          slug: id,
          language,
          voice,
          script,
        });
        if (ok) {
          updateItem(id, { audioReady: true });
        } else {
          updateItem(id, { audioReady: false });
          toast.warning(t("attr.savedNoAudioTitle"), {
            description: t("attr.savedNoAudioDesc"),
          });
        }
      } catch (err) {
        console.warn("[attraction] auto-download on save failed", err);
        try {
          const { updateItem } = await import("@/lib/savedStore");
          updateItem(id, { audioReady: false });
        } catch {
          /* nothing to update */
        }
        toast.warning(t("attr.savedNoAudioTitle"), {
          description: t("attr.savedNoAudioDesc"),
        });
      }
    })();
    toast.success(t("attr.savedForOffline"), {
      description: t("attr.findInSaved"),
    });
    // Offer to file the fresh save into a trip (signed-in only —
    // guests can't have trips, and this path is auth-gated above
    // anyway via requireSignIn).
    if (user) setShowTripSheet(true);
  };

  const downloadOffline = async () => {
    // UN-download is always allowed — Beka caught the "Get" tile
    // being stuck in the cached state with no way back. Tapping a
    // cached tile now removes the script from guideCache AND the
    // audio + script blobs from offlineStore, freeing space and
    // letting the user redownload fresh later.
    if (cached) {
      removeCachedGuide(guideName, language, interest);
      // Audio + script blobs in offlineStore — wipe every voice the
      // cached-state probe knows about. Beka 2026-06-13 — if we
      // only wiped the default voice and the user had downloaded
      // under a Settings-picked voice (Eka / Jenny), the probe at
      // refresh() would still find that mp3 and bounce the button
      // back to green within seconds. Mirror the probe candidates
      // list so un-download fully clears the state.
      const voicesToWipe = [
        resolveAzureVoice(language, null) ?? "",
        "ka-GE-EkaNeural",
        "en-US-JennyNeural",
        "",
      ];
      const seen = new Set<string>();
      for (const v of voicesToWipe) {
        if (seen.has(v)) continue;
        seen.add(v);
        void deleteOfflineItem(makeAudioId(id, language, v), makeScriptId(id, language));
      }
      // Beka 2026-07-05 — un-download also frees the cached gallery
      // photos and zeroes the count on the saved row (if any).
      void deleteGalleryImages(id);
      updateItem(id, { galleryCount: 0 });
      setCached(false);
      toast(t("toast.removedFromOffline"));
      return;
    }
    // Auth gate for new downloads — same rationale as toggleSave.
    // Anonymous sessions pass; only signed-out is blocked.
    if (!requireSignIn(user, "download")) return;
    if (!online) {
      toast.error(t("toast.youreOffline"), {
        description: t("toast.youreOfflineDesc"),
      });
      return;
    }
    setDownloading(true);
    try {
      // 1) Script (text). fetchGuideFresh writes it into guideCache
      //    AND returns the text so we can pipe it into the audio
      //    fetch below — no second API hit.
      const script = await fetchGuideFresh(guideName, language, interest);
      if (!script) {
        toast.error(t("toast.noGuide"));
        return;
      }

      // 2) Audio (mp3) — fetch Azure once, persist locally for
      //    offline playback. Needs the user's preferred voice; we
      //    pull profiles.preferred_voice for signed-in users and
      //    fall back to the language default for guests.
      let voicePref: string | null = null;
      if (user) {
        const { data } = await supabase
          .from("profiles")
          .select("preferred_voice")
          .eq("user_id", user.id)
          .maybeSingle();
        if (data?.preferred_voice && /-[A-Z][A-Za-z]+Neural$/.test(data.preferred_voice)) {
          voicePref = data.preferred_voice;
        }
      }
      const voice = resolveAzureVoice(language, voicePref) ?? "";
      const audioOk = await fetchAndCacheTour({
        slug: id,
        script,
        language,
        voice,
      });

      // Beka 2026-06-13 — only green the button when audio actually
      // landed on disk. Greening on script-only made the user tap
      // Play offline and get "failed to fetch" because no mp3 was
      // ever downloaded. If audio failed, drop the script from
      // guideCache too so the next render's cache refresh doesn't
      // re-green the button — partial state is worse than no state.
      if (audioOk) {
        // Beka 2026-06-13 — Download must also persist the hero
        // photo for offline rendering. Without this, the user goes
        // offline, opens the attraction, and sees a missing image
        // because the Wikipedia / Azure Blob URL fails to fetch.
        // We bookmark the item (so SavedItem exists) and inline the
        // photo as a data URL via attachPhotoToSavedItem. Already
        // saved? saveItem is idempotent on the id key. Photo
        // unknown / null? attachPhotoToSavedItem no-ops cleanly.
        try {
          if (!isSaved(id)) {
            saveItem({
              id,
              name,
              language,
              savedAt: Date.now(),
              attraction: attraction ?? { name },
              voice: voice || undefined,
              audioReady: true,
            });
          } else {
            updateItem(id, { audioReady: true });
          }
          if (heroPhoto) {
            const { attachPhotoToSavedItem } = await import("@/lib/savedStore");
            void attachPhotoToSavedItem(id, heroPhoto);
          }
          // Beka 2026-07-05 — Download also persists the full gallery
          // (same as Save). See fetchAndCacheGallery in offlineStore.
          void fetchAndCacheGallery(id, heroSlides)
            .then((n) => {
              if (n > 0) updateItem(id, { galleryCount: n });
            })
            .catch(() => {});
        } catch (err) {
          console.warn("[attraction] download photo cache failed", err);
        }
        toast.success(t("toast.downloaded"), {
          description: `${name} · ${t("toast.audioReadyHint")}`,
        });
        setCached(true);
        // Same trip offer as toggleSave — a download implies a save.
        if (user) setShowTripSheet(true);
      } else {
        removeCachedGuide(guideName, language, interest);
        setCached(false);
        toast.error(t("toast.downloadFailed"), {
          description: t("toast.tryAgain"),
        });
      }
    } catch (err) {
      toast.error(t("toast.downloadFailed"), {
        description: t("toast.tryAgain"),
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <section className="px-6 -mt-2 relative z-20">
      <div className="flex items-stretch gap-2.5">
        {/* Play — primary, large, gold. The headline action. */}
        <button
          onClick={onPlay}
          disabled={starting}
          aria-label={t("attr.beginJourney")}
          className="group flex flex-1 items-center justify-center gap-2.5 rounded-2xl bg-gradient-gold px-5 py-3.5 text-primary-foreground shadow-glow transition-smooth hover:scale-[1.01] disabled:opacity-80"
        >
          <span className="grid h-9 w-9 place-items-center rounded-full bg-primary-foreground/15">
            {starting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Play className="h-4 w-4 translate-x-[1px] fill-current" />
            )}
          </span>
          <span className="text-left">
            <span className="block text-[9px] font-semibold uppercase tracking-[0.22em] opacity-70">
              {t("attr.begin")}
            </span>
            <span className="block text-[13px] font-semibold leading-tight">
              {t("attr.listen")}
            </span>
          </span>
        </button>

        {/* Save — secondary outline, icon only. The label it still
            takes is used for aria + the hover tooltip, so the string
            stays translated; see SaveActionTile for why the caption
            itself is gone. */}
        <SaveActionTile
          saved={saved}
          onToggle={toggleSave}
          label={t("card.save")}
          ariaLabel={saved ? t("attr.removeFromSaved") : t("attr.saveForOffline")}
        />

        {/* Download — same auto-collapse behaviour. */}
        <DownloadActionTile
          cached={cached}
          downloading={downloading}
          onClick={downloadOffline}
          label={downloading ? t("card.saving") : cached ? t("card.offline") : t("attr.get")}
          ariaLabel={cached ? t("attr.alreadyDownloaded") : t("card.download")}
        />
      </div>
      {/* Post-save "add to trip?" sheet (Trips Phase 2). Signed-in
          only — Trips is account-gated by spec, and the sheet is
          purely additive: the save/download it follows has already
          completed by the time it appears. */}
      {showTripSheet && user && (
        <AddToTripSheet
          place={{
            slug: id,
            name,
            city: (typeof attraction?.city === "string" && attraction.city) || cityHint,
            imageUrl:
              heroPhoto ??
              (typeof attraction?.image_url === "string" ? attraction.image_url : null),
            // latHint/lngHint first since 2026-11-08: the parent now
            // resolves them to Google's pin (placeLatLng) and only falls
            // back to the guide's own numbers itself, so preferring the
            // raw attraction coords here would undo that for trip maps.
            lat: latHint ?? (typeof attraction?.lat === "number" ? attraction.lat : null),
            lng: lngHint ?? (typeof attraction?.lng === "number" ? attraction.lng : null),
          }}
          onClose={() => setShowTripSheet(false)}
        />
      )}
    </section>
  );
}

/**
 * 64-px square icon-only action tile.
 *
 * Originally (Beka 2026-06-09, Option F) this showed icon + label and
 * collapsed to icon-only when `useLabelFits` measured an overflow.
 * That measurement was never reliable across 45 locales, so both this
 * tile and DownloadActionTile dropped their captions; the `label` prop
 * survives for aria and the tooltip.
 */
function SaveActionTile({
  saved,
  onToggle,
  label,
  ariaLabel,
}: {
  saved: boolean;
  onToggle: () => void;
  label: string;
  ariaLabel: string;
}) {
  /* Beka 2026-10-03 — "Save ღილაკზე ტექსტი გადმოდებულია, საერთოდ
     დამალე ტექსტი და მხოლოდ იკონკა დატოვე."
   *
   * The label is gone. It was already conditional (`labelFits`, via
   * useLabelFits), but that measurement is a best-effort fit check in
   * a 64 px tile, and in the longer locales — Georgian "შენახვა",
   * German "Speichern", Turkish "Kaydet" — it kept guessing wrong and
   * letting the word spill past the border.
   *
   * Dropping it entirely is the better answer anyway, not just the
   * easier one: the tile sits in a row of icon-only actions, the
   * bookmark glyph is universally understood, and a one-word caption
   * at 9 px adds nothing a traveller reads. The saved state was
   * ALREADY label-free for exactly this reason — this just makes the
   * unsaved state consistent with it.
   *
   * Accessibility is unaffected: `aria-label` carries the translated
   * action for screen readers, and `aria-pressed` carries the state.
   * The `label` prop is kept in the signature and fed into aria so
   * callers don't change and the string stays translated.
   */
  return (
    <button
      onClick={onToggle}
      aria-label={ariaLabel || label}
      aria-pressed={saved}
      title={label}
      className={`grid w-[64px] place-items-center rounded-2xl border px-1.5 py-3 transition-smooth ${
        saved
          ? "border-primary/60 bg-primary/15 text-primary"
          : "border-border/70 bg-card text-foreground hover:border-primary/40"
      }`}
    >
      {saved ? (
        <BookmarkCheck className="h-5 w-5 fill-current" />
      ) : (
        <Bookmark className="h-5 w-5" />
      )}
    </button>
  );
}

function DownloadActionTile({
  cached,
  downloading,
  onClick,
  label,
  ariaLabel,
}: {
  cached: boolean;
  downloading: boolean;
  onClick: () => void;
  label: string;
  ariaLabel: string;
}) {
  /* Icon only — the caption is gone. Beka 2026-10-06: "get თუ
   * download ღილაკი გადმოსულია იკონკის გარეთ. მინდა რომ მანდ ტექსტი
   * საერთოდ ამოცვალო და მხოლოდ იკონკა დატოვო."
   *
   * This tile still used `useLabelFits`, which measures the rendered
   * word and hides it when it would not fit. Measuring is guesswork at
   * 9 px across 45 locales — it kept deciding that "Herunterladen" or
   * "Télécharger" fit, and the word spilled past the border. The Save
   * tile next to it hit the identical problem and was fixed the same
   * way; this makes the pair consistent.
   *
   * Accessibility is unchanged: `aria-label` carries the translated
   * action and `title` gives sighted users a hover tooltip, so the
   * string stays translated and callers keep passing `label`. */
  return (
    <button
      onClick={onClick}
      disabled={downloading}
      aria-label={ariaLabel || label}
      title={label}
      className={`grid w-[64px] place-items-center rounded-2xl border px-1.5 py-3 transition-smooth disabled:opacity-80 ${
        cached
          ? "border-emerald-400/50 bg-emerald-500/10 text-emerald-200"
          : "border-border/70 bg-card text-foreground hover:border-primary/40"
      }`}
    >
      {downloading ? (
        <Loader2 className="h-5 w-5 animate-spin" />
      ) : cached ? (
        <CheckCircle2 className="h-5 w-5" />
      ) : (
        <Download className="h-5 w-5" />
      )}
    </button>
  );
}

/**
 * Remove TTS direction markers from a narrated script before display.
 * The narration backend embeds tags like `[PAUSE]`, `[BREAK]`, `[BEAT]`,
 * `(pause)`, and SSML-style `<break time="500ms"/>` to guide the voice
 * synthesiser. They're meaningless when the user is reading, so strip
 * them out and tidy the leftover whitespace.
 */
function stripTtsMarkers(script: string): string {
  if (!script) return "";
  return (
    script
      // `[PAUSE]`, `[BREAK]`, `[BEAT]`, `[silence]` etc. — bracketed cues
      .replace(/\[\s*(?:pause|break|beat|silence|wait|tone|sfx)[^\]]*\]/gi, "")
      // `(pause)`, `(beat)` parenthesised cues
      .replace(/\(\s*(?:pause|break|beat|silence|wait)\s*\)/gi, "")
      // SSML-ish `<break time="500ms"/>` / `<pause/>`
      .replace(/<\s*(?:break|pause)[^>]*\/?>/gi, "")
      // Collapse the double-spaces left behind, but keep paragraph breaks.
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+\n/g, "\n")
  );
}

/* ---------- Lokali rich sections ---------- */

/**
 * Interest picker — single-select chip row. Tapping a chip writes to
 * the global interest preference (lib/interestPreference.ts), which in
 * turn re-fetches the n8n guide with that bias in the payload.
 *
 * Why it lives here (and not on /results): the interest tilts content
 * generation — the per-place narrated guide — not the discovery list.
 * Beka: "მაგის მიხედვით დამიგენერიროს კონტენქტი, … თუ ფოტოგრაფია
 * მაინტერესებს მეტი ინფორმაცია მომცეს ფოტოგრაფიაზე ვიდრე ისტორიაზე."
 *
 * `loading` flips the row's appearance subtly so the user sees the
 * picker is still responsive while the new bias is in flight.
 */
function InterestPicker({
  current,
  onPick,
  loading,
}: {
  current: string;
  onPick: (id: string) => void;
  loading: boolean;
}) {
  const t = useT();
  return (
    <section className="mt-6 px-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-display text-[16px] text-foreground">
          {t("attr.tilt")} <span className="italic text-primary">{t("attr.guide")}</span>
        </h2>
        {loading && (
          <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("attr.updating")}
          </span>
        )}
      </div>
      <p className="mt-1 text-[12px] leading-snug text-muted-foreground">
        {t("filters.interests")}: {t("attr.pickFocus")}
      </p>
      <div
        className="-mx-6 mt-3 overflow-x-auto px-6 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="radiogroup"
        aria-label={t("filters.interests")}
      >
        <div className="flex items-center gap-2">
          {INTERESTS.map((it) => {
            const active = current === it.id;
            return (
              /* Tall tiles with a big glyph, not flat text pills.
               * Beka 2026-10-06: "მინდა Tilt the Guide-ის ღილაკები
               * შევცვალოთ, რამდენად შესაძლებელია იყოს მაღალი და
               * ბუთქუჩა იკონკები."
               *
               * Fixed 78×92 so every tile is the same size whatever
               * the locale does to the word, and the label is
               * line-clamped to two lines instead of being allowed to
               * push the tile wider — the overflow trap that the Save
               * and Download tiles both fell into. Dropped the
               * uppercase + wide tracking for the same reason: it
               * inflates Georgian and German by a third. */
              <button
                key={it.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={t(it.key)}
                onClick={() => {
                  if (!active) onPick(it.id);
                }}
                /* 92 → 76 px tall (Beka 2026-10-11: "ცოტა სიმაღლეში
                 * დააპატარავე"). Width and the 2-line clamp stay, so
                 * the locale-overflow guarantee is unchanged. */
                className={`shrink-0 flex h-[76px] w-[78px] flex-col items-center justify-center gap-1 rounded-2xl border px-1.5 transition-smooth ${
                  active
                    ? "border-primary/60 bg-primary/15 text-primary shadow-soft"
                    : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground"
                }`}
              >
                <span aria-hidden className="text-[24px] leading-none">
                  {it.emoji}
                </span>
                <span className="line-clamp-2 text-center text-[10px] font-semibold leading-tight">
                  {t(it.key)}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/**
 * About — short outside-view description (n8n: outside_desc).
 * FIRST in the body. Hidden when there is nothing useful to show.
 */
function AboutSection({ loading, aboutText }: { loading: boolean; aboutText: string }) {
  const t = useT();
  const fontSize = useReadingSize();
  // Split into readable paragraphs. n8n sometimes returns a single
  // unbroken sentence-pile, sometimes proper paragraphs separated by
  // blank lines. Strategy:
  //   1. If the text already has blank-line breaks, use them.
  //   2. Otherwise, group every ~2 sentences into a paragraph so the
  //      block doesn't read like a wall.
  // Falls back to the original text if nothing splits.
  const paragraphs = useMemo(() => {
    const trimmed = aboutText.trim();
    if (!trimmed) return [];
    const byBlank = trimmed
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (byBlank.length > 1) return byBlank;
    // No blank lines — split on sentence boundaries (handles . ! ?
    // followed by a space + capital/Georgian letter, plus the
    // Armenian/CJK full stops just in case).
    const sentences = trimmed
      .split(/(?<=[.!?。！？])\s+(?=[A-ZА-ЯႠ-ჿ\u10D0-\u10FF])/u)
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length <= 2) return [trimmed];
    const out: string[] = [];
    for (let i = 0; i < sentences.length; i += 2) {
      out.push(sentences.slice(i, i + 2).join(" "));
    }
    return out;
  }, [aboutText]);

  // Keep the skeleton up while *either* endpoint is still in flight,
  // even if `aboutText` has already arrived from fetchAttractions.
  // Without this, About would pop in seconds before Stops because
  // the metadata call is faster than the guide call — Beka asked
  // for them to appear together.
  if (loading) {
    return (
      <section className="mt-8 px-6">
        <div className="flex items-center gap-2">
          <Info className="h-4 w-4 text-primary" />
          <h2 className="font-display text-[20px] text-foreground">
            {t("attr.aboutWord")} <span className="italic text-primary">{t("attr.thisPlace")}</span>
          </h2>
        </div>
        <div className="mt-4 space-y-2">
          <div className="h-3 w-full animate-pulse rounded bg-secondary" />
          <div className="h-3 w-11/12 animate-pulse rounded bg-secondary/70" />
          <div className="h-3 w-9/12 animate-pulse rounded bg-secondary/60" />
        </div>
      </section>
    );
  }
  if (paragraphs.length === 0) return null;
  return (
    <section className="mt-8 px-6">
      <div className="flex items-center gap-2">
        <Info className="h-4 w-4 text-primary" />
        <h2 className="font-display text-[20px] text-foreground">
          {t("attr.aboutWord")} <span className="italic text-primary">{t("attr.thisPlace")}</span>
        </h2>
      </div>
      <div className={PROSE_CLASS} style={{ fontSize }}>
        {paragraphs.map((p, i) => (
          <p key={i}>{p}</p>
        ))}
      </div>
    </section>
  );
}

/* ── Reading prose: one look for all three long sections ─────────────
 * Beka 2026-11-28: "გამოტანილი კონტენტი … სხვა და სხვა ფონტის ზომის:
 * about this place, the story, the tour". They were 13.5 px, 15.5 px and
 * 14 px with three different line heights and opacities. Now one class
 * and one size, which the reader can change with ReadingSizeControl. */
const PROSE_CLASS = "mt-4 space-y-3.5 leading-[1.7] text-foreground/85";

/** "A− A+" for the prose below it. Glyph-only, so it needs no translation;
 *  the aria-labels carry the words for screen readers. */
function ReadingSizeControl() {
  const t = useT();
  const stepNow = useReadingStep();
  const btn =
    "flex h-8 min-w-8 items-center justify-center rounded-full border border-border bg-secondary/40 px-2.5 font-display text-foreground transition-smooth active:scale-95 disabled:opacity-35";
  return (
    <div className="flex items-center gap-1.5" role="group" aria-label={t("attr.textSize")}>
      <button
        type="button"
        onClick={() => setReadingStep(stepNow - 1)}
        disabled={stepNow <= 0}
        aria-label={t("attr.textSmaller")}
        className={`${btn} text-[13px]`}
      >
        A−
      </button>
      <button
        type="button"
        onClick={() => setReadingStep(stepNow + 1)}
        disabled={stepNow >= READING_SIZES.length - 1}
        aria-label={t("attr.textLarger")}
        className={`${btn} text-[17px]`}
      >
        A+
      </button>
    </div>
  );
}

/**
 * Body of "The story" and "The tour". Beka 2026-11-28: "The story და The
 * Tour იყოს აკეცილი". Closed, it shows the opening three lines fading out,
 * so the reader can see there is text there; the button opens the rest.
 * Closing a long tour scrolls its heading back into view, otherwise the
 * reader is left somewhere far below the section they just folded.
 */
function CollapsibleProse({
  paragraphs,
  fontSize,
  sectionRef,
}: {
  paragraphs: string[];
  fontSize: number;
  sectionRef: React.RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const toggle = () => {
    setOpen((was) => {
      if (was) sectionRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return !was;
    });
  };
  return (
    <>
      <div id={bodyId} className={`relative ${PROSE_CLASS}`} style={{ fontSize }}>
        {open ? (
          paragraphs.map((p, i) => <p key={i}>{p}</p>)
        ) : (
          <>
            <p className="line-clamp-3">{paragraphs[0]}</p>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent"
            />
          </>
        )}
      </div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={bodyId}
        className="mt-3 inline-flex items-center gap-1 rounded-full border border-primary/40 px-3.5 py-1.5 text-[13px] font-semibold text-primary transition-smooth active:scale-95"
      >
        {open ? t("card.collapse") : t("card.expand")}
        <ChevronDown className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
    </>
  );
}

/**
 * The story — the local's-view longer narrative (n8n: insider_desc).
 * Renders as readable prose with a Sparkles glyph so it reads warmer
 * than the factual "About" block above. Hidden when n8n didn't ship one.
 */
function StorySection({ storyText }: { storyText?: string }) {
  const t = useT();
  const fontSize = useReadingSize();
  const ref = useRef<HTMLElement | null>(null);
  if (!storyText || !storyText.trim()) return null;
  // insider_desc may arrive as one long line or as paragraphs — split
  // on blank lines so multi-paragraph stories stay readable.
  const paragraphs = storyText
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return (
    <section ref={ref} className="mt-8 scroll-mt-4 px-6">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-primary" />
        <h2 className="font-display text-[20px] text-foreground">
          {t("attr.theWord")} <span className="italic text-primary">{t("attr.story")}</span>
        </h2>
      </div>
      <CollapsibleProse paragraphs={paragraphs} fontSize={fontSize} sectionRef={ref} />
    </section>
  );
}

/**
 * The stops — the full narrated audio-guide content (n8n: script).
 * Rendered as continuous flowing paragraphs with NO chapter cards
 * or stop numbers — Beka's request was to keep all the content but
 * drop the divisions/chapters. TTS markers like [PAUSE] are stripped
 * via stripTtsMarkers so the on-screen text stays clean.
 */
function StopsSection({ script, loading }: { script: string; loading: boolean }) {
  const t = useT();
  const fontSize = useReadingSize();
  const ref = useRef<HTMLElement | null>(null);
  const paragraphs = useMemo(
    () =>
      stripTtsMarkers(script)
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        // Drop short stand-alone lines that look like stop headings
        // (e.g. "Stop 1", "1.", "## Welcome") so we end up with prose
        // only, no leftover chapter scaffolding.
        .filter(
          (p) =>
            p.length > 0 &&
            !/^#{1,3}\s+/.test(p) &&
            !/^\s*(?:stop\s*\d+|\d+\s*[.)])\s*[:\-—]?\s*[^\n]{0,40}$/i.test(p),
        ),
    [script],
  );

  // Tall skeleton while we wait for either endpoint — synchronizes
  // with AboutSection so they swap from skeleton to content together
  // (Beka's request — see the analogous comment in AboutSection).
  if (loading) {
    return (
      <section className="mt-8 px-6">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-primary" />
          <h2 className="font-display text-[20px] text-foreground">
            {t("attr.theWord")} <span className="italic text-primary">{t("attr.stopsWord")}</span>
          </h2>
        </div>
        {/* Rotating progress copy — gives the user something thoughtful
            to read while the LLM is generating the narrated guide
            (5-10s on a fresh fetch). Skipped on cache hits because
            this branch only runs while loading is true. */}
        <LoadingMessages className="mt-4" />
        <div className="mt-4 space-y-2.5">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <div
              key={i}
              className="h-3 animate-pulse rounded bg-secondary"
              style={{ width: `${86 + ((i * 11) % 14)}%` }}
            />
          ))}
        </div>
      </section>
    );
  }

  if (paragraphs.length === 0) return null;

  return (
    <section ref={ref} className="mt-8 scroll-mt-4 px-6">
      <div className="flex items-center gap-2">
        <BookOpen className="h-4 w-4 text-primary" />
        <h2 className="font-display text-[20px] text-foreground">
          {t("attr.theWord")} <span className="italic text-primary">{t("attr.stopsWord")}</span>
        </h2>
      </div>
      <CollapsibleProse paragraphs={paragraphs} fontSize={fontSize} sectionRef={ref} />
    </section>
  );
}

// Chip tone classes. The `text-*-200` colours read fine against the
// dark background, but on light theme they disappear into the
// matching tint background (Beka caught the Key Facts and What-to-
// look-for chips going invisible). `[.light_&]:text-*-800` swaps in
// a high-contrast deep variant whenever the `.light` class is on
// <html>; on dark theme the bracket selector simply doesn't apply.
const TONE_CLASSES: Record<string, string> = {
  emerald:
    "border-emerald-400/30 bg-emerald-500/10 text-emerald-200 [.light_&]:text-emerald-800 [.light_&]:border-emerald-500/40",
  sky: "border-sky-400/30 bg-sky-500/10 text-sky-200 [.light_&]:text-sky-800 [.light_&]:border-sky-500/40",
  amber:
    "border-amber-400/30 bg-amber-500/10 text-amber-200 [.light_&]:text-amber-800 [.light_&]:border-amber-500/40",
};

function ChipsSection({
  title,
  emoji,
  icon,
  tone,
  items,
}: {
  title: string;
  // Section-header emoji prefix. Beka asked for warmth on the
  // facts/look-for/tips/nearby titles — emoji reads friendlier than
  // a stripped lucide glyph in the heading position.
  emoji?: string;
  icon: React.ReactNode;
  tone: "emerald" | "sky" | "amber";
  items?: string[];
}) {
  if (!items || items.length === 0) return null;
  return (
    <section className="mt-8 px-6">
      <h2 className="font-display text-[20px] text-foreground">
        {emoji && (
          <span className="mr-2" aria-hidden>
            {emoji}
          </span>
        )}
        {title}
      </h2>
      <div className="mt-4 flex flex-wrap gap-2">
        {items.map((item, i) => (
          <span
            key={i}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11.5px] leading-tight ${TONE_CLASSES[tone]}`}
          >
            {icon}
            {item}
          </span>
        ))}
      </div>
    </section>
  );
}

/**
 * Map — pinned at the bottom of the page. Uses Leaflet with the same
 * dark CARTO basemap as the dedicated /map page so the visual sits in
 * the same family as the user's "Saved" map. The current attraction
 * is the primary gold pin; any saved place within ~5 km drops as a
 * secondary outlined pin (tap → navigate to that attraction). The
 * "Open in Google Maps" handoff below the canvas deep-links to the
 * Maps app for turn-by-turn directions from the user's location —
 * we deliberately don't ask for geolocation permission ourselves.
 *
 * Hidden when n8n didn't ship coords (older attractions or LLM dropout).
 */
function MapSection({
  lat,
  lng,
  mapsHref,
  name,
  currentSlug,
  cityHint,
}: {
  lat?: number;
  lng?: number;
  /** The parent's placeMapsHref: Google's own place link, or a search
   *  by name. Replaces the coordinate-pin URL this section used to
   *  build for itself (Beka 2026-11-08, #1). */
  mapsHref: string;
  name: string;
  currentSlug: string;
  /** City fallback for the nearby-pin attraction hints. Beka/tsc
   *  2026-07-05: the pin click handlers referenced the PARENT
   *  component's `searchCity` — an identifier that does not exist in
   *  this component's scope. Vite/esbuild ships that without
   *  type-checking, so it was a latent runtime ReferenceError the
   *  first time a user tapped a nearby pin whose saved attraction had
   *  no `city` of its own. Passed explicitly now. */
  cityHint?: string;
}) {
  const navigate = useNavigate();
  const saved = useSavedItems();
  const t = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<unknown>(null);
  const markersRef = useRef<unknown[]>([]);
  const [ready, setReady] = useState(false);

  // Saved places within ~5 km of the current attraction (excluding
  // the place itself). 5 km matches "next-stop walking radius" for a
  // city wander — close enough that surfacing them as pins is useful,
  // far enough that we don't hide a saved place a metro stop away.
  const nearby = useMemo(() => {
    if (typeof lat !== "number" || typeof lng !== "number") return [];
    return saved
      .filter((s) => s.id !== currentSlug)
      .filter((s) => typeof s.attraction.lat === "number" && typeof s.attraction.lng === "number")
      .map((s) => ({
        item: s,
        distanceKm: haversineKm(lat, lng, s.attraction.lat as number, s.attraction.lng as number),
      }))
      .filter((p) => p.distanceKm <= 5)
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }, [saved, lat, lng, currentSlug]);

  // Initialise the Leaflet map once we have coords. Re-mounts if the
  // attraction's coords change (e.g. user navigates between places).
  useEffect(() => {
    if (typeof lat !== "number" || typeof lng !== "number") return;
    let cancelled = false;
    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled || !containerRef.current) return;

      const map = L.map(containerRef.current, {
        center: [lat, lng],
        zoom: 15,
        zoomControl: true,
        attributionControl: false,
        // Embedded inside a scrolling page — disable wheel zoom so the
        // user doesn't accidentally zoom the map while scrolling past.
        scrollWheelZoom: false,
      });
      L.control.attribution({ position: "bottomleft", prefix: false }).addTo(map);
      // OSM tiles + `.map-dark` filter — CARTO now requires an API key
      // and watermarks unauthenticated tiles (see map.tsx note).
      containerRef.current?.classList.add("map-dark");
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap",
        maxZoom: 19,
      }).addTo(map);

      mapRef.current = map;
      setReady(true);
    })();
    return () => {
      cancelled = true;
      // Not a bare remove() — a zoom animation still in flight would
      // fire its callback on the dead map 250 ms later. See
      // destroyLeafletMap.ts for the Leaflet source this works around.
      destroyLeafletMap(mapRef.current);
      mapRef.current = null;
      markersRef.current = [];
      setReady(false);
    };
  }, [lat, lng]);

  // Render markers (primary attraction + nearby saved places). Re-runs
  // when the saved-list mutates so freshly-saved places show up live.
  useEffect(() => {
    if (!ready) return;
    if (typeof lat !== "number" || typeof lng !== "number") return;
    let cancelled = false;
    (async () => {
      const L = (await import("leaflet")).default;
      if (cancelled) return;
      const map = mapRef.current as L.Map | null;
      if (!map) return;

      // Wipe any previous markers before re-rendering.
      markersRef.current.forEach((m) => (m as L.Marker).remove());
      markersRef.current = [];

      // Primary marker — bigger gold pin with a strong ping so the
      // user can spot "I'm here" at a glance.
      const primaryIcon = L.divIcon({
        className: "tg-pin-primary",
        html: `
          <div class="relative flex items-center justify-center">
            <span class="absolute h-10 w-10 rounded-full bg-primary/40 animate-ping"></span>
            <span class="relative grid h-9 w-9 place-items-center rounded-full bg-gradient-gold text-primary-foreground shadow-glow border-2 border-primary-foreground/40">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z"/></svg>
            </span>
          </div>`,
        iconSize: [40, 40],
        iconAnchor: [20, 36],
      });
      const primary = L.marker([lat, lng], {
        icon: primaryIcon,
        zIndexOffset: 500,
      }).addTo(map);
      primary.bindTooltip(name, {
        direction: "top",
        offset: [0, -30],
        className: "tg-tooltip",
      });
      markersRef.current.push(primary);

      // Secondary markers for nearby saved places — smaller, outlined,
      // tappable to dive straight into that attraction's guide. We
      // bind a popup (not a tooltip) so the first tap on mobile shows
      // the place's name + an explicit "Open guide" affordance — a
      // bound tooltip on touch can swallow the first tap, requiring
      // a second tap to fire the click handler.
      nearby.forEach(({ item, distanceKm }) => {
        const sLat = item.attraction.lat as number;
        const sLng = item.attraction.lng as number;
        const icon = L.divIcon({
          className: "tg-pin-saved",
          html: `
            <div class="relative flex items-center justify-center" style="cursor: pointer;">
              <span class="relative grid h-6 w-6 place-items-center rounded-full bg-card text-primary border border-primary/60 shadow-soft">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M6 3a2 2 0 0 0-2 2v16l8-5 8 5V5a2 2 0 0 0-2-2H6z"/></svg>
              </span>
            </div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 22],
        });
        const marker = L.marker([sLat, sLng], { icon, riseOnHover: true }).addTo(map);

        // Click anywhere on the pin → navigate immediately. This
        // covers desktop clicks and the mobile case where a tap
        // doesn't go through the popup's "Open" button.
        marker.on("click", () => {
          const targetSlug = attractionSlug(item.name);
          setAttractionHint(targetSlug, {
            name: item.name,
            ...(item.attraction?.name_en ? { name_en: item.attraction.name_en } : {}),
            city: (item.attraction.city as string | undefined) ?? cityHint,
          });
          navigate({ to: "/attraction/$id", params: { id: targetSlug } });
        });

        // Popup gives a clearer "you're about to leave this page"
        // confirmation, especially for users who tap a pin to peek
        // at the name before committing.
        const safeName = item.name.replace(/&/g, "&amp;").replace(/</g, "&lt;");
        const distLabel =
          distanceKm < 1
            ? t("attr.metersAway", { n: Math.round(distanceKm * 1000) })
            : t("attr.kmAway", { n: distanceKm.toFixed(1) });
        marker.bindPopup(
          `<div style="font-family: inherit; min-width: 140px;">
            <div style="font-weight: 600; font-size: 13px; line-height: 1.3;">${safeName}</div>
            <div style="font-size: 10.5px; opacity: 0.65; margin-top: 2px;">${distLabel}</div>
            <a href="#" class="tg-popup-open" style="display: inline-flex; align-items: center; gap: 4px; margin-top: 8px; font-size: 11px; font-weight: 700; text-decoration: none; color: inherit;">
              ${t("attr.openGuide")} <span style="font-size: 13px; line-height: 1;">→</span>
            </a>
          </div>`,
          { closeButton: false, offset: [0, -10] },
        );
        marker.on("popupopen", (e) => {
          const link = (e.popup.getElement() as HTMLElement | null)?.querySelector(
            ".tg-popup-open",
          );
          link?.addEventListener("click", (ev) => {
            ev.preventDefault();
            const targetSlug = attractionSlug(item.name);
            setAttractionHint(targetSlug, {
              name: item.name,
              ...(item.attraction?.name_en ? { name_en: item.attraction.name_en } : {}),
              city: (item.attraction.city as string | undefined) ?? cityHint,
            });
            navigate({ to: "/attraction/$id", params: { id: targetSlug } });
          });
        });
        markersRef.current.push(marker);
      });

      // Frame the view: if there are nearby pins, fit them all; else
      // just centre on the primary at a comfortable street zoom.
      if (nearby.length > 0) {
        const bounds = L.latLngBounds([
          [lat, lng] as [number, number],
          ...nearby.map(
            (n) =>
              [n.item.attraction.lat as number, n.item.attraction.lng as number] as [
                number,
                number,
              ],
          ),
        ]);
        map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
      } else {
        map.setView([lat, lng], 15, { animate: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, lat, lng, name, nearby, navigate, t]);

  if (typeof lat !== "number" || typeof lng !== "number") return null;
  const gmapsHref = mapsHref;
  const nearbyHint =
    nearby.length > 0
      ? nearby.length === 1
        ? t("attr.savedNearbyOne", { n: nearby.length })
        : t("attr.savedNearbyMany", { n: nearby.length })
      : t("attr.tapDirections");

  return (
    <section className="mt-8 px-6">
      <h2 className="font-display text-[20px] text-foreground">
        <span className="mr-2" aria-hidden>
          🗺️
        </span>
        {t("attr.onTheMap")} <span className="italic text-primary">{t("attr.mapWord")}</span>
      </h2>
      {/* `isolate` traps Leaflet's high internal z-indexes (panes
          200-700, controls 800) inside this wrapper's stacking
          context. Without it the marker / control layers can paint
          over the TabBar (z-40) when the user scrolls the map close
          to the bottom of the viewport — exactly what Beka caught. */}
      <div className="mt-4 isolate overflow-hidden rounded-2xl border border-border bg-card shadow-soft">
        <div
          ref={containerRef}
          aria-label={t("attr.mapOf", { name })}
          className="h-[260px] w-full bg-secondary"
        />
        <a
          href={gmapsHref}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-foreground transition-smooth hover:bg-secondary"
        >
          <span className="flex items-center gap-2.5">
            <span className="grid h-7 w-7 place-items-center rounded-full bg-primary/10 text-primary">
              <Compass className="h-3.5 w-3.5" />
            </span>
            <span className="text-[12.5px] font-semibold leading-tight">
              {t("attr.openInGmaps")}
            </span>
          </span>
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        </a>
      </div>
      <p className="mt-2 text-[11px] leading-snug text-muted-foreground">{nearbyHint}</p>
    </section>
  );
}

/**
 * Great-circle distance between two lat/lng points in kilometres.
 * Plain Haversine — accurate enough for "is this saved place nearby?"
 * radius checks; we never need sub-metre precision here.
 */
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const TIP_ICONS = [Clock, Camera, Coffee, Shirt, Timer];

function TipsSection({ items }: { items?: string[] }) {
  const t = useT();
  if (!items || items.length === 0) return null;
  return (
    <section className="mt-8 px-6">
      <h2 className="font-display text-[20px] text-foreground">
        <span className="mr-2" aria-hidden>
          🎒
        </span>
        {t("attr.practical")} <span className="italic text-primary">{t("attr.tips")}</span>
      </h2>
      <ul className="mt-4 flex flex-col gap-2.5">
        {items.map((tip, i) => {
          const Icon = TIP_ICONS[i % TIP_ICONS.length];
          return (
            <li
              key={i}
              className="flex items-start gap-3 rounded-xl border border-border/60 bg-card px-3.5 py-3"
            >
              <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
                <Icon className="h-3.5 w-3.5" />
              </span>
              <span className="text-[12.5px] leading-relaxed text-foreground/85">{tip}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * MuseumHighlightsSection — full "must-see" list for one museum, with
 * an in-museum search box.
 *
 * Beka 2026-08-08: pagination removed. It used to show the top 30 in
 * 3 pages of 10, which silently TRUNCATED bigger collections — he
 * curated 50 works for the Louvre and only 30 were reachable. Now
 * every highlight renders in one scrollable list (no page hops), and
 * a search field filters by name / artist / era / gallery so a
 * specific piece can be found without scrolling a 50-item list.
 *
 * Each item shows the artwork's name, era, brief summary, vivid
 * story, and gallery hint. Cache hits land in 50-100 ms; first-fetch
 * on a fresh (museum, lang) tuple takes 30-60 s — gated by the
 * loading skeleton.
 */
function MuseumHighlightsSection({
  museum,
  highlights,
  loading,
  language,
}: {
  /** The matched museum — used to scope the per-highlight photo lookup
   *  so "Mona Lisa" doesn't resolve to a hair salon and "Liberty
   *  Leading the People" doesn't resolve to a Tbilisi bank. */
  museum: Museum;
  highlights: MuseumHighlight[] | null;
  loading: boolean;
  /** User's language — passed down to the per-card mini player so its
   *  TTS request lands in the right voice. */
  language: string;
}) {
  const t = useT();
  const { user } = useAuth();
  /** In-museum artwork filter (Beka 2026-08-08). */
  const [q, setQ] = useState("");
  /**
   * Sort mode. "curated" is the museum's own importance order — the
   * highlights prompt emits top-tier works first, so it doubles as
   * the popularity ranking (we have no view counts to sort by, and
   * inventing one would be worse than using the curator order).
   * "era" is the one a visitor actually walks with: oldest → newest.
   */
  const [sort, setSort] = useState<"curated" | "az" | "era">("curated");

  // ─── Voice resolution for per-card mini players ─────────────
  // Beka 2026-06-11: the must-see mini Play button was firing
  // /api/tts WITHOUT a voice field, and the route rejects requests
  // with missing voice (returns "missing voice" 400). Result: every
  // card's Play tap silently no-op'd. We load the user's preferred
  // voice ONCE here at the section level and pass it down to all
  // visible HighlightCards instead of each card doing its own
  // Supabase round-trip. Falls back to the language default via
  // resolveAzureVoice when the user hasn't set a preference.
  const [voice, setVoice] = useState<string>("");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let voicePref: string | null = null;
      if (user) {
        try {
          const { data } = await supabase
            .from("profiles")
            .select("preferred_voice")
            .eq("user_id", user.id)
            .maybeSingle();
          if (data?.preferred_voice && /-[A-Z][A-Za-z]+Neural$/.test(data.preferred_voice)) {
            voicePref = data.preferred_voice;
          }
        } catch {
          /* network/timeout — fall back to language default below */
        }
      }
      if (cancelled) return;
      setVoice(resolveAzureVoice(language, voicePref) ?? "");
    })();
    return () => {
      cancelled = true;
    };
  }, [user, language]);
  const sectionRef = useRef<HTMLElement | null>(null);

  // Filtered view. `rank` is captured BEFORE filtering so a searched
  // item keeps its real position in the museum's curated order (the
  // Mona Lisa stays "#1" even when it's the only row on screen).
  // Matching is diacritic-insensitive so "Venus de Milo" finds
  // "Vénus de Milo" and "cezanne" finds "Cézanne".
  const ranked = useMemo(
    () => (highlights ?? []).map((h, i) => ({ h, rank: i + 1 })),
    [highlights],
  );
  const visible = useMemo(() => {
    const needle = foldForSearch(q);
    const filtered = !needle
      ? ranked
      : ranked.filter(({ h }) =>
          [h.name, h.name_en, h.artist, h.era, h.location_hint]
            .filter((v): v is string => typeof v === "string" && v.length > 0)
            .some((v) => foldForSearch(v).includes(needle)),
        );
    if (sort === "curated") return filtered;
    const out = [...filtered];
    if (sort === "az") {
      out.sort((a, b) => foldForSearch(a.h.name).localeCompare(foldForSearch(b.h.name)));
    } else {
      // Oldest first; anything we can't date sinks to the bottom
      // rather than polluting the timeline with 0s.
      out.sort((a, b) => {
        const ya = eraToYear(a.h.era);
        const yb = eraToYear(b.h.era);
        if (ya === null && yb === null) return a.rank - b.rank;
        if (ya === null) return 1;
        if (yb === null) return -1;
        return ya - yb || a.rank - b.rank;
      });
    }
    return out;
  }, [ranked, q, sort]);

  // Loading skeleton — three placeholder rows so the section's
  // footprint is roughly correct when content lands and the rest of
  // the page doesn't jump.
  if (loading) {
    return (
      <section className="mt-8 px-6">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h2 className="font-display text-[20px] text-foreground">{t("highlights.title")}</h2>
        </div>
        <p className="mt-1 text-[12px] text-muted-foreground">{t("highlights.subtitle")}</p>
        <div className="mt-4 flex flex-col gap-3">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-[120px] animate-pulse rounded-2xl border border-border/60 bg-card"
            />
          ))}
        </div>
        <LoadingMessages className="mt-4" />
      </section>
    );
  }

  if (!highlights || highlights.length === 0) {
    return (
      <section className="mt-8 px-6">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          <h2 className="font-display text-[20px] text-foreground">{t("highlights.title")}</h2>
        </div>
        <p className="mt-2 text-[12.5px] text-muted-foreground">{t("highlights.empty")}</p>
      </section>
    );
  }

  return (
    <section id="museum-highlights" ref={sectionRef} className="mt-8 px-6 scroll-mt-4">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-primary" />
        <h2 className="font-display text-[20px] text-foreground">{t("highlights.title")}</h2>
      </div>
      <p className="mt-1 text-[12px] text-muted-foreground">{t("highlights.subtitle")}</p>

      {/* In-museum search — filters the curated list by artwork name,
          artist, era or gallery. Only shown once the collection is
          big enough that scanning it by eye gets tedious. */}
      {ranked.length > 8 && (
        <div className="mt-4 flex items-center gap-2.5 rounded-full border border-border bg-card px-3.5 py-2 shadow-soft">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2.2} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("highlights.searchPh")}
            aria-label={t("highlights.searchPh")}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ("")}
              aria-label={t("trips.cancel")}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-muted-foreground transition-smooth hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Count + sort row. The count reassures the user the WHOLE
          collection is here (Beka's 50 Louvre works used to cap at
          30) and doubles as the search result counter. */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          {q
            ? t("highlights.found").replace("{n}", String(visible.length))
            : t("highlights.count").replace("{n}", String(ranked.length))}
        </p>
        {ranked.length > 8 && (
          <div className="inline-flex rounded-full border border-border bg-card p-0.5">
            {(
              [
                ["curated", t("highlights.sortCurated")],
                ["az", t("highlights.sortAz")],
                ["era", t("highlights.sortEra")],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setSort(mode)}
                className={`rounded-full px-2.5 py-1 text-[10.5px] font-bold transition-smooth ${
                  sort === mode
                    ? "bg-gradient-gold text-primary-foreground shadow-glow"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {visible.length === 0 ? (
        <p className="mt-4 rounded-2xl border border-dashed border-border bg-card/50 px-4 py-6 text-center text-[12.5px] text-muted-foreground">
          {t("highlights.noMatch")}
        </p>
      ) : (
        <ol className="mt-3 flex flex-col gap-3">
          {visible.map(({ h, rank }) => (
            <HighlightCard
              key={`${h.name_en ?? h.name}-${rank}`}
              h={h}
              rank={rank}
              museum={museum}
              language={language}
              voice={voice}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * Lowercase + strip diacritics for search matching, so "cezanne"
 * matches "Cézanne" and "venus" matches "Vénus". Mirrors the server's
 * foldDiacritics (sharedCache.server.ts) but lives here because that
 * module is server-only.
 */
function foldForSearch(s: string): string {
  return s.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Turn a free-form era label into a sortable year for the
 * chronological view. Handles the shapes the highlights prompt
 * actually emits:
 *   "c. 1503-1519"          → 1503
 *   "1665"                   → 1665
 *   "2nd century BCE"        → -150   (BCE ⇒ negative, mid-century)
 *   "13th-century Romanesque"→ 1250
 *   "Ming Dynasty"           → null   (undatable → sinks to bottom)
 * Returns null when nothing numeric can be read, so the caller can
 * park those items at the end instead of pretending they're year 0.
 */
function eraToYear(era?: string | null): number | null {
  if (!era) return null;
  const s = era.toLowerCase();
  const bce = /\b(bce|bc)\b/.test(s);
  // "Nth century" → midpoint of that century (2nd c. ⇒ 150).
  const century = s.match(/(\d{1,2})\s*(?:st|nd|rd|th)?[\s-]*century/);
  if (century) {
    const n = parseInt(century[1], 10);
    if (Number.isFinite(n)) {
      const mid = (n - 1) * 100 + 50;
      return bce ? -mid : mid;
    }
  }
  // Otherwise the first 3-4 digit run is the year.
  const year = s.match(/\d{3,4}/);
  if (year) {
    const n = parseInt(year[0], 10);
    if (Number.isFinite(n)) return bce ? -n : n;
  }
  return null;
}

/**
 * HighlightCard — single museum-highlight row with a Wikipedia-sourced
 * thumbnail. The photo is fetched lazily per card so the section
 * renders text-first; the image fades in once Wikipedia returns.
 *
 * fetchPlacePhoto already memoizes per (name, lang, city) in an
 * in-memory map, so re-renders within the same session don't re-hit
 * the network. Cross-session caching happens at the route level
 * (the highlights payload itself caches in Supabase).
 */
function HighlightCard({
  h,
  rank,
  museum,
  language,
  voice,
}: {
  h: MuseumHighlight;
  rank: number;
  museum: Museum;
  language: string;
  /** Azure voice id (e.g. "ka-GE-EkaNeural") resolved at the section
   *  level. Required by /api/tts — without it the route 400s.
   *  Empty string short-circuits the mini player so we don't fire a
   *  request we know will fail. */
  voice: string;
}) {
  const t = useT();
  // Auth gate for the mini player. Beka caught the leak during
  // pre-launch device testing: must-see TTS was firing /api/tts for
  // signed-out users, costing Azure quota and giving anonymous
  // listeners a feature that's otherwise behind the sign-in wall.
  // Mirror the same hook the page-level Begin/Listen + Save +
  // Download buttons use.
  const { user } = useAuth();
  const requireSignIn = useRequireSignIn();
  const [photo, setPhoto] = useState<string | null>(null);

  // Beka 2026-06-11: cards used to render brief + story fully in the
  // collapsed state. The wall of text pushed the Play row way down
  // and made the section feel heavy. Now the collapsed view shows
  // only title + era + brief (matching the destinations card style),
  // and the chevron next to Play/Pause/Stop reveals the longer
  // `story` + `location_hint`. Default = collapsed.
  const [expanded, setExpanded] = useState(false);

  // Per-card audio state — Beka asked for individual narrate buttons
  // on each highlight card, separate from the page-level Begin/Listen
  // button. TTS narrates `brief + story` (~50-100 words) so each clip
  // is a tight 15-30 s read. Audio blob is generated on first Play
  // press and held in component state for replay.
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [paused, setPaused] = useState(false);
  const ttsText = [h.brief, h.story].filter((s) => s && s.trim().length > 0).join(" ");

  const ensureAudio = async (): Promise<string | null> => {
    if (audioUrl) return audioUrl;
    if (!ttsText) return null;
    if (!voice) return null; // section hasn't resolved a voice yet
    setGenerating(true);
    // 20 s timeout for highlight mini-players. The text is short
    // (~50-100 words = ~5 s of audio) so Azure normally returns
    // in 1-3 s. Anything past 20 s is stuck — surface a toast
    // instead of leaving the card spinning forever. Beka 2026-06-11
    // audit fix.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        // Signed-in user's token — /api/tts synthesises only for a session.
        headers: { "Content-Type": "application/json", ...(await authHeader()) },
        // Beka 2026-06-11 fix: must-see voice didn't play because
        // we omitted `voice`, which /api/tts requires (the route
        // returns 400 "missing voice" otherwise). Now we send the
        // voice resolved at section level.
        body: JSON.stringify({ script: ttsText, language, voice }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (blob.size < 200 || !blob.type.toLowerCase().includes("audio")) {
        throw new Error("Invalid audio response");
      }
      const url = URL.createObjectURL(blob);
      // Revoke any stale URL before replacing (defensive — the card
      // itself only ever calls this once per mount, but a future
      // refactor that re-triggers playback shouldn't leak Blobs).
      setAudioUrl((prev) => {
        if (prev && prev !== url) URL.revokeObjectURL(prev);
        return url;
      });
      return url;
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      if (isAbort) {
        toast.error(t("toast.couldNotLoadGuide"), {
          description: t("toast.tryAgainPlease"),
        });
      }
      return null;
    } finally {
      clearTimeout(timeout);
      setGenerating(false);
    }
  };
  const handlePlay = async () => {
    // Auth gate first — signed-out users see the toast + Sign in
    // action instead of a silent Azure TTS hit.
    if (!audioUrl && !requireSignIn(user, "listen")) return;
    if (!audioUrl) {
      // Fetch + autoPlay via the <audio> mount below.
      await ensureAudio();
      return;
    }
    const a = audioRef.current;
    if (a && a.paused) a.play().catch(() => {});
  };
  const handlePause = () => {
    const a = audioRef.current;
    if (a && !a.paused) a.pause();
  };
  const handleStop = () => {
    const a = audioRef.current;
    if (!a) return;
    a.pause();
    a.currentTime = 0;
    setPlaying(false);
    setPaused(false);
  };
  // Cleanup blob URL on unmount.
  useEffect(() => {
    const a = audioRef.current;
    return () => {
      if (a) {
        a.pause();
        a.src = "";
      }
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, []);
  const queryName = h.name_en ?? h.name;
  useEffect(() => {
    if (!queryName) return;
    let cancelled = false;
    // Search candidate order matters. wikipediaPhoto on the server
    // tries (1) direct page summary by exact title (2) intitle:
    // phrase search (3) full-text search — in that order. Stage 1
    // and 2 only hit a clean artwork page when the query IS the
    // artwork name.
    //
    // Strip any parenthetical disambiguator the curator added —
    // "The Cloisters (entire building and collection)" → "The Cloisters"
    // — so the direct page lookup gets a clean shot.
    //
    // Then try a sequence that forces artwork-style disambiguation:
    //   1. bare base name                     — direct page hit
    //   2. base + "painting" / "sculpture"    — disambiguates from
    //      films, songs, books with the same title (Beka's Lacemaker
    //      came back as Isabelle Huppert's 1977 movie because the
    //      bare title page redirects to the film)
    //   3. base + museum                      — for ambiguous items
    //   4. base + museum + city               — last resort
    const baseName = queryName.replace(/\s*\([^)]*\)\s*$/g, "").trim() || queryName;
    // Crude but effective bucket guess. If we knew the medium for
    // each highlight we'd use it; we don't, so include the most
    // common artwork media as separate candidates.
    (async () => {
      // Candidate query ladder (Beka's iterative tuning):
      //   1. Parenthesised artist — Wikipedia's canonical
      //      disambiguator format. "The Swing (Fragonard)" lands
      //      directly on the painting article via REST summary.
      //   2. Bare base name — many artworks have their own
      //      article at exactly the bare title ("The Turkish Bath",
      //      "Mona Lisa", "The Night Watch") so a direct-page
      //      lookup wins here without any disambiguation.
      //   3. Medium-qualified — "painting", "sculpture", "artwork".
      //      Disambiguates between same-named films / books / songs.
      //   4. Museum-qualified — Beka's `museumToReject` filter on
      //      api.photo.ts now catches the museum-self misfires the
      //      raw museum-suffix used to produce.
      //   5. Artist-suffixed (no parens) — last resort. This form
      //      USED to be candidate #1, but the no-paren version
      //      ("The Turkish Bath Ingres") routinely landed on the
      //      artist's biography page (lead image: a portrait photo
      //      of the painter). api.photo.ts's `artistToReject` +
      //      `isPersonBiography` filters now catch that, but the
      //      direct/intitle paths above already resolve most cases.
      const artist = typeof h.artist === "string" ? h.artist.trim() : "";
      // Wikipedia disambiguates by SURNAME, not full name. The article
      // for Vermeer's painting lives at "The Lacemaker (Vermeer)", not
      // "The Lacemaker (Johannes Vermeer)" — Beka caught us missing
      // the painting article because the full-name candidate 404'd
      // and we fell through to the bare title, which Wikipedia
      // resolves to its disambiguation page (where the 1981 film
      // poster lives among other senses). Same shape for Fragonard's
      // "The Swing" — article at "The Swing (Fragonard)", not
      // "The Swing (Jean-Honoré Fragonard)". Try the surname-only
      // disambiguator first, then the full name, then bare.
      const artistSurname = artist ? (artist.split(/\s+/).filter(Boolean).pop() ?? "") : "";
      const candidates: string[] = [];
      if (artistSurname && artistSurname !== artist) {
        candidates.push(`${baseName} (${artistSurname})`);
      }
      if (artist) {
        candidates.push(`${baseName} (${artist})`);
      }
      candidates.push(
        baseName,
        `${baseName} painting`,
        `${baseName} sculpture`,
        `${baseName} artwork`,
        `${baseName} ${museum.name}`,
        `${baseName} ${museum.name} ${museum.city}`,
      );
      if (artist) {
        candidates.push(`${baseName} ${artist}`);
      }
      for (const q of candidates) {
        if (cancelled) return;
        // scope="artwork" tells /api/photo to skip Google Places
        // entirely and go straight to Wikipedia. Google Places kept
        // returning Tbilisi-area matches (Liberty Bank, a residential
        // street called "The Lacemaker") because the project's API
        // key carries a Tbilisi regional bias that overrides the
        // city= param we send. Artworks aren't places — Wikipedia
        // is the right source.
        // Pass the museum name through so /api/photo can try the
        // museum's own collection API first (currently the Met) and
        // only fall back to Wikipedia / Google when the museum
        // doesn't have a usable public API. Pass the artist name
        // through so /api/photo can reject Wikipedia hits that
        // landed on the artist's biography page.
        const url = await fetchPlacePhoto(
          q,
          "en",
          museum.city,
          "artwork",
          museum.name,
          artist || null,
        );
        if (cancelled) return;
        if (url) {
          setPhoto(url);
          return;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [queryName, h.artist, museum.name, museum.city]);

  return (
    <li className="overflow-hidden rounded-2xl border border-border bg-card transition-smooth hover:border-primary/40">
      {photo && (
        // Artwork-friendly framing: a single fixed 160px row with
        // `object-cover` was cropping the top/bottom of tall paintings
        // (Beka caught the Mona Lisa losing its face + landscape). We
        // need the WHOLE work visible. Two changes:
        //   - bump the container to 280px so vertical paintings have
        //     room to breathe without dwarfing landscape works,
        //   - swap to `object-contain` so the painting is letterboxed
        //     in full instead of cropped — the card background (the
        //     dark bg-secondary) handles the bars cleanly.
        <div className="relative h-[280px] w-full overflow-hidden bg-secondary">
          <img
            src={photo}
            alt={h.name}
            loading="lazy"
            onError={() => setPhoto(null)}
            className="h-full w-full object-contain"
          />
          {/* Rank pill on top of image */}
          <div className="absolute left-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-full border border-primary/60 bg-background/70 text-[11px] font-bold text-primary backdrop-blur-md">
            {rank}
          </div>
        </div>
      )}
      <div className="p-4">
        {/* When there's no photo yet, show the rank inline next to title */}
        {!photo && (
          <div className="mb-3 flex items-start gap-3">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-primary/40 bg-primary/10 text-[11px] font-bold text-primary">
              {rank}
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="font-display text-[16px] font-medium leading-tight text-foreground">
                {h.name}
              </h3>
              {h.era && (
                <p className="mt-1 text-[10.5px] uppercase tracking-[0.18em] text-primary/80">
                  {h.era}
                </p>
              )}
            </div>
          </div>
        )}
        {photo && (
          <div className="mb-2">
            <h3 className="font-display text-[16px] font-medium leading-tight text-foreground">
              {h.name}
            </h3>
            {h.era && (
              <p className="mt-1 text-[10.5px] uppercase tracking-[0.18em] text-primary/80">
                {h.era}
              </p>
            )}
          </div>
        )}
        {/* Collapsed view always shows the short `brief` — that's the
            one-line description Beka wants visible on first paint. The
            longer `story` + `location_hint` move behind the chevron
            toggle so the card height matches destinations.$slug. */}
        {h.brief && <p className="mt-2 text-[13px] leading-[1.55] text-foreground/85">{h.brief}</p>}

        {/* Expandable body — CSS-grid height animation (same trick as
            AttractionCardShell), no JS measurement needed. Story +
            location_hint slide in when the chevron opens the card. */}
        <div
          className={`grid transition-all duration-300 ease-out ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            {h.story && (
              <p className="mt-2 text-[12.5px] leading-[1.65] text-muted-foreground">{h.story}</p>
            )}
            {h.location_hint && (
              <p className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/30 px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                <MapPin className="h-2.5 w-2.5" /> {h.location_hint}
              </p>
            )}
          </div>
        </div>

        {/* Per-card action row — Play / Pause / Stop on the left,
            collapse/expand chevron on the right. Beka's spec:
            chevron lives on the same line as the player buttons so
            the card has a single control surface. The flex justify-
            between pushes the chevron to the right edge. */}
        {(ttsText || h.story || h.location_hint) && (
          <div className="mt-3 flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              {audioUrl && (
                <audio
                  ref={audioRef}
                  src={audioUrl}
                  preload="auto"
                  autoPlay
                  onPlay={() => {
                    setPlaying(true);
                    setPaused(false);
                  }}
                  onPause={() => {
                    const a = audioRef.current;
                    if (a && a.currentTime >= a.duration - 0.05) return;
                    setPaused(true);
                  }}
                  onEnded={() => {
                    setPlaying(false);
                    setPaused(false);
                  }}
                  // Beka 2026-06-11 audit: a decode failure (truncated
                  // mp3, wrong Content-Type) used to leave the mini
                  // player stuck in "playing" with no toast. Mirror
                  // the InlineAudioPanel handler so the user gets a
                  // clear error + the card resets.
                  onError={() => {
                    setPlaying(false);
                    setPaused(false);
                    toast.error(t("toast.couldNotLoadGuide"), {
                      description: t("toast.tryAgainPlease"),
                    });
                  }}
                  style={{ display: "none" }}
                />
              )}
              {ttsText && (
                <>
                  <button
                    type="button"
                    onClick={handlePlay}
                    disabled={generating || (playing && !paused) || !voice}
                    aria-label={t("player.resume")}
                    className="grid h-7 w-7 place-items-center rounded-full bg-gradient-gold text-primary-foreground shadow-soft transition-smooth hover:scale-[1.04] disabled:opacity-50"
                  >
                    {generating ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3 translate-x-[0.5px] fill-current" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handlePause}
                    disabled={!playing || paused}
                    aria-label={t("player.pause")}
                    className="grid h-7 w-7 place-items-center rounded-full border border-primary/40 bg-card text-foreground transition-smooth hover:border-primary/70 disabled:opacity-50"
                  >
                    <Pause className="h-3 w-3 fill-current" />
                  </button>
                  <button
                    type="button"
                    onClick={handleStop}
                    disabled={!audioUrl}
                    aria-label={t("player.stop")}
                    className="grid h-7 w-7 place-items-center rounded-full border border-border bg-card text-foreground transition-smooth hover:bg-secondary disabled:opacity-50"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                  </button>
                </>
              )}
            </div>

            {/* Collapse / expand chevron — same dark-pill shape as
                AttractionCardShell on /results and /saved, rotates
                180° when the body is open. Only render when there's
                actually something to expand (story or location_hint). */}
            {(h.story || h.location_hint) && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                aria-label={expanded ? t("card.collapse") : t("card.expand")}
                className={`grid h-7 w-7 shrink-0 place-items-center rounded-full bg-foreground text-background transition-smooth ${
                  expanded ? "rotate-180" : ""
                }`}
              >
                <ChevronDown className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * Hero photo carousel — renders the stacked, cross-fading image
 * tower at the top of an attraction / museum page. Mirrors the
 * carousel on /destinations/$slug but trimmed down: this surface
 * only has photos (no "brand asset" curated slides) and no city /
 * country label chrome inside the carousel — the back button + h1
 * + meta row live as siblings on top in the parent <section>.
 *
 * Behavior matches Beka's city-page spec:
 *   - Auto-rotates every 6 s.
 *   - Any user interaction (arrow tap, dot tap) freezes auto-
 *     rotate for the rest of the visit — surprise movement after
 *     someone has engaged feels wrong.
 *   - Side arrows + bottom dots only when slides.length > 1.
 *     With a single slide the chrome disappears entirely so the
 *     hero looks identical to the pre-carousel single-image
 *     layout (no visual regression for places where Wikipedia
 *     doesn't have a gallery).
 *
 * Empty-state: when the slides array is empty we render the same
 * `bg-gradient-card` placeholder the previous static hero used
 * when no photo had resolved yet — keeps the layout from
 * collapsing while the lookups are in flight.
 */
function HeroPhotoCarousel({ slides, alt }: { slides: string[]; alt: string }) {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const total = slides.length;

  // Reset index whenever the slide list grows mid-session — without
  // this, an empty initial render with idx=0 could land out of
  // bounds when the gallery resolves to a larger list. Clamping
  // also covers the edge case where the gallery shrinks (network
  // retry returning fewer items) — we snap back to slide 0.
  useEffect(() => {
    if (idx >= total && total > 0) setIdx(0);
  }, [idx, total]);

  useEffect(() => {
    if (paused || total <= 1) return;
    const id = setInterval(() => {
      setIdx((current) => (current + 1) % total);
    }, 6000);
    return () => clearInterval(id);
  }, [paused, total]);

  const go = (next: number) => {
    if (total <= 1) return;
    setPaused(true);
    setIdx(((next % total) + total) % total);
  };

  // No photos yet (cold load) — same gradient placeholder the
  // previous static hero used when heroPhoto was null.
  if (total === 0) {
    return <div className="absolute inset-0 bg-gradient-card" />;
  }

  const prevIdx = (idx - 1 + total) % total;
  const nextIdx = (idx + 1) % total;

  return (
    <>
      {/* Stacked image tower. Opacity drives visibility so each
          slide stays mounted across cycles — the <img> nodes hold
          their decoded bitmap, so flipping back to slide 1 after
          rotating is instant. */}
      {slides.map((url, i) => (
        <img
          key={url}
          src={url}
          alt={alt}
          // CORS-aware loading. The hero img is what the offline
          // photo-inliner re-reads via canvas when the user saves
          // a tour, and `crossOrigin="anonymous"` ensures the
          // browser's HTTP cache stores the CORS headers so the
          // canvas isn't tainted on re-use. Wikimedia + Google
          // Places both serve `Access-Control-Allow-Origin: *` on
          // their image URLs, so the request still succeeds.
          crossOrigin="anonymous"
          // Eager-load current slide + immediate neighbours so the
          // next-arrow tap feels instant.
          loading={i === idx || i === prevIdx || i === nextIdx ? "eager" : "lazy"}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ${
            i === idx ? "opacity-100" : "opacity-0"
          }`}
        />
      ))}

      {total > 1 && (
        <>
          {/* Side arrows. Glass-morphic background so the chevron
              reads on any slide regardless of exposure. Generous
              44 × 44 tap target for mobile. */}
          <button
            type="button"
            onClick={() => go(prevIdx)}
            aria-label="Previous photo"
            className="absolute left-3 top-1/2 z-20 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-foreground/15 bg-background/40 text-foreground backdrop-blur-md transition-smooth active:scale-95 hover:bg-background/60"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={() => go(nextIdx)}
            aria-label="Next photo"
            className="absolute right-3 top-1/2 z-20 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full border border-foreground/15 bg-background/40 text-foreground backdrop-blur-md transition-smooth active:scale-95 hover:bg-background/60"
          >
            <ChevronRight className="h-5 w-5" />
          </button>

          {/* Dot indicator — centered, sits above the bottom-pinned
              title block (which lives at ~pb-7 below). Beka's city-
              page spec moved dots to dead-center horizontally
              because bottom-left collided with the city title;
              same fix applies here for the attraction h1. */}
          <div className="pointer-events-none absolute bottom-32 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5">
            {slides.map((_, i) => (
              <button
                key={i}
                type="button"
                onClick={() => go(i)}
                aria-label={`Go to photo ${i + 1}`}
                className={`pointer-events-auto h-1.5 rounded-full transition-all ${
                  i === idx ? "w-6 bg-primary" : "w-1.5 bg-foreground/30 hover:bg-foreground/50"
                }`}
              />
            ))}
          </div>
        </>
      )}
    </>
  );
}

/**
 * One-tap "report incorrect info" link under the narrated guide. Fires a
 * single best-effort /api/report POST and flips to a muted "thanks"
 * state. Low-key by design — a transparency affordance, not a CTA. On
 * failure it stays clickable so the user can retry.
 */
function ReportInaccuracyButton(props: {
  slug: string;
  name: string;
  nameEn: string | null;
  city: string | null;
  language: string;
  interest: string;
  script: string;
  userId: string | null;
}) {
  const t = useT();
  const [state, setState] = useState<"idle" | "sending" | "done">("idle");
  const onReport = async () => {
    if (state !== "idle") return;
    setState("sending");
    haptic("light");
    const ok = await reportGuide({
      slug: props.slug,
      name: props.name,
      nameEn: props.nameEn,
      city: props.city,
      language: props.language,
      interest: props.interest,
      script: props.script,
      userId: props.userId,
    });
    if (ok) {
      setState("done");
      toast.success(t("report.done"));
    } else {
      setState("idle");
      toast.error(t("report.failed"));
    }
  };
  return (
    <div className="mt-4 mb-2 flex justify-center">
      <button
        type="button"
        onClick={onReport}
        disabled={state !== "idle"}
        className="inline-flex items-center gap-1.5 px-4 py-2 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground/60 transition-colors hover:text-foreground disabled:opacity-50"
      >
        <Flag className="h-2.5 w-2.5" />
        {state === "done" ? t("report.done") : t("report.cta")}
      </button>
    </div>
  );
}
