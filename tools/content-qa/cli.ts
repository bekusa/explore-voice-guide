/**
 * cli.ts — the commands the sub-agents call (see agents/ORCHESTRATION.md).
 *
 *   npx tsx tools/content-qa/cli.ts unit <unit_key>                 → scratch/<unit_key>/unit.json
 *   npx tsx tools/content-qa/cli.ts aliases <unit_key>              → aliases.json (writes qa_aliases, classifications, keys)
 *   npx tsx tools/content-qa/cli.ts photos <unit_key> [--write] [--overrides f.json] → photos.json
 *   npx tsx tools/content-qa/cli.ts evidence <unit_key>             → evidence.json (factory evidence.ts)
 *   npx tsx tools/content-qa/cli.ts factcheck <unit_key> [--payload f] → factcheck(.patch).json (factory gate3)
 *   npx tsx tools/content-qa/cli.ts style <unit_key> [--payload f]  → style.json / style.patch.json (metrics only)
 *   npx tsx tools/content-qa/cli.ts gate1 <payload.json> [name]     → gate1 result
 *   npx tsx tools/content-qa/cli.ts coords|hours|geo <unit_key>      → geo.json (checks/geo.ts, sections G+F, detection only)
 *
 * Output files land in $QA_SCRATCH (default ./.qa-scratch/<unit_key>/) and are also printed as JSON.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gate1Guide } from "../content-factory/gate1";
import { getEvidence } from "../content-factory/evidence";
import { factCheck } from "../content-factory/gate3";
import { db } from "./db";
import { buildUnit, type Seed } from "./unit";
import { runAliases } from "./aliases";
import { runPhotos } from "./checks/photos";
import { QA_CONFIG } from "./config";
import type { Unit } from "./types";

const [cmd, key, ...rest] = process.argv.slice(2);
const flag = (f: string) => rest.includes(f);
const opt = (f: string) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const scratch = join(process.env.QA_SCRATCH ?? ".qa-scratch", (key ?? "x").replace(/[^a-z0-9|_-]/gi, "_"));
mkdirSync(scratch, { recursive: true });
const out = (name: string, data: unknown) => { writeFileSync(join(scratch, name), JSON.stringify(data, null, 1)); console.log(JSON.stringify({ file: join(scratch, name), ...(typeof data === "object" && data ? { summary: summarize(data) } : {}) })); };
const summarize = (d: any) => (Array.isArray(d) ? { items: d.length } : Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v !== "object" || v === null).slice(0, 12)));

async function loadUnit(): Promise<Unit> {
  const cached = join(scratch, "unit.json");
  try { return JSON.parse(readFileSync(cached, "utf8")); } catch { /* build */ }
  const seed = (await db.select<Seed>("qa_units", `select=unit_key,qid,name,city,country,source,priority,hits&unit_key=eq.${encodeURIComponent(key)}`))[0];
  if (!seed) throw new Error(`qa_units has no ${key} — run run.ts seed`);
  const u = await buildUnit(seed);
  writeFileSync(cached, JSON.stringify(u));
  return u;
}

// Sentence metrics (section C) — pure code, no model.
export function styleMetrics(script: string, placeName = "") {
  const paragraphs = script.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const sentences = script.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const lens = sentences.map(words).sort((a, b) => a - b);
  const syll = (w: string) => Math.max(1, (w.toLowerCase().match(/[aeiouy]+/g) ?? []).length);
  const totalWords = lens.reduce((a, b) => a + b, 0);
  const totalSyll = script.split(/\s+/).filter(Boolean).reduce((a, w) => a + syll(w), 0);
  const flesch = 206.835 - 1.015 * (totalWords / Math.max(sentences.length, 1)) - 84.6 * (totalSyll / Math.max(totalWords, 1));
  const banned = ["must-see", "iconic", "hidden gem", "world-famous", "breathtaking", "nestled", "boasts", "vibrant", "stunning", "whispers", "breathes", "embodies"].filter((b) => script.toLowerCase().includes(b));
  return {
    words: totalWords, paragraphs: paragraphs.length, sentences: sentences.length,
    medianSentence: lens[Math.floor(lens.length / 2)] ?? 0,
    over30: sentences.filter((s) => words(s) > QA_CONFIG.style.maxSentenceWords).map((s) => s.slice(0, 120)),
    shareOver22: sentences.filter((s) => words(s) > QA_CONFIG.style.longSentenceWords).length / Math.max(sentences.length, 1),
    commasPerSentence: (script.match(/,/g) ?? []).length / Math.max(sentences.length, 1),
    flesch: Math.round(flesch), banned,
    paragraphWords: paragraphs.map(words),
    // Occurrences of the place's proper name per paragraph after the first (rule: at most 1).
    nameRepeats: (() => {
      const core = placeName.replace(/^the\s+/i, "").split(/\s+/).filter((w) => /^\p{Lu}/u.test(w) && w.length > 2);
      if (!core.length) return [];
      const re = new RegExp(`\\b${core.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")}\\b`, "g");
      return paragraphs.slice(1).map((p) => (p.match(re) ?? []).length);
    })(),
  };
}

const unitFromArgs = async () => loadUnit();

/** Numbers in a sentence: digits ("1,446", "60") and simple spelled numbers ("fifty", "three hundred",
 *  "two thousand"). Years and counts the contract spells out are compared on equal footing. */
function numbersIn(t: string): number[] {
  const out = new Set<number>();
  for (const m of t.replace(/(\d),(\d{3})/g, "$1$2").matchAll(/\b\d+(?:\.\d+)?\b/g)) out.add(Number(m[0]));
  const U: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const words = t.toLowerCase().replace(/-/g, " ").split(/[^a-z]+/);
  let cur = 0, total = 0, any = false;
  const flush = () => { if (any) out.add(total + cur); cur = 0; total = 0; any = false; };
  for (const w of words) {
    if (w in U) { cur += U[w]; any = true; }
    else if (w === "hundred" && any) cur *= 100;
    else if (w === "thousand" && any) { total += cur * 1000; cur = 0; }
    else if (w === "and" && any) continue;
    else flush();
  }
  flush();
  return [...out].filter((n) => n > 1);
}

/** Evidence for the unit. A QID without an enwiki article used to return empty text silently and gate3
 *  then marked every claim NOT_IN_EVIDENCE (pilot 2026-12-14, Acropolis of Pergamon). Now: the item's
 *  enwiki title, else the parent's (P361 part-of) article, flagged as such; empty → fail loudly. */
async function evidenceFor(u: Unit) {
  let ev = u.wiki.enTitle ? await getEvidence(u.qid!, u.wiki.enTitle) : null;
  if (!ev?.text) {
    const { wdEntity, wdItemIds } = await import("./wiki");
    const e = await wdEntity(u.qid!);
    for (const parent of e ? wdItemIds(e, "P361").slice(0, 2) : []) {
      const pe = await wdEntity(parent);
      const title = pe?.sitelinks?.enwiki;
      if (title) { ev = await getEvidence(parent, title); if (ev?.text) { (ev as any).note = `no enwiki article for ${u.qid}; evidence from parent ${parent} "${title}" — facts about other parts of the parent do not belong to this place`; break; } }
    }
  }
  if (!ev?.text) throw new Error(`no evidence text for ${u.qid} (no enwiki article for the item or its parent)`);
  return ev;
}

switch (cmd) {
  case "unit": out("unit.json", await unitFromArgs()); break;
  case "aliases": { const u = await unitFromArgs(); const r = await runAliases(u); writeFileSync(join(scratch, "unit.json"), JSON.stringify(u)); out("aliases.json", { accepted: u.aliases.filter((a) => a.accepted), rejected: u.aliases.filter((a) => !a.accepted), findings: r.findings, costUsd: r.costUsd }); break; }
  case "photos": {
    const u = await unitFromArgs();
    const overrides = opt("--overrides") ? JSON.parse(readFileSync(opt("--overrides")!, "utf8")) : null;
    // overrides.json: {"remove":[{"key":"<blob url or Commons file>","reason":"…"}],"keep":["…"],"order":["hero key","…"]}
    const r = await runPhotos(u, { sas: process.env.AZURE_SAS ?? null, write: flag("--write"), overrides });
    out(overrides ? "photos.final.json" : "photos.json", { final: r.audit.slides.filter((s) => ["keep", "add", "shrink"].includes(s.verdict) || (s.verdict === "unresolved" && !!s.blob && (s.reason ?? "").includes("bytes"))).map((s) => s.blob ?? s.source), slides: r.audit.slides.map((s) => ({ ...s, info: s.info ? { file: s.info.file, width: s.info.width, height: s.info.height, date: s.info.date, author: s.info.author, licence: s.info.licence, categories: s.info.categories.slice(0, 8) } : undefined })), findings: r.findings, written: r.audit.written, shortage: r.audit.shortage, costUsd: r.costUsd });
    break;
  }
  case "evidence": { const u = await unitFromArgs(); if (!u.qid) throw new Error("no QID"); out("evidence.json", await evidenceFor(u)); break; }
  case "factcheck": {
    // The factory's gate3 shows the model only CONFIG.evidenceChars (25k) of the pack; long articles
    // (Hagia Sophia ~300k, Louvre) then yield false NOT_IN_EVIDENCE. QA raises it in-process only.
    { const { CONFIG } = await import("../content-factory/config"); (CONFIG as any).evidenceChars = Number(process.env.QA_EVIDENCE_CHARS ?? 120_000); } const u = await unitFromArgs(); if (!u.qid) throw new Error("no QID"); const ev = await evidenceFor(u); const pf = opt("--payload"); const payload = pf ? JSON.parse(readFileSync(pf, "utf8")) : u.enPayload; const g = payload.patch ?? payload; const fc: any = await factCheck(u.name, u.city, g, ev);
    // Pilot 2026-12-14/15: gate3 returned SUPPORTED with quotes that are not in the pack (copied from the
    // script, or merged/invented) and listed evidence sentences as guide claims. Verify both mechanically.
    // Letters and digits only (infobox pipes, quotes and punctuation differ between pack and quote).
    const norm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
    const pack = norm(ev.text + " " + JSON.stringify(ev.wikidata ?? {}));
    const guideText = norm([g.script, ...(g.key_facts ?? []), ...(g.look_for ?? []), ...(g.tips ?? []), g.title ?? ""].join(" "));
    for (const c of (fc?.claims ?? fc ?? []) as any[]) {
      if (!c || typeof c !== "object") continue;
      const q = norm(c.evidence_quote ?? "");
      // Quotes shortened with "..." / "…": every fragment (≥3 words) must be in the pack.
      const frags = String(c.evidence_quote ?? "").split(/\.\.\.|…/).map(norm).filter((f) => f.split(" ").length >= 3);
      const quoteOk = frags.length ? frags.every((f) => pack.includes(f.slice(0, 120))) : pack.includes(q.slice(0, 120));
      if (q && (c.verdict === "SUPPORTED" || c.verdict === "CONTRADICTED") && !quoteOk) { c.qa_flag = "quote_not_in_pack"; c.verdict_original = c.verdict; c.verdict = "NOT_IN_EVIDENCE"; }
      const ct = norm(c.text ?? "");
      const cw = ct.split(" ").filter((w) => w.length > 3), gw = new Set(guideText.split(" "));
      if (cw.length >= 4 && cw.filter((w) => gw.has(w)).length / cw.length < 0.6) c.qa_flag = (c.qa_flag ? c.qa_flag + "," : "") + "claim_not_in_guide";
      // Numbers: gate3 passed "fifty tons" against a "60 tons" quote and "three hundred meters" against
      // 330/276 m. If the claim has a number and the quote has numbers but none equal → CONTRADICTED-candidate.
      if (c.verdict === "SUPPORTED") {
        const cn = numbersIn(c.text ?? ""), qn = numbersIn(c.evidence_quote ?? "");
        if (cn.length && qn.length && !cn.some((n) => qn.includes(n))) { c.qa_flag = (c.qa_flag ? c.qa_flag + "," : "") + `number_mismatch(${cn.join("/")} vs ${qn.join("/")})`; c.verdict = "CONTRADICTED"; }
      }
      if (c.verdict === "SUPPORTED" && (c.correction ?? "").trim()) { c.qa_flag = (c.qa_flag ? c.qa_flag + "," : "") + "correction_given"; c.verdict = "CONTRADICTED"; }
    }
    out(pf ? "factcheck.patch.json" : "factcheck.json", fc); break; }
  case "style": { // style <unit_key> [--payload patch.json]  → metrics of the stored script, or of a draft patch
    const pf = opt("--payload");
    if (pf) { const p = JSON.parse(readFileSync(pf, "utf8")); out(`style.patch.${pf.split("/").pop()!.replace(/\W+/g, "_")}.json`, styleMetrics(p.script ?? p.patch?.script ?? "", opt("--name") ?? p.title ?? "")); break; }
    const u = await unitFromArgs(); out("style.json", styleMetrics(u.enPayload.script, u.name)); break;
  }
  case "gate1": { const payload = JSON.parse(readFileSync(key, "utf8")); console.log(JSON.stringify(gate1Guide(payload, rest[0] ?? payload.title ?? ""), null, 1)); break; }
  case "coords": case "hours": case "geo": { const u = await unitFromArgs(); const { runGeo } = await import("./checks/geo"); const r = await runGeo(u); out("geo.json", { action: r.coords.action, level: r.coords.level, ...r }); break; }
  default: console.log("commands: unit | aliases | photos [--write] [--overrides f] | evidence | factcheck | style | gate1 <payload.json> [name] | coords | hours");
}
