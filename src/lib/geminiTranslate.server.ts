import { logError } from "@/lib/errorLog.server";

/**
 * Gemini Flash translation — replaces Google Cloud Translation v2
 * (Basic) as Lokali's runtime translator.
 *
 * Why we picked it (Beka's 2026-06-09 call):
 *   - Quality: 9/10 vs v2 Basic's 7/10 — Gemini is a real LLM, so
 *     it gets context. "Georgia" gets translated to "საქართველო"
 *     (the country) instead of "ჯორჯია" (the US state) when the
 *     surrounding strings are clearly about a museum / city.
 *   - Cost: ~$2 per 1M source chars vs $20 for v2. ~10× cheaper.
 *   - Speed: 1-3 seconds per batch — comparable to v2 in practice.
 *   - JSON output: model card supports `responseMimeType: "application/json"`
 *     so we get an array back without prose / pre-amble noise the
 *     old Anthropic-Haiku path used to leak.
 *
 * Fallback behaviour: if the Gemini call fails (missing key, model
 * outage, response parse error), we hand the source strings back to
 * the caller unchanged. The /api/translate route layers Google v2 as
 * a secondary fallback so a Gemini outage doesn't black-hole the
 * whole translation pipeline.
 *
 * Setup required:
 *   - Set `GEMINI_API_KEY` in Lovable Project Secrets (and the
 *     local .env if running cap:android from Windows).
 *   - The API key needs Generative Language API enabled in the
 *     Google Cloud project — same place you turned on Cloud
 *     Translation earlier.
 *
 * ── 2026-11-28: the model was switched off under us ─────────────────
 * Beka: "ქართულ ენაზე ჩავწერე ბაგრატის კათედრალი … ინგლისურად
 * გამოაქვს". Every translation had been failing since about
 * 2026-11-13: the last non-English row in cached_guides is from that
 * day, cached_attractions three days earlier, and the Gemini API page in
 * Google Cloud showed 100 % errors. `gemini-2.0-flash` was deprecated
 * with a June 2026 shutdown date and Google finally turned it off. The
 * Google v2 fallback did not catch it either (zero traffic on the Cloud
 * Translation API — its key is missing or points elsewhere), so every
 * non-English user got English guides and English voice for two weeks,
 * and NOTHING was recorded: this file only ever console.warn'ed.
 *
 * Fixed three ways:
 *   1. A current model, with a second one to fall back to if the first
 *      is ever retired the same way (404 / "not found").
 *   2. Every failure now lands in error_logs (service "gemini"), at most
 *      once a minute per kind of failure per Worker, so the dashboard
 *      shows it the same day instead of two weeks later.
 *   3. More output room — the new models count their (minimal) thinking
 *      against the same cap, and a long Georgian script was already
 *      close to the old 8192.
 */

/* gemini-3.5-flash-lite: Google's recommended low-cost model for new
 * work, no shutdown date announced, thinking defaults to "minimal" so a
 * translation costs barely more than its output. gemini-3.1-flash-lite
 * (shutdown no earlier than May 2027) is the safety net. Paid tier,
 * 3.1-flash-lite: $0.25 / 1M input, $1.50 / 1M output — roughly 2 US
 * cents for a full guide into Georgian. */
const GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"] as const;

function geminiUrl(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

/** Retired or unknown model — worth trying the next one; anything else is not. */
function isModelGone(status: number, body: string): boolean {
  if (isLocationBlock(status, body)) return false;
  return status === 404 || (status === 400 && /not found|not supported|unknown model/i.test(body));
}

/* "User location is not supported for the API use." (Beka 2026-12-01 —
 * 45 rows in two minutes, all Russian.) Gemini refuses callers in some
 * countries, and a Cloudflare Worker calls from the data centre nearest
 * the VISITOR, so a visitor in Russia makes our server look Russian. No
 * key or code change fixes that from here. Google Translate has no such
 * restriction, so the right move is to step aside quickly: no second
 * model, no error row per request (the Google fallback is what gets
 * logged if it fails too), and this Worker skips Gemini for 10 minutes —
 * a Worker instance serves one data centre, so the answer won't change. */
function isLocationBlock(status: number, body: string): boolean {
  return status === 400 && /location is not supported/i.test(body);
}
let geminiBlockedUntil = 0;

/* One row per failure kind per minute per isolate. During an outage
 * every guide request fails the same way; a row each would bury the
 * dashboard, a row a minute still makes the outage impossible to miss. */
const lastLogged = new Map<string, number>();

async function reportFailure(
  what: string,
  message: string,
  status: number | null,
  context: Record<string, unknown>,
): Promise<void> {
  console.warn(`[geminiTranslate] ${what}: ${message}`);
  const now = Date.now();
  const sig = `${what}|${status ?? ""}`;
  if (now - (lastLogged.get(sig) ?? 0) < 60_000) return;
  lastLogged.set(sig, now);
  await logError({
    service: "gemini",
    route: "translate",
    status,
    ...(status == null ? { kind: what === "network" ? "network" : "bad-response" } : {}),
    message: `${what}: ${message}`.slice(0, 600),
    context,
  });
}

/**
 * Translate an array of strings via Gemini Flash-Lite. Returns the
 * translated strings in the same order. On any failure returns the
 * source array unchanged so the caller can layer additional
 * fallbacks (Google v2) on top.
 *
 * `targetLangName` is the full English name of the target language
 * ("Georgian", "Japanese", "Brazilian Portuguese", …) so the model
 * understands which dialect to render. The caller already does the
 * BCP-47 → human-name lookup before this function is invoked.
 */
export async function geminiTranslateBatch(
  texts: string[],
  targetLangName: string,
): Promise<string[]> {
  if (texts.length === 0) return [];
  // Location-blocked from this data centre recently — straight to Google.
  if (Date.now() < geminiBlockedUntil) return texts;
  const apiKey = typeof process !== "undefined" ? process.env?.GEMINI_API_KEY : undefined;
  if (!apiKey) {
    await reportFailure("config", "GEMINI_API_KEY missing — returning source", null, {
      target: targetLangName,
    });
    return texts;
  }

  /* Big batches go in pieces, one after another. A 582-string request on
   * 2026-11-28 ran out of output room mid-JSON (finishReason MAX_TOKENS)
   * and failed whole. Sequential, not parallel: parallel pieces are
   * exactly the burst that trips a per-minute limit. If any piece fails,
   * the whole batch is returned untranslated — same rule as below, a
   * half-translated payload must never be cached. */
  const chunks = chunkTexts(texts);
  if (chunks.length > 1) {
    const out: string[] = [];
    for (const part of chunks) {
      const done = await geminiTranslateBatch(part, targetLangName);
      if (done === part || done.every((t, i) => t === part[i])) return texts;
      out.push(...done);
    }
    return out;
  }

  const ctx = { target: targetLangName, strings: texts.length };

  /* Beka 2026-11-28, hours after the switch: "კიდე ჩავარდა". The new
   * model returned 26 strings for 15 — it splits multi-sentence items —
   * and the old all-or-nothing length check threw the whole batch away.
   * Items now travel with an id and come back matched by id, so a split
   * or merged item can no longer shift every string after it. Items that
   * come back missing get one second try on their own. If any are still
   * missing, the WHOLE batch is reported as failed: callers would
   * otherwise cache a half-English payload under the target language,
   * which stays wrong long after a plain failure would have retried. */
  const first = await translateById(
    texts.map((text, id) => ({ id, text })),
    targetLangName,
    apiKey,
    ctx,
  );
  if (!first) return texts;
  const out: Array<string | undefined> = texts.map((_, i) => first.get(i));
  let missing = out.flatMap((v, i) => (v === undefined ? [i] : []));
  if (missing.length > 0) {
    const second = await translateById(
      missing.map((id) => ({ id, text: texts[id] })),
      targetLangName,
      apiKey,
      { ...ctx, retryOf: missing.length },
    );
    if (second) for (const i of missing) out[i] = second.get(i) ?? out[i];
    missing = out.flatMap((v, i) => (v === undefined ? [i] : []));
    if (missing.length > 0) {
      await reportFailure(
        "shape",
        `${missing.length} of ${texts.length} items missing after retry — batch left untranslated`,
        null,
        ctx,
      );
      return texts;
    }
  }
  return out as string[];
}

type Item = { id: number; text: string };

/** Up to 80 strings and ~6,000 source characters per request — a full
 *  guide script (one long string) still travels alone, in one piece. */
const MAX_ITEMS = 80;
const MAX_CHARS = 6000;

function chunkTexts(texts: string[]): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let chars = 0;
  for (const t of texts) {
    if (cur.length > 0 && (cur.length >= MAX_ITEMS || chars + t.length > MAX_CHARS)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(t);
    chars += t.length;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * One request: items with ids in, Map id → translation out. null on a
 * hard failure (network, HTTP error, unreadable reply), already reported.
 * Tries the next model only when the current one is gone, and waits and
 * retries once on 429 (per-minute limit — a single page can send several
 * translations at once).
 */
async function translateById(
  items: Item[],
  targetLangName: string,
  apiKey: string,
  ctx: Record<string, unknown>,
  depth = 0,
): Promise<Map<number, string> | null> {
  // The model card prompt: explicit about preserving placeholders,
  // proper nouns, and the country-vs-state disambiguation that v2
  // got wrong for Georgia.
  const systemInstruction =
    `You are a translation engine. Translate the "text" of every item into ${targetLangName}.\n\n` +
    `Strict rules:\n` +
    `  - Output ONLY JSON of the form {"items":[{"id":<same id>,"text":"<translation>"}]}.\n` +
    `  - Exactly one output item per input item, with the same id. Never split an item into several, never merge items, never drop one.\n` +
    `  - Keep line breaks inside a text as they are.\n` +
    `  - Do not add comments, prefaces, or explanations.\n` +
    `  - Preserve placeholders like {name}, {n}, %s, {{x}} verbatim.\n` +
    `  - Preserve proper nouns (museum names, artist names, brand names) in their original form unless ${targetLangName} has a well-established conventional spelling.\n` +
    `  - For country and city names, use the canonical ${targetLangName} form (e.g. "Georgia" → the South Caucasus country, not the US state, when context is about a city or museum).\n` +
    `  - Never return the source text untranslated unless it is a brand name, code, or already in ${targetLangName}.\n`;

  const userPayload = JSON.stringify({ items });

  /* Structured output (Beka 2026-11-29: "Bad escaped character in JSON").
   * Asked only in words, the model now and then wrote JSON it could not
   * close — an unescaped " inside a translated sentence, a stray
   * backslash — and the whole batch was thrown away ("Expected ':' after
   * property name", eleven times in one morning). With responseSchema
   * the API itself constrains the output to valid JSON of exactly this
   * shape. If an API version ever rejects the schema (400), the same
   * request is sent once more without it. */
  const responseSchema = {
    type: "OBJECT",
    properties: {
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: { id: { type: "INTEGER" }, text: { type: "STRING" } },
          required: ["id", "text"],
        },
      },
    },
    required: ["items"],
  };
  const makeBody = (withSchema: boolean) => ({
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPayload }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      ...(withSchema ? { responseSchema } : {}),
      // Output cap. Thinking tokens count against it on the current
      // models, and a full guide script in Georgian runs to several
      // thousand tokens on its own — 8192 was already close.
      maxOutputTokens: 16384,
    },
  });
  let useSchema = true;

  const post = (m: string) =>
    fetch(`${geminiUrl(m)}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeBody(useSchema)),
    });

  let res: Response | null = null;
  let model: string = GEMINI_MODELS[0];
  for (const m of GEMINI_MODELS) {
    model = m;
    try {
      res = await post(m);
      if (res.status === 400 && useSchema) {
        const why = await res
          .clone()
          .text()
          .catch(() => "");
        if (/schema|Invalid JSON payload|Unknown name/i.test(why)) {
          console.warn(`[geminiTranslate] schema rejected on ${m} — retrying without it`);
          useSchema = false;
          res = await post(m);
        }
      }
      if (res.status === 429) {
        // Logged only if the retry fails too (below) — a 429 that clears
        // after a second is not an incident.
        console.warn(`[geminiTranslate] 429 on ${m} — retrying once in 1.5 s`);
        await res.text().catch(() => "");
        await new Promise((r) => setTimeout(r, 1500));
        res = await post(m);
      }
    } catch (err) {
      await reportFailure("network", String(err), null, { ...ctx, model: m });
      return null;
    }
    if (res.ok) break;
    const errTxt = await res.text().catch(() => "");
    if (isLocationBlock(res.status, errTxt)) {
      geminiBlockedUntil = Date.now() + 10 * 60_000;
      console.warn("[geminiTranslate] location not supported here — Google Translate for 10 min");
      return null;
    }
    await reportFailure("http", errTxt.slice(0, 300) || "(empty body)", res.status, {
      ...ctx,
      model: m,
    });
    if (!isModelGone(res.status, errTxt)) return null;
    res = null; // retired model — try the next one
  }
  if (!res) return null;

  type GeminiResponse = {
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
  };

  let data: GeminiResponse;
  try {
    data = (await res.json()) as GeminiResponse;
  } catch (err) {
    await reportFailure("parse", `response body: ${String(err)}`, null, { ...ctx, model });
    return null;
  }

  // Join the answer parts; skip any thought part a thinking model adds.
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  if (!text) {
    await reportFailure("empty", `no text (finishReason ${candidate?.finishReason ?? "?"})`, null, {
      ...ctx,
      model,
    });
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // A lone backslash before a character JSON does not escape ("\'",
    // "\ ") is the one malformation that can be repaired safely.
    try {
      parsed = JSON.parse(text.replace(/\\(?!["\\/bfnrtu])/g, "\\\\"));
    } catch {
      await reportFailure(
        "parse",
        `model JSON (finishReason ${candidate?.finishReason ?? "?"}): ${String(err)}`,
        null,
        { ...ctx, model, chars: text.length, depth },
      );
      // Still broken: halve the batch and try each half on its own, so
      // one bad sentence costs its own half rather than everything.
      // Three levels at most (≤ 8 pieces).
      if (items.length > 1 && depth < 3) {
        const mid = Math.ceil(items.length / 2);
        const merged = new Map<number, string>();
        for (const part of [items.slice(0, mid), items.slice(mid)]) {
          const got = await translateById(part, targetLangName, apiKey, ctx, depth + 1);
          got?.forEach((v, k) => merged.set(k, v));
        }
        return merged.size > 0 ? merged : null;
      }
      return null;
    }
  }

  // Expected {"items":[{id,text}]}; also accept a bare array of those.
  // A plain array of strings (the old protocol) is used only when its
  // length matches exactly — position is then the only key there is.
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? ((parsed as { items: unknown[] }).items ?? [])
      : [];
  const got = new Map<number, string>();
  const ids = new Set(items.map((it) => it.id));
  if (list.length === items.length && list.every((v) => typeof v === "string")) {
    items.forEach((it, i) => got.set(it.id, list[i] as string));
    return got;
  }
  for (const v of list) {
    if (!v || typeof v !== "object") continue;
    const { id, text: t } = v as { id?: unknown; text?: unknown };
    const n = typeof id === "number" ? id : typeof id === "string" ? Number(id) : NaN;
    if (ids.has(n) && typeof t === "string" && t.trim() && !got.has(n)) got.set(n, t);
  }
  if (got.size === 0) {
    await reportFailure("shape", "no usable items in the reply", null, { ...ctx, model });
    return null;
  }
  return got;
}
