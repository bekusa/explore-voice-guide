/**
 * regen.ts — the ONE allowed regeneration of a pilot unit whose verdict is REGENERATE
 * (Beka approved the 6 pilot regenerations on the dashboard, 2026-12-17).
 *
 *   npx tsx tools/content-qa/regen.ts <results dir> --city "<CITY passed to the app prompt>"
 *
 * Same generation path as the factory (the app's buildGuideSystem/buildGuideUser, the factory
 * guide model, normalizeGuidePayload) — exactly one attempt, no retry loop. Acceptance: gate1 clean,
 * 900–1500 words, 12–14 paragraphs. Writes <dir>/regen.payload.json (or regen.failed.json) and
 * NOTHING to the database: the result then goes through qa-text-editor (all checks again, section C
 * included), qa-reviewer, and apply.ts like any FIXED unit.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeGuidePayload } from "@/lib/guidePostprocess";
import { gate1Guide } from "../content-factory/gate1";
import { generateGuide, trimChips } from "../content-factory/generate";

const [dir, ...rest] = process.argv.slice(2);
const opt = (f: string) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const summary = JSON.parse(readFileSync(join(dir, "unit.summary.json"), "utf8"));
const city = opt("--city");
if (!city) throw new Error("--city is required (the corrected CITY anchor)");
if (existsSync(join(dir, "regen.payload.json")) || existsSync(join(dir, "regen.failed.json"))) {
  console.log(JSON.stringify({ skip: "already regenerated once (at most 1 regeneration per unit)" }));
  process.exit(0);
}
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const paras = (s: string) => s.split(/\n\s*\n/).filter((x) => x.trim()).length;

const t0 = Date.now();
const gen = await generateGuide({ name: summary.name, city, interest: "editors" });
const meta = { unit_key: summary.unit_key, name: summary.name, city, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), cost_usd_equiv: gen.call.costUsd };
if (!gen.payload) {
  writeFileSync(join(dir, "regen.failed.json"), JSON.stringify({ ...meta, reason: "no payload", error: (gen.call as any).error ?? null }, null, 1));
  console.log(JSON.stringify({ ok: false, reason: "no payload" }));
  process.exit(0);
}
const p = normalizeGuidePayload(trimChips(gen.payload).payload) as any;
const g1 = gate1Guide(p, summary.name);
const w = words(p.script), n = paras(p.script);
const problems = [...g1.hard, ...(w < 900 || w > 1500 ? [`${w} words`] : []), ...(n < 12 || n > 14 ? [`${n} paragraphs`] : [])];
const out = { ...meta, words: w, paragraphs: n, gate1_hard: g1.hard, gate1_soft: (g1 as any).soft ?? [], problems, payload: p };
writeFileSync(join(dir, problems.length ? "regen.failed.json" : "regen.payload.json"), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ok: !problems.length, words: w, paragraphs: n, problems, seconds: meta.seconds }));
