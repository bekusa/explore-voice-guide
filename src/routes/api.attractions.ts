import { createFileRoute } from "@tanstack/react-router";
import { CORS_HEADERS, corsPreflight } from "@/lib/cors.server";
import { getCachedAttractions, putCachedAttractions } from "@/lib/sharedCache.server";
import { translateAttractionsPayload } from "@/lib/translatePayload.server";
import { callClaude, DailyLimitError, parseClaudeJson } from "@/lib/anthropic.server";
import { buildAttractionsSystem, buildAttractionsUser } from "@/lib/prompts";
import { normalizeToCanonicalEnglish } from "@/lib/normalizeAttractionName.server";
import { resolveCoords } from "@/lib/resolveCoords.server";
import { requestUserId } from "@/lib/requestUser.server";
import { guestCheckNeeded } from "@/lib/turnstile.server";
import { describeThrown, logError } from "@/lib/errorLog.server";

/**
 * /api/attractions — Cloudflare Worker route that calls Anthropic
 * Claude directly (no more n8n hop).
 *
 * Smart cache strategy (saves ~80% Claude cost across languages):
 *   1. Try direct cache hit on (query, userLang).
 *   2. Miss + userLang != en → try (query, "en"); if found,
 *      translate it to userLang via Lovable AI Gateway (Gemini Flash,
 *      ~10× cheaper than Claude) and cache the translated row too.
 *   3. Miss everywhere → forward to n8n forcing language="en" so we
 *      always cache an English baseline, then translate to userLang
 *      if needed.
 *
 * Result: each city now costs ONE Claude call regardless of how
 * many languages we serve it in. The translation step is opportunistic
 * — if it fails or returns the source array, the user sees English
 * which is still a working result.
 *
 * Extension mode (background prefetch for /results pagination): when
 * the request body carries `exclude: string[]` + `count: number`, we
 * SKIP the cache lookup and ask n8n for `count` more attractions that
 * are NOT in the exclude list. The new items get merged into both the
 * English baseline and the user-language cache rows so the next
 * visitor reads the full ≤30-item set in one cache hit. The response
 * only carries the freshly-fetched items — the client already has the
 * first page in state, so we don't waste bytes echoing them back.
 *
 * Single response header for monitoring:
 *   `X-Cache: HIT | TRANSLATED | MISS | EXTEND | EXTEND-TRANSLATED |
 *             EXTEND-EMPTY | EXTEND-NO-TRANS`.
 */
export const Route = createFileRoute("/api/attractions")({
  // OPTIONS preflight — Capacitor's WebView origin (capacitor://localhost
  // on iOS, https://localhost on Android) triggers a CORS preflight on
  // every POST. Without an OPTIONS handler the actual request never
  // fires. See src/lib/cors.server.ts for the shared headers.
  server: {
    handlers: {
      OPTIONS: async () => corsPreflight(),
      POST: async ({ request }) => {
        // Stamped at entry so the error log can report how long we got
        // before failing — the one number that separates "Anthropic
        // said no" (fast) from "the Worker ran out of budget" (slow).
        const startedAt = Date.now();
        const rawBody = await request.text();
        const rawKey = extractAttractionsKey(rawBody);
        const userLang = rawKey?.language ?? "en";
        const wantsTranslation = rawKey !== null && !isEnglish(userLang);

        // Canonical-English-name normalisation — see api.guide.ts for
        // the full rationale. tl;dr: "ბანკოკი" + ka should hit the
        // same cache row as "Bangkok" + en, so we translate the query
        // to canonical English BEFORE the cache lookup. Stops parallel
        // duplicate rows like "ბანკოკი|ka", "ბანკოკი|en", "Bangkok|ka",
        // "Bangkok|en" all referring to one city.
        const key = rawKey
          ? {
              ...rawKey,
              query: await normalizeToCanonicalEnglish(rawKey.query, userLang),
            }
          : null;

        // Extension request — frontend background-prefetching pages 2-3.
        // Always hits n8n (bypasses cache by design); merges results
        // into the cached rows so subsequent visitors see all 30 in one
        // shot. Falls through to the normal flow if exclude is missing.
        const extras = extractExtensionExtras(rawBody);
        if (key && extras.exclude.length > 0 && extras.count > 0) {
          return handleExtensionRequest(request, rawBody, key, userLang, wantsTranslation, extras);
        }

        // 1. Direct cache hit (e.g. user wants ka, ka cached)
        // Skip dud rows — if a previous bad upstream response left
        // an empty {attractions:[]} stuck in the cache, treat it as
        // a miss so the next request actually hits n8n again.
        if (key) {
          const cached = await getCachedAttractions(key);
          if (cached !== null && hasAttractions(cached)) {
            return jsonResponse(withCanonical(cached, key.query), 200, "HIT");
          }
        }

        // 2. Miss; if non-English, try the English baseline + translate
        if (key && wantsTranslation) {
          const enKey = { ...key, language: "en" };
          const cachedEn = await getCachedAttractions(enKey);
          if (cachedEn !== null && hasAttractions(cachedEn)) {
            const { payload: translated, translated: ok } = await translateAttractionsPayload(
              cachedEn,
              userLang,
            );
            if (ok) await putCachedAttractions(key, translated);
            return jsonResponse(withCanonical(translated, key.query), 200, ok ? "TRANSLATED" : "TRANSLATE-FAILED");
          }
        }

        // 3. Cache miss — call Claude directly. Always request the
        // English baseline so the cached row is reusable across every
        // locale we ever serve (translateAttractionsPayload handles
        // the rest via Lovable AI Gateway → Gemini Flash).
        if (!key) {
          return jsonResponse({ attractions: [] }, 200, "MISS", "no-query");
        }
        const signedIn = (await requestUserId(request)) !== null;
        const refused = signedIn ? null : await guestCheck(rawBody);
        if (refused) return refused;
        try {
          const system = buildAttractionsSystem();
          const user = buildAttractionsUser({
            query: key.query,
            language: "en",
            count: 10,
            interests: key.filters.interests,
          });
          // Sonnet — settled 2026-07-25 after testing the full ladder:
          //   Haiku (fast, ~10-15 s): wrong-city errors (Metekhi
          //     Church on a "batumi" query) — quality unacceptable,
          //     do NOT come back to Haiku on this route.
          //   Opus 4.8 (Beka's pick 2026-07-05): valid model id, but
          //     a reasoning-class model generating a 10-item list
          //     blows past the Cloudflare Worker's ~100 s budget —
          //     LIVE fresh generations failed ("washington",
          //     2026-07-25 09:05: classified fine, no cache row
          //     written, user saw "AI is temporarily busy").
          //   Sonnet: the original pre-Haiku model — the era whose
          //     quality Beka remembers as good — ~40-50 s cold,
          //     fits the worker budget. Cache still means each query
          //     pays this once, globally.
          //   Sonnet 5 (tried 2026-07-25): NOT enabled on this account
          //     — Console logs show zero sonnet-5 requests, so the
          //     callClaude fallback wasted a failed sonnet-5 attempt +
          //     retries before every real sonnet-4-5 call, blowing the
          //     worker's ~100 s budget → 502 "AI temporarily busy"
          //     (Beka hit it repeatedly). Reverted 2026-07-30 to
          //     sonnet-4-5 DIRECT: single call, ~45 s, fits the budget.
          // 2026-11-25: no `model:` here any more — the list follows
          // DEFAULT_MODEL in anthropic.server.ts (Sonnet 4.6 since
          // Anthropic retires Sonnet 4.5 on 2026-11-30), so the next
          // model change is one line in one file.
          const text = await callClaude({
            system,
            user,
            maxTokens: 3072,
            label: "attractions",
            signedIn,
          });
          const rawParsed = parseClaudeJson(text);
          // Coordinates NEVER come from Claude any more (it hallucinated
          // them confidently). Resolve from the validated coords table +
          // a capped Nominatim fallback BEFORE caching, so the cached
          // English baseline — and every translation derived from it —
          // carries trusted pins or none at all.
          const rawArr = extractAttractionsArray(rawParsed);
          const parsed =
            rawArr.length > 0
              ? { attractions: await resolveCoords(rawArr, key.query) }
              : rawParsed;

          // Persist the English baseline only when at least one
          // attraction is present — caching an empty list would pin
          // a dud row that short-circuits future requests forever.
          if (parsed !== undefined && hasAttractions(parsed)) {
            const enKey = { ...key, language: "en" };
            await putCachedAttractions(enKey, parsed);
          }

          // Empty / unparseable Claude output → friendly empty list (NOT cached).
          if (parsed === undefined || !hasAttractions(parsed)) {
            return jsonResponse(withCanonical({ attractions: [] }, key.query), 200, "MISS", "upstream-empty");
          }

          // Translate now if the user wanted a non-English response.
          if (wantsTranslation) {
            const { payload: translated, translated: ok } = await translateAttractionsPayload(
              parsed,
              userLang,
            );
            if (ok) await putCachedAttractions(key, translated);
            return jsonResponse(withCanonical(translated, key.query), 200, ok ? "MISS-TRANSLATED" : "MISS-NO-TRANS");
          }

          return jsonResponse(withCanonical(parsed, key.query), 200, "MISS");
        } catch (err) {
          if (isGuestLimit(err)) return guestLimitResponse();
          /* This is the "AI is temporarily busy" the user sees.
           * Beka 2026-10-04 asked for it to be logged — it was the
           * single most-reported error with the least evidence behind
           * it, because this branch only did a console.warn.
           *
           * Worth knowing when reading these rows: a failure here is
           * NOT necessarily Anthropic. `api_logs` showed 77 calls and
           * zero failures over the three days Beka hit this, so the
           * throw is at least as likely to come from AFTER the model
           * returned — JSON parsing, the translation step, or the
           * Worker running out of its ~100 s budget while assembling
           * the response. `stage` and `durationMs` below are what
           * separate those cases. */
          const { message, kind } = describeThrown(err);
          await logError({
            service: "attractions",
            route: "/api/attractions",
            kind,
            message,
            durationMs: Date.now() - startedAt,
            context: {
              query: key?.query ?? null,
              language: key?.language ?? null,
              hint: "User saw 'AI is temporarily busy'. Check api_logs for the same minute: if Anthropic succeeded there, the failure is downstream (parse/translate/worker-timeout), not the model.",
            },
          });
          return new Response(
            JSON.stringify({
              attractions: [],
              error: "Service temporarily unavailable",
            }),
            {
              status: 502,
              headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
            },
          );
        }
      },
    },
  },
});

/**
 * Build a stable cache key from the request body. Returns null if
 * we can't extract a non-empty query — uncacheable.
 */
function extractAttractionsKey(rawBody: string): {
  query: string;
  language: string;
  filters: { interests?: string[] };
} | null {
  try {
    const obj = JSON.parse(rawBody) as Record<string, unknown>;
    const query =
      (typeof obj.query === "string" && obj.query) ||
      (typeof obj.city === "string" && obj.city) ||
      (typeof obj.country === "string" && obj.country) ||
      "";
    const language =
      (typeof obj.language === "string" && obj.language) ||
      (typeof obj.lang === "string" && obj.lang) ||
      "";
    const interests = Array.isArray(obj.interests)
      ? obj.interests.filter((s): s is string => typeof s === "string")
      : [];
    if (!query.trim() || !language.trim()) return null;
    return {
      query: query.trim(),
      language: language.trim(),
      filters: { interests },
    };
  } catch {
    return null;
  }
}

function isEnglish(lang: string): boolean {
  return !lang || lang.toLowerCase().startsWith("en");
}

/**
 * True when the parsed Claude response looks like a real attractions
 * payload with at least one entry. Tolerates the wrapped shape
 * `{attractions:[...]}` and the bare-array shape `[...]`. Used to
 * gate cache writes so we never persist a dud empty result.
 */
function hasAttractions(payload: unknown): boolean {
  if (!payload) return false;
  if (Array.isArray(payload)) return payload.length > 0;
  if (typeof payload !== "object") return false;
  const arr = (payload as { attractions?: unknown }).attractions;
  return Array.isArray(arr) && arr.length > 0;
}

/**
 * Attach the canonical-English query to a JSON payload so the client can
 * rewrite the URL to one shareable address per place ("თბილისი" and "Tbilisi"
 * both collapse to ?q=Tbilisi). No-op for string/array payloads or when
 * no canonical form was resolved.
 */
function withCanonical(payload: unknown, canonical: string | undefined): unknown {
  if (canonical && payload && typeof payload === "object" && !Array.isArray(payload)) {
    return { ...(payload as Record<string, unknown>), canonicalQuery: canonical };
  }
  return payload;
}

function jsonResponse(
  payload: unknown,
  status: number,
  cacheTag: string,
  reason?: string,
): Response {
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    "Content-Type": "application/json",
    "X-Cache": cacheTag,
  };
  if (reason) headers["X-Cache-Reason"] = reason;
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return new Response(body, { status, headers });
}

/**
 * Guests share one daily allowance of NEW lists (ai_daily_limits). When
 * it is used up a signed-in user can still make one, so the answer is
 * "sign in", not "AI is busy". Beka 2026-12-27.
 */
function isGuestLimit(err: unknown): boolean {
  return err instanceof DailyLimitError && err.audience === "guest";
}

function guestLimitResponse(): Response {
  return jsonResponse({ attractions: [], reason: "signin" }, 401, "MISS", "signin");
}

/**
 * A guest about to trigger a paid list: 403 "verify" with the site key
 * until the request carries a valid Turnstile token (`human` in the
 * body). postJSON in lib/api.ts does the check and repeats the request.
 */
async function guestCheck(rawBody: string): Promise<Response | null> {
  let token: string | null = null;
  try {
    const human = (JSON.parse(rawBody) as { human?: unknown }).human;
    if (typeof human === "string") token = human;
  } catch {
    /* no token */
  }
  const siteKey = await guestCheckNeeded(token);
  return siteKey
    ? jsonResponse({ attractions: [], reason: "verify", siteKey }, 403, "MISS", "verify")
    : null;
}

/* ───────── Extension (background prefetch) helpers ───────── */

type ExtensionExtras = { exclude: string[]; count: number };

/**
 * Pull the `exclude` (already-shown attraction names) and `count`
 * (how many more to fetch) fields out of the request body. Both
 * default to empty/zero when absent — that's the signal for "this is
 * a normal first-page fetch, not an extension".
 */
function extractExtensionExtras(rawBody: string): ExtensionExtras {
  try {
    const obj = JSON.parse(rawBody) as Record<string, unknown>;
    const exclude = Array.isArray(obj.exclude)
      ? obj.exclude.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    const rawCount = obj.count;
    const count =
      typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0
        ? Math.min(30, Math.floor(rawCount))
        : 0;
    return { exclude, count };
  } catch {
    return { exclude: [], count: 0 };
  }
}

/**
 * Pull the attractions array out of a Claude response payload. Tolerates both
 * the wrapped `{attractions: [...]}` shape and the bare-array `[...]`
 * shape, returning [] when neither matches.
 */
function extractAttractionsArray(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  }
  if (!payload || typeof payload !== "object") return [];
  const arr = (payload as { attractions?: unknown }).attractions;
  if (!Array.isArray(arr)) return [];
  return arr.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
}

/**
 * Merge two attractions arrays, deduping by case-insensitive name.
 * Existing entries win on conflict (we trust the cached order over
 * a fresh re-fetch). Used to glue the prefetched 20 onto the cached
 * first-page 10 without dupes if Claude ignored the exclude hint.
 */
function mergeAttractions(
  existing: Record<string, unknown>[],
  incoming: Record<string, unknown>[],
): Record<string, unknown>[] {
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const row of [...existing, ...incoming]) {
    const name = typeof row.name === "string" ? row.name.trim().toLowerCase() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(row);
  }
  return out;
}

/**
 * Handle an extension request — call n8n for `count` more attractions
 * excluding the already-shown ones, merge the new English-baseline
 * results into the (q, en) cache row, and (if the user wants
 * non-English) translate them into the user-language cache row too.
 *
 * Always returns ONLY the new attractions to the client; the client
 * already holds the first page in state and merges locally.
 */
async function handleExtensionRequest(
  request: Request,
  rawBody: string,
  key: { query: string; language: string; filters: { interests?: string[]; duration?: string } },
  userLang: string,
  wantsTranslation: boolean,
  extras: ExtensionExtras,
): Promise<Response> {
  /* ── Cache first. Beka 2026-11-08 ─────────────────────────────────
   * "lokali.travel/destinations/rome-ზე ძალიან დიდი ხანი იფიქრა" —
   * on "Show more", past the first 10.
   *
   * This function used to go straight to Sonnet on every call. Rome's
   * English row already held 30 attractions (hit 22 times), yet his
   * tap at 15:33 today was a 36-second Sonnet generation. And it was
   * pure waste: the merge below caps the row at 30, so with the row
   * already full every newly generated item was sliced off and never
   * stored. Every "Show more" on every full city paid again, forever.
   *
   * Now the cached rows answer first:
   *   1. the user's-language row, minus everything already on screen;
   *   2. for a non-English user, unseen rows from the English baseline,
   *      translated (Gemini, ~2 s) and merged into their row;
   *   3. the English row already at the 30 cap with nothing unseen →
   *      empty answer, which tells the client there is no next page;
   *   4. only then Sonnet, exactly as before.
   * A row counts as shown when its display name OR its English name is
   * in `exclude` — /destinations sends English names, /results the
   * display ones. */
  {
    const shown = new Set(extras.exclude.map((s) => s.trim().toLowerCase()));
    const unseen = (rows: Record<string, unknown>[]) =>
      rows.filter((row) => {
        const n = typeof row.name === "string" ? row.name.trim().toLowerCase() : "";
        const ne = typeof row.name_en === "string" ? row.name_en.trim().toLowerCase() : "";
        return n.length > 0 && !shown.has(n) && !(ne && shown.has(ne));
      });

    const ownRows = extractAttractionsArray(await getCachedAttractions(key));
    const ownUnseen = unseen(ownRows);
    if (ownUnseen.length > 0) {
      return jsonResponse({ attractions: ownUnseen.slice(0, extras.count) }, 200, "EXTEND-HIT");
    }

    const enKeyForCache = { ...key, language: "en" };
    const enRows = wantsTranslation
      ? extractAttractionsArray(await getCachedAttractions(enKeyForCache))
      : ownRows;

    if (wantsTranslation) {
      const enUnseen = unseen(enRows).slice(0, extras.count);
      if (enUnseen.length > 0) {
        const { payload, translated: ok } = await translateAttractionsPayload(
          { attractions: enUnseen },
          userLang,
        );
        const fresh = extractAttractionsArray(payload);
        if (ok && fresh.length > 0) {
          await putCachedAttractions(key, {
            attractions: mergeAttractions(ownRows, fresh).slice(0, 30),
          });
          return jsonResponse({ attractions: fresh }, 200, "EXTEND-TRANSLATED-HIT");
        }
        // Translation failed: English beats a 36-second wait.
        return jsonResponse({ attractions: enUnseen }, 200, "EXTEND-HIT-EN");
      }
    }

    if (enRows.length >= 30) {
      return jsonResponse({ attractions: [] }, 200, "EXTEND-FULL", "cache-at-cap");
    }
  }

  const signedIn = (await requestUserId(request)) !== null;
  const refused = signedIn ? null : await guestCheck(rawBody);
  if (refused) return refused;

  let parsed: unknown;
  try {
    const system = buildAttractionsSystem();
    const user = buildAttractionsUser({
      query: key.query,
      language: "en",
      count: extras.count,
      exclude: extras.exclude,
      interests: key.filters.interests,
    });
    // Sonnet here too — same reasoning as the first-page call (see
    // the ladder comment there). maxTokens back to 4096 (the value
    // this call ran on in the original Sonnet era): 6144 was sized
    // for Haiku's ~150 tok/s throughput; at Sonnet speed a fully
    // used 6144 budget would flirt with the worker's ~100 s limit
    // the same way Opus did. 4096 still fits ~25 rows.
    const text = await callClaude({
      system,
      user,
      maxTokens: 4096,
      label: "attractions",
      signedIn,
    });
    parsed = parseClaudeJson(text);
  } catch (err) {
    if (isGuestLimit(err)) return guestLimitResponse();
    console.warn("[api.attractions] upstream error", err);
    return new Response(
      JSON.stringify({
        attractions: [],
        error: "Service temporarily unavailable",
        // Diagnostic detail (2026-07-25 model-availability incident):
        // callClaude error messages carry the upstream HTTP status +
        // the head of Anthropic's error body — no secrets. Lets us
        // read the real failure from the browser instead of needing
        // Cloudflare logs (which Lovable doesn't expose).
        detail: err instanceof Error ? err.message.slice(0, 300) : String(err),
      }),
      {
        status: 502,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      },
    );
  }

  // Filter out anything Claude returned that's already in the exclude
  // list — Claude sometimes ignores the "don't include these" rule.
  const excludeSet = new Set(extras.exclude.map((s) => s.trim().toLowerCase()));
  const newEnRaw = extractAttractionsArray(parsed);
  const newEnFiltered = newEnRaw.filter((row) => {
    const name = typeof row.name === "string" ? row.name.trim().toLowerCase() : "";
    return name.length > 0 && !excludeSet.has(name);
  });
  // Trusted coordinates only — see the main cache-miss path.
  const newEn = await resolveCoords(newEnFiltered, key.query);

  if (newEn.length === 0) {
    return jsonResponse({ attractions: [] }, 200, "EXTEND-EMPTY", "no-new-items");
  }

  // Merge into the (q, en) cache row. Read first so we extend the
  // existing 10 → 30 instead of stamping a fresh 20-item row over it.
  const enKey = { ...key, language: "en" };
  const cachedEnPayload = await getCachedAttractions(enKey);
  const cachedEnArr = extractAttractionsArray(cachedEnPayload);
  const mergedEn = mergeAttractions(cachedEnArr, newEn).slice(0, 30);
  await putCachedAttractions(enKey, { attractions: mergedEn });

  // English-speaking user → return new English items, done.
  if (!wantsTranslation) {
    return jsonResponse({ attractions: newEn }, 200, "EXTEND");
  }

  // Non-English user → translate the NEW items only (cheaper than
  // re-translating the whole 30) and merge into the (q, userLang)
  // cache row. Returns the translated new items to the client.
  const { payload: translatedPayload, translated: ok } = await translateAttractionsPayload(
    { attractions: newEn },
    userLang,
  );
  const newTranslated = extractAttractionsArray(translatedPayload);
  if (ok && newTranslated.length > 0) {
    const cachedUserLangPayload = await getCachedAttractions(key);
    const cachedUserLangArr = extractAttractionsArray(cachedUserLangPayload);
    const mergedUserLang = mergeAttractions(cachedUserLangArr, newTranslated).slice(0, 30);
    await putCachedAttractions(key, { attractions: mergedUserLang });
    return jsonResponse({ attractions: newTranslated }, 200, "EXTEND-TRANSLATED");
  }

  // Translation failed — return the English new items so the client
  // still gets pagination, just in English. NOT cached under userLang
  // (so we don't pin English rows under a Georgian key forever).
  return jsonResponse({ attractions: newEn }, 200, "EXTEND-NO-TRANS");
}
