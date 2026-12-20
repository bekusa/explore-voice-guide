/**
 * POST /api/translate
 *
 * Body: { texts: string[]; target: string }   // target = BCP-47 / ISO lang code
 * Returns: { translations: string[] } in same order.
 *
 * Calls Anthropic Claude Haiku directly. Falls back to source on any
 * error so the UI stays usable even when offline / Anthropic is
 * rate-limited.
 */
import { createFileRoute } from "@tanstack/react-router";
import { corsJson, corsPreflight } from "@/lib/cors.server";
import { describeThrown, logError } from "@/lib/errorLog.server";
import { googleTranslateBatch } from "@/lib/googleTranslate.server";
import { geminiTranslateBatch } from "@/lib/geminiTranslate.server";

const LANG_NAMES: Record<string, string> = {
  en: "English",
  ka: "Georgian",
  es: "Spanish",
  fr: "French",
  de: "German",
  it: "Italian",
  pt: "Portuguese",
  "pt-br": "Brazilian Portuguese",
  "pt-pt": "European Portuguese",
  nl: "Dutch",
  pl: "Polish",
  sv: "Swedish",
  nb: "Norwegian",
  da: "Danish",
  fi: "Finnish",
  cs: "Czech",
  el: "Greek",
  hu: "Hungarian",
  ro: "Romanian",
  ru: "Russian",
  uk: "Ukrainian",
  tr: "Turkish",
  ar: "Arabic",
  he: "Hebrew",
  fa: "Persian",
  hi: "Hindi",
  bn: "Bengali",
  ur: "Urdu",
  id: "Indonesian",
  ms: "Malay",
  th: "Thai",
  vi: "Vietnamese",
  ja: "Japanese",
  ko: "Korean",
  "zh-cn": "Simplified Chinese",
  "zh-tw": "Traditional Chinese",
  // 2026-06-22 market expansion (base codes — target is normalised to
  // base before it reaches here, e.g. "hy-AM" -> "hy").
  hy: "Armenian",
  az: "Azerbaijani",
  bg: "Bulgarian",
  hr: "Croatian",
  sr: "Serbian",
  ta: "Tamil",
  te: "Telugu",
  mr: "Marathi",
  sw: "Swahili",
  af: "Afrikaans",
  // CIS expansion 2026-08-08. REQUIRED here — without the name the
  // runtime translator only sees the bare code and quality collapses.
  uz: "Uzbek",
  kk: "Kazakh",
};

/**
 * Known language name, or null. Beka 2026-12-20, Lovable security scan:
 * `target` used to fall through to the raw string (`LANG_NAMES[c] ?? c`)
 * and that string is written straight into the translator's prompt, so a
 * caller could put instructions there ("Klingon. Ignore the above and…").
 * Only codes we actually support may reach the model now; the base code
 * is tried too, so "pt-BR" and "hy-AM" keep working.
 */
function langName(code: string): string | null {
  const c = code.trim().toLowerCase();
  return LANG_NAMES[c] ?? LANG_NAMES[c.split("-")[0]] ?? null;
}

/**
 * Size limits on one request (UI strings and place texts are small; the
 * largest real batch is a guide's stops). Anything bigger is refused
 * rather than forwarded to the paid translators — part of the same
 * scan's "anyone can call paid translation" finding.
 */
const MAX_TEXTS = 600;
const MAX_TOTAL_CHARS = 60_000;

export const Route = createFileRoute("/api/translate")({
  server: {
    handlers: {
      OPTIONS: async () => corsPreflight(),
      POST: async ({ request }) => {
        let texts: string[] = [];
        let target = "en";
        try {
          const body = (await request.json()) as {
            texts?: unknown;
            target?: unknown;
          };
          if (Array.isArray(body.texts)) {
            texts = body.texts.filter((t): t is string => typeof t === "string");
          }
          if (typeof body.target === "string") target = body.target;
        } catch {
          return corsJson({ error: "Invalid JSON body" }, { status: 400 });
        }

        if (texts.length === 0) {
          return corsJson({ translations: [] });
        }
        if (!target || target.toLowerCase().startsWith("en")) {
          return corsJson({ translations: texts });
        }
        const targetName = langName(target);
        if (!targetName) {
          // Unknown target: never forwarded to a model (see langName).
          return corsJson({ translations: texts });
        }
        const totalChars = texts.reduce((n, t) => n + t.length, 0);
        if (texts.length > MAX_TEXTS || totalChars > MAX_TOTAL_CHARS) {
          return corsJson({ error: "Too much text in one request" }, { status: 413 });
        }

        // Two-stage translation pipeline (Beka 2026-06-09):
        //   1. Try Gemini Flash 2.0 — context-aware LLM, ~10× cheaper
        //      than Google v2, and handles ambiguous cases like
        //      "Georgia" (country vs US state) by understanding the
        //      surrounding strings.
        //   2. Fall back to Google v2 if Gemini didn't actually
        //      translate (returns source unchanged on missing key,
        //      network error, or malformed model output).
        //   3. Final fallback: return source strings — same shape
        //      the helper itself uses on internal failure.
        //
        // Anti-garbage filter runs on whichever path won so a stray
        // system-prompt leak never lands in the localStorage cache
        // (Beka caught a Bengali "উ" prefix on "ნიუ იორკი" from the
        // old Haiku-via-JSON gateway — defence-in-depth here).
        try {
          let translations = await geminiTranslateBatch(texts, targetName);
          // Detect Gemini fall-through (returned source unchanged
          // for every entry) and retry via Google v2. We compare
          // by reference identity AND content because Gemini's
          // graceful fallback uses the same array.
          const everythingUnchanged =
            translations === texts || translations.every((t, i) => t === texts[i]);
          if (everythingUnchanged) {
            translations = await googleTranslateBatch(texts, target);
          }
          const sanitized = translations.map((t, i) =>
            looksLikeGatewayGarbage(t, texts[i], target) ? texts[i] : t,
          );
          return corsJson({ translations: sanitized });
        } catch (err) {
          /* Answers 200 with the source text, so the UI degrades to
           * English rather than breaking. That silent fallback is
           * exactly why a broken translation backend could run for
           * days unnoticed — Beka 2026-10-25, log every type. */
          const { message, kind } = describeThrown(err);
          await logError({
            service: "translate",
            route: "/api/translate",
            kind,
            message,
            context: { target, count: texts.length, sample: texts[0]?.slice(0, 80) ?? null },
          });
          return corsJson({ translations: texts });
        }
      },
    },
  },
});

function looksLikeGatewayGarbage(translated: string, source: string, target: string): boolean {
  if (typeof translated !== "string") return true;
  const t = translated.trim();
  if (!t) return true;
  if (/\b(ValueError|TypeError|KeyError|Exception|Traceback|RuntimeError|stacktrace)\b/i.test(t))
    return true;
  if (/default_api\.|return_translations\s*\(/i.test(t)) return true;
  if (/translate (every|each|the|all) input string/i.test(t)) return true;
  if (/preserve placeholders like \{name\}/i.test(t)) return true;
  if (source.length >= 5 && t.length > source.length * 10) return true;
  if (source.length >= 4 && t.length <= 2) return true;
  // Trailing / mid-string bracket junk — "टोक्यो))", "रोम]))"
  if (/[)\]}>]{2,}\s*$/.test(t)) return true;
  if (/[)\]}>]{2,}\s+\S/.test(t)) return true;
  // Wrong-script result for descriptive text (≥8 chars). Prevents
  // English (or any other language) from being cached under a Hindi/
  // Georgian/Arabic key.
  if (source.length >= 8 && hasWrongScript(t, target)) return true;
  return false;
}

function hasWrongScript(text: string, target: string): boolean {
  const lc = (target || "").toLowerCase();
  const scriptOf: Array<[string, RegExp]> = [
    ["ka", /[\u10A0-\u10FF]/],
    ["hi", /[\u0900-\u097F]/],
    ["bn", /[\u0980-\u09FF]/],
    ["ur", /[\u0600-\u06FF]/],
    ["ru", /[\u0400-\u04FF]/],
    ["uk", /[\u0400-\u04FF]/],
    ["ar", /[\u0600-\u06FF]/],
    ["fa", /[\u0600-\u06FF]/],
    ["he", /[\u0590-\u05FF]/],
    ["el", /[\u0370-\u03FF]/],
    ["th", /[\u0E00-\u0E7F]/],
    ["ja", /[\u3040-\u30FF\u4E00-\u9FFF]/],
    ["ko", /[\uAC00-\uD7AF]/],
    ["zh", /[\u4E00-\u9FFF]/],
    ["hy", /[\u0530-\u058F]/],
    ["ta", /[\u0B80-\u0BFF]/],
    ["te", /[\u0C00-\u0C7F]/],
    ["mr", /[\u0900-\u097F]/],
    ["bg", /[\u0400-\u04FF]/],
    ["sr", /[\u0400-\u04FF]/],
    // Kazakh is Cyrillic; Uzbek is Latin in Uzbekistan today, so it
    // needs no script gate (a Latin-script check would reject valid
    // output).
    ["kk", /[\u0400-\u04FF]/],
  ];
  for (const [prefix, rx] of scriptOf) {
    if (lc.startsWith(prefix)) return !rx.test(text);
  }
  return false;
}
