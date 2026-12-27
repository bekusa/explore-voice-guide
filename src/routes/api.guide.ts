import { createFileRoute } from "@tanstack/react-router";
import { CORS_HEADERS, corsPreflight } from "@/lib/cors.server";
import { getCachedGuide, putCachedGuide } from "@/lib/sharedCache.server";
import { translateGuidePayload } from "@/lib/translatePayload.server";
import { callClaude, parseClaudeJson } from "@/lib/anthropic.server";
import { buildGuideSystem, buildGuideUser } from "@/lib/prompts";
import { normalizeToCanonicalEnglish } from "@/lib/normalizeAttractionName.server";
import { findSamePlaceGuide } from "@/lib/guideAlias.server";
import { requestUserId } from "@/lib/requestUser.server";
import { describeThrown, logError } from "@/lib/errorLog.server";
import { normalizeGuidePayload } from "@/lib/guidePostprocess";

/**
 * /api/guide — Cloudflare Worker route that calls Anthropic Claude
 * directly (no more n8n hop) to generate the rich, narrated audio
 * guide for one attraction.
 *
 * Smart cache strategy (mirror of /api/attractions):
 *   1. Try direct cache hit on (name, lang, interest).
 *   2. Miss + lang != en → look up the English baseline, translate
 *      to userLang via the Lovable AI Gateway, cache, return.
 *   3. Miss everywhere → call Claude with the English prompt, cache
 *      the English version, translate if needed.
 *
 * One Claude generation per (name, interest) regardless of locale.
 *
 * `X-Cache: HIT|TRANSLATED|MISS|MISS-TRANSLATED|MISS-NO-TRANS` for
 * monitoring.
 */
export const Route = createFileRoute("/api/guide")({
  server: {
    handlers: {
      OPTIONS: async () => corsPreflight(),
      POST: async ({ request }) => {
        // See the catch block: this timestamp is what distinguishes a
        // fast upstream rejection from a slow Worker-budget timeout.
        const startedAt = Date.now();
        const rawBody = await request.text();
        const rawKey = extractGuideKey(rawBody);
        const userLang = rawKey?.language ?? "en";
        const wantsTranslation = rawKey !== null && !isEnglish(userLang);

        // Canonical-English-name normalisation. The cache key for
        // "პაკ ხლონგ ტალატი" + ka MUST collide with the cache key for
        // "Khlong Lat Mayom Floating Market" + en; otherwise every
        // language pays the Sonnet generation cost independently and
        // we end up with parallel cache rows for the same attraction
        // (Beka spotted this in cached_guides). normalizeToCanonical-
        // English short-circuits for English inputs and uses an
        // in-memory cache, so the typical added cost is one cheap
        // Haiku call per cold-cache non-English request.
        const key = rawKey
          ? {
              ...rawKey,
              name: await normalizeToCanonicalEnglish(rawKey.name, userLang),
            }
          : null;

        // 1. Direct cache hit. Skip dud rows — empty {script: ""}
        // shouldn't short-circuit future requests.
        if (key) {
          const cached = await getCachedGuide(key);
          if (cached !== null && hasGuideScript(cached)) {
            return jsonResponse(cached, 200, "HIT");
          }
        }

        // 2. Miss; if non-English, try the English baseline + translate
        if (key && wantsTranslation) {
          const enKey = { ...key, language: "en" };
          const cachedEn = await getCachedGuide(enKey);
          if (cachedEn !== null && hasGuideScript(cachedEn)) {
            const { payload: translated, translated: ok } = await translateGuidePayload(
              cachedEn,
              userLang,
            );
            if (ok) await putCachedGuide(key, translated);
            return jsonResponse(translated, 200, ok ? "TRANSLATED" : "TRANSLATE-FAILED");
          }
        }

        // 2b. Same place, other name? Beka 2026-11-08 — "Medieval City
        // of Perouges" was generated from scratch although "perouges"
        // was cached. Ask the existing guides before paying for a new
        // one; see lib/guideAlias.server.ts. A reuse is stored under the
        // requested name as well, so the next request for it is a plain
        // HIT in step 1 and this never runs twice for one name.
        if (key) {
          const same = await findSamePlaceGuide(key, rawKey?.name ?? key.name);
          if (same) {
            await putCachedGuide({ ...key, language: "en" }, same.payload);
            if (!wantsTranslation) {
              return jsonResponse(same.payload, 200, "ALIAS");
            }
            // The other name may already have this language — reuse it
            // rather than translating the English again.
            const theirs = await getCachedGuide({
              ...key,
              name: same.name,
              city: same.city,
            });
            if (theirs !== null && hasGuideScript(theirs)) {
              await putCachedGuide(key, theirs);
              return jsonResponse(theirs, 200, "ALIAS");
            }
            const { payload: translated, translated: ok } = await translateGuidePayload(
              same.payload,
              userLang,
            );
            if (ok) await putCachedGuide(key, translated);
            return jsonResponse(translated, 200, ok ? "ALIAS-TRANSLATED" : "ALIAS-NO-TRANS");
          }
        }

        // 3. Cache miss — call Claude directly. Always English baseline
        // so the cached row is reusable across every locale we serve.
        if (!key) {
          return jsonResponse({ script: "" }, 200, "MISS", "no-name");
        }

        // A NEW guide is written only for a signed-in user. Beka
        // 2026-12-27: about nine in ten new guides were triggered by
        // crawlers opening attraction pages, and they used up the
        // month's Anthropic budget. Everything above — every guide that
        // already exists, in every language — stays open to guests; the
        // page turns this 401 into a sign-in prompt.
        if (!(await requestUserId(request))) {
          return jsonResponse({ script: "", reason: "signin" }, 401, "MISS", "signin");
        }
        try {
          const system = buildGuideSystem();
          const user = buildGuideUser({
            name: key.name,
            city: key.city,
            language: "en",
            interest: key.interest,
          });
          // Sonnet stays here even though it's slower — Beka's call:
          // "Attraction Guide დააბრუნე ისევ Sonnet-ზე, რადგან მანდ
          // ხარისხი მნიშვნელოვანია". The narrated guide is the
          // headline content the user actually listens to, and the
          // prose quality difference between Sonnet and Haiku is
          // audible on a 1500-3000 word script. The attractions list
          // stays on Haiku where the structured-list output reads the
          // same either way and the latency win is worth keeping.
          const text = await callClaude({
            system,
            user,
            maxTokens: 8192,
            label: "guide",
            signedIn: true,
          });
          // Post-process BEFORE caching so every downstream consumer
          // (cache rows, translations, the response) gets the cleaned
          // payload — see normalizeGuidePayload for what it fixes.
          const parsed = normalizeGuidePayload(parseClaudeJson(text));

          // Cache the English baseline only when there's actual
          // narration content — empty {script: ""} would pin a dud
          // row and short-circuit every future request forever.
          if (parsed !== undefined && hasGuideScript(parsed)) {
            const enKey = { ...key, language: "en" };
            await putCachedGuide(enKey, parsed);
          }

          // Empty / scriptless Claude output → friendly empty guide (NOT cached).
          if (parsed === undefined || !hasGuideScript(parsed)) {
            return jsonResponse({ script: "" }, 200, "MISS", "upstream-empty");
          }

          if (wantsTranslation) {
            const { payload: translated, translated: ok } = await translateGuidePayload(
              parsed,
              userLang,
            );
            if (ok) await putCachedGuide(key, translated);
            return jsonResponse(translated, 200, ok ? "MISS-TRANSLATED" : "MISS-NO-TRANS");
          }

          return jsonResponse(parsed, 200, "MISS");
        } catch (err) {
          /* This is the "Couldn't load this place · Please try again"
           * the user sees. Beka 2026-10-04 asked for it to be logged —
           * until now this branch only did a console.warn, so a failed
           * guide left no trace anywhere.
           *
           * As with /api/attractions: a throw here does not prove
           * Anthropic failed. Cross-check `api_logs` for the same
           * minute — if the model call succeeded there, the fault is
           * downstream (JSON parse, translation, normalisation, or the
           * Worker's ~100 s budget), and `durationMs` tells you which. */
          const { message, kind } = describeThrown(err);
          await logError({
            service: "guide",
            route: "/api/guide",
            kind,
            message,
            durationMs: Date.now() - startedAt,
            context: {
              name: key?.name ?? null,
              city: key?.city ?? null,
              language: key?.language ?? null,
              interest: key?.interest ?? null,
              hint: "User saw \"Couldn't load this place\". Compare with api_logs at the same timestamp to tell a model failure from a downstream one.",
            },
          });
          return new Response(
            JSON.stringify({
              script: "",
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
 * Pull a stable {name, language, interest} key out of the request
 * body. Returns null if name or language is missing.
 */
function extractGuideKey(rawBody: string): {
  name: string;
  city?: string;
  language: string;
  interest: string;
} | null {
  try {
    const obj = JSON.parse(rawBody) as Record<string, unknown>;
    const name =
      (typeof obj.name === "string" && obj.name) ||
      (typeof obj.attraction === "string" && obj.attraction) ||
      (typeof obj.place_name === "string" && obj.place_name) ||
      "";
    const city =
      (typeof obj.city === "string" && obj.city.trim()) ||
      (typeof obj.host_city === "string" && obj.host_city.trim()) ||
      "";
    const language =
      (typeof obj.language === "string" && obj.language) ||
      (typeof obj.lang === "string" && obj.lang) ||
      "";
    const interest = (typeof obj.interest === "string" && obj.interest) || "editors";
    if (!name.trim() || !language.trim()) return null;
    return {
      name: name.trim(),
      city: city || undefined,
      language: language.trim(),
      interest: interest.trim(),
    };
  } catch {
    return null;
  }
}

function isEnglish(lang: string): boolean {
  return !lang || lang.toLowerCase().startsWith("en");
}

/**
 * True when the parsed Claude response contains real guide narration.
 * Used to gate cache writes so we never persist a dud `{script: ""}`
 * row that would short-circuit every future request and serve an
 * empty guide forever.
 */
function hasGuideScript(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const script = (payload as { script?: unknown }).script;
  return typeof script === "string" && script.trim().length > 0;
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
