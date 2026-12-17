// regen-finalize.mjs — turns a regenerated + edited + reviewed pilot unit into the FIXED input apply.ts reads.
//   node tools/content-qa/regen-finalize.mjs <results dir> [--dup "name|city" ...] [--keep-desc]
// Keeps the pilot files (text.json → text.pilot.json, unit.summary.json → unit.summary.pilot.json),
// writes text.json = the editor's text.regen.json findings + one level-3 "regenerated" finding,
// and sets the summary verdict to "FIXED (regenerated)". Refuses unless review.json confirms.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, ...rest] = process.argv.slice(2);
const r = (f) => JSON.parse(readFileSync(join(dir, f), "utf8"));
const review = r("review.json");
if (review.confirm !== true) throw new Error("review.json does not confirm — unit stays REVIEW");
if (!existsSync(join(dir, "patch.json")) || !existsSync(join(dir, "regen.payload.json"))) throw new Error("patch.json / regen.payload.json missing");
if (!existsSync(join(dir, "text.pilot.json"))) renameSync(join(dir, "text.json"), join(dir, "text.pilot.json"));
if (!existsSync(join(dir, "unit.summary.pilot.json"))) writeFileSync(join(dir, "unit.summary.pilot.json"), readFileSync(join(dir, "unit.summary.json")));
const pilot = r("text.pilot.json"), regen = r("regen.payload.json"), ed = r("text.regen.json"), sum = r("unit.summary.pilot.json");
const dups = rest.flatMap((a, i) => (rest[i - 1] === "--dup" ? [a] : []));
const text = {
  unit_key: sum.unit_key,
  verdict_hint: null,
  findings: [
    { check: "identity", severity: "hard", level: 3, detail: `guide regenerated once (app prompt, CITY ${regen.city}, ${regen.words} words / ${regen.paragraphs} paragraphs) — pilot verdict REGENERATE: ${sum.reason ?? ""}`.slice(0, 3900), before: null, after: null },
    ...ed.findings,
  ],
  style_before: ed.style_before, style_after: ed.style_after,
  ...(dups.length ? { duplicate_choice: { lose: dups[0], others: dups.slice(1) } } : {}),
  // apply.ts reads desc_patch.outside_desc/insider_desc for the EN enrichment item; some pilot files nest it under "enrichment".
  ...(rest.includes("--keep-desc") && pilot.desc_patch ? { desc_patch: pilot.desc_patch.enrichment ?? pilot.desc_patch } : {}),
};
writeFileSync(join(dir, "text.json"), JSON.stringify(text, null, 1));
writeFileSync(join(dir, "unit.summary.json"), JSON.stringify({ ...sum, verdict: "FIXED (regenerated)", regenerated: { city: regen.city, at: regen.at } }));
console.log(JSON.stringify({ ok: true, findings: text.findings.length, dups, desc: !!text.desc_patch }));
