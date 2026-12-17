/**
 * translations.ts — decision 4 (translations): after a unit's EN text changed at level 2 or 3, delete its
 * non-English 'editors' guide rows that are OLDER than the change (they repeat the old English). The app
 * re-translates on the next open. Run only after the translation path check passed in this wave
 * (2026-12-17: Prague Castle, ka → X-Cache TRANSLATED).
 *
 *   npx tsx tools/content-qa/translations.ts <unit_key> [--dry]
 *
 * Safety: rows are snapshotted to tools/content-qa/pilot/backups/<key>.translations.json and into qa_findings
 * before the delete; only keys whose EN editors row carries the unit's CURRENT payload (buildUnit) are
 * touched; rows updated after qa_changes.changed_at (fresh translations of the new text) are kept.
 * Translated city lists and EN rows with other interests are never touched here (listed for Beka).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db, deleteWhere, inList } from "./db";
import { buildUnit, type Seed } from "./unit";

const [unitKey, ...rest] = process.argv.slice(2);
const dry = rest.includes("--dry");
const seed = (await db.select<Seed & { text_level: number | null }>("qa_units", `select=unit_key,qid,name,city,country,source,priority,hits,text_level&unit_key=eq.${encodeURIComponent(unitKey)}`))[0];
if (!seed) throw new Error(`no qa_units row ${unitKey}`);
const ch = (await db.select<{ id: number; changed_at: string; severity: number; translations_action: string }>("qa_changes", `select=id,changed_at,severity,translations_action&unit_key=eq.${encodeURIComponent(unitKey)}&order=changed_at.desc&limit=1`))[0];
if (!ch) { console.log(JSON.stringify({ unitKey, skip: "no qa_changes row" })); process.exit(0); }
if ((ch.severity ?? 0) < 2) { console.log(JSON.stringify({ unitKey, skip: `text level ${ch.severity} — translations kept` })); process.exit(0); }
const unit = await buildUnit(seed);
// Duplicate keys merged by apply.ts (text.json duplicate_choice) are passed with --key "name|city"; their
// translations count only if the EN editors row at that key now carries the unit's payload.
const { payloadMd5 } = await import("./db");
for (let i = 0; i < rest.length; i++) if (rest[i] === "--key") {
  const [n, c = ""] = rest[i + 1].split("|");
  const rows = await db.select<any>("cached_guides", `select=id,name_normalized,city_normalized,language,interest,payload,updated_at&interest=eq.editors&name_normalized=eq.${encodeURIComponent(n)}&city_normalized=eq.${encodeURIComponent(c)}`);
  const en = rows.find((r) => r.language === "en");
  if (!en || payloadMd5(en.payload) !== unit.enPayloadMd5) { console.log(JSON.stringify({ key: rest[i + 1], skip: "EN row missing or carries another payload" })); continue; }
  for (const r of rows) if (r.language !== "en" && !unit.translatedRows.some((t) => t.id === r.id)) unit.translatedRows.push(r);
}
const stale = unit.translatedRows.filter((r) => r.updated_at < ch.changed_at);
const fresh = unit.translatedRows.length - stale.length;
const langs = [...new Set(stale.map((r) => r.language))].sort();
console.log(JSON.stringify({ unitKey, keys: unit.enRows.length, stale: stale.length, fresh, langs, otherInterest: unit.otherInterestRows.length }));
if (dry || !stale.length) process.exit(0);
const full = await db.select<any>("cached_guides", `select=*&id=${inList(stale.map((r) => r.id))}`);
mkdirSync("tools/content-qa/pilot/backups", { recursive: true });
const bfile = join("tools/content-qa/pilot/backups", `${unitKey.replace(/[^a-z0-9]+/gi, "_")}.translations.json`);
writeFileSync(bfile, JSON.stringify({ unit_key: unitKey, taken_at: new Date().toISOString(), cached_guides: full }));
await db.insert("qa_findings", [{ unit_key: unitKey, check: "consistency", severity: "info", level: null, detail: `backup before translation delete: ${full.length} rows (${langs.join(",")}), file ${bfile}; restore = upsert these rows`, before: JSON.stringify(full).slice(0, 900000), applied: false }]);
for (let i = 0; i < stale.length; i += 50) await deleteWhere("cached_guides", `id=${inList(stale.slice(i, i + 50).map((r) => r.id))}`);
await db.insert("qa_findings", [{ unit_key: unitKey, check: "consistency", severity: "soft", level: ch.severity, detail: `translations deleted (text level ${ch.severity}): ${stale.length} row(s), ${langs.join(",")}; ${fresh} newer row(s) kept; the app re-translates on the next open${unit.otherInterestRows.length ? `; ${unit.otherInterestRows.length} EN row(s) with other interests still repeat the old text (not deleted)` : ""}`, applied: true }]);
await db.update("qa_changes", `id=eq.${ch.id}`, { translations_action: "deleted", translations_deleted: langs });
console.log(JSON.stringify({ unitKey, deleted: stale.length, backup: bfile }));
