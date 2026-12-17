/**
 * apply.ts — Phase 2 writer: applies the reviewed Phase 1 pilot results of ONE unit to the app tables.
 *
 *   npx tsx tools/content-qa/apply.ts backup                         # once per wave, before the first write
 *   npx tsx tools/content-qa/apply.ts unit tools/content-qa/pilot/results/10-prague-castle [--dry]
 *   npx tsx tools/content-qa/apply.ts verify tools/content-qa/pilot/results/10-prague-castle   # live HIT checks
 *   npx tsx tools/content-qa/apply.ts hours-blank "<cache_key>" "<reason>"                    # one wrong place-details match
 *
 * What it writes for a unit whose pilot verdict is FIXED and whose reviewer confirmed it:
 *   1. text: patch → normalizeGuidePayload → gate1 (hard = abort) → every EN editors key of the unit,
 *      plus the losing keys of a duplicate guide named in text.json duplicate_choice (existing rows only,
 *      never the bare '' key of a homonym);
 *   2. about: desc_patch (outside_desc / insider_desc) into the unit's EN enrichment list item only;
 *   3. aliases: the curated aliases.json (qa_aliases, target_guide_aliases, classifications insert-only,
 *      guide alias keys insert-only carrying the NEW payload);
 *   4. coords: geo.json action "filled" with ≥ 2 agreeing sources → attraction_coords (insert-only, never a
 *      homonym name) + lat/lng into this unit's list items that have none;
 *   5. photos: only with a working AZURE_SAS (otherwise held, finding recorded);
 *   6. qa_findings, qa_changes (seo_status pending), qa_units.
 * Translations are HELD (held_for_beka) until the translation path check has passed (CQ_PATH_CHECK_OK=1).
 * Anything else (REVIEW, REGENERATE, rows changed since the pilot) writes nothing to app tables.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { normalizeGuidePayload } from "@/lib/guidePostprocess";
import { normalizeName } from "@/lib/cacheKey";
import { gate1Guide } from "../content-factory/gate1";
import { backupTable, db, DRY_RUN, inList, payloadMd5, selectAll } from "./db";
import { buildUnit, type Seed } from "./unit";
import { writeAliases } from "./aliases";
import type { AliasRecord, GuidePayload, Unit } from "./types";

const [cmd, dir, ...rest] = process.argv.slice(2);
const dry = DRY_RUN || rest.includes("--dry");
const PILOT_AUDIT_START = "2026-12-14T00:00:00Z";
const WAVE = 0;
const read = (f: string) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null);
const now = () => new Date().toISOString();
const log = (...a: unknown[]) => console.log(...a);

type F = { check: string; severity: "hard" | "soft" | "info"; level: number | null; detail: string; before?: string | null; after?: string | null; evidence_url?: string | null; quote?: string | null; model?: string | null; applied: boolean };

async function backup() {
  for (const t of ["cached_guides", "cached_attractions", "cached_photos", "cached_place_details", "attraction_coords", "cached_classifications"]) {
    const t0 = Date.now();
    log("backup:", await backupTable(t, "qa"), `${Math.round((Date.now() - t0) / 1000)}s`);
  }
}

/** "istiklal street|istanbul (patched)" → {name, city}. */
function parseKey(s: string): { name: string; city: string } | null {
  const m = String(s).replace(/\s*\(.*?\)\s*$/, "").trim().match(/^([^|]+)\|(.*)$/);
  return m ? { name: m[1].trim(), city: m[2].trim() } : null;
}

/** The pilot's curated aliases.json files came in four shapes (the curator rewrote some by hand).
 *  Membership decides acceptance; "city only" routing in any spelling means ambiguous (never bare);
 *  the key is always recomputed with the app's normalizeName. */
function curatedAliases(al: any): AliasRecord[] {
  const amb = (a: any) => a.ambiguous === true || a.form === "city_qualified" || a.routing === "city_only" || a.bucket === "city";
  const map = (a: any, accepted: boolean): AliasRecord => ({ alias: a.alias, aliasNormalized: normalizeName(a.alias), language: a.language ?? null, source: a.source ?? "pilot", accepted, ambiguous: amb(a), reason: a.reason ?? a.curator_note ?? a.tie ?? null });
  const acc = (al.accepted ?? []).filter((a: any) => a && typeof a.alias === "string").map((a: any) => map(a, true));
  const seen = new Set(acc.map((a: AliasRecord) => a.aliasNormalized));
  const rej = (al.rejected ?? []).filter((a: any) => a && typeof a.alias === "string" && !seen.has(normalizeName(a.alias))).map((a: any) => map(a, false));
  return [...acc, ...rej];
}

/** Re-apply only the aliases of a unit already written in Phase 2 (payload = the current EN row). */
async function aliasesOnly() {
  const summary = read("unit.summary.json"), al = read("aliases.json");
  const seed = (await db.select<Seed & { status: string }>("qa_units", `select=unit_key,qid,name,city,country,source,priority,hits,status&unit_key=eq.${encodeURIComponent(summary.unit_key)}`))[0];
  if (seed?.status !== "done") { log(`skip: ${summary.unit_key} is ${seed?.status}`); return; }
  const unit = await buildUnit(seed);
  const all = curatedAliases(al ?? {});
  const accepted = all.filter((a) => a.accepted);
  unit.aliases = all;
  log(`aliases: ${accepted.length} accepted (${accepted.filter((a) => a.ambiguous).length} city-only), ${all.length - accepted.length} rejected`);
  if (dry || !accepted.length) return;
  const fs = await writeAliases(unit, all);
  await db.insert("qa_findings", fs.map((f) => ({ unit_key: seed.unit_key, check: "aliases", severity: f.severity, level: f.applied ? 1 : null, detail: `[re-applied] ${f.detail}`, applied: !!f.applied })));
  const ch = (await db.select<{ id: number; changed_parts: string[] }>("qa_changes", `select=id,changed_parts&unit_key=eq.${encodeURIComponent(seed.unit_key)}&order=changed_at.desc&limit=1`))[0];
  if (ch) await db.update("qa_changes", `id=eq.${ch.id}`, { aliases: accepted.map((a) => ({ alias: a.alias, language: a.language })), changed_parts: [...new Set([...ch.changed_parts, "aliases"])] });
  for (const f of fs) log(f.severity, f.detail);
}

async function setUnit(unitKey: string, patch: Record<string, unknown>) {
  if (dry) return;
  await db.update("qa_units", `unit_key=eq.${encodeURIComponent(unitKey)}`, { ...patch, updated_at: now() });
}

async function applyUnit() {
  const summary = read("unit.summary.json");
  if (!summary) throw new Error(`no unit.summary.json in ${dir}`);
  const text = read("text.json"), review = read("review.json"), geo = read("geo.json"), al = read("aliases.json");
  const patchFile = read("patch.json");
  const seed = (await db.select<Seed & { status: string }>("qa_units", `select=unit_key,qid,name,city,country,source,priority,hits,status&unit_key=eq.${encodeURIComponent(summary.unit_key)}`))[0];
  if (!seed) throw new Error(`qa_units has no ${summary.unit_key}`);
  if (seed.status !== "queued" && !rest.includes("--again")) { log(`skip: ${seed.unit_key} is ${seed.status}`); return; }
  if (!seed.qid && summary.qid) seed.qid = summary.qid;

  const pilotVerdict = String(summary.verdict ?? "");
  const findings: F[] = [];
  const hold = async (verdict: "REVIEW" | "REGENERATE", why: string) => {
    log(`HOLD ${verdict}: ${why}`);
    await setUnit(seed.unit_key, { status: "review", verdict, qid: seed.qid ?? null, wave: WAVE, summary: { phase2: "held", reason: why, pilot: pilotVerdict } });
    if (!dry) await db.insert("qa_findings", [{ unit_key: seed.unit_key, check: "consistency", severity: "hard", level: null, detail: `Phase 2 held (${verdict}): ${why}`, applied: false }]);
  };
  if (!pilotVerdict.startsWith("FIXED")) return hold(pilotVerdict.startsWith("REGENERATE") ? "REGENERATE" : "REVIEW", `pilot verdict ${pilotVerdict}; nothing written`);
  if (!review || review.confirm !== true) return hold("REVIEW", "reviewer did not confirm the pilot result");
  const textOnly = /text only/i.test(pilotVerdict);

  if (!dry) await setUnit(seed.unit_key, { status: "claimed", claimed_by: `phase2-${process.pid}`, claimed_at: now(), attempts: 1 });
  const unit: Unit = await buildUnit(seed);
  // A misfiled seed city (Plitvice under "mtirala georgia"): the rows are still found by the seed key,
  // but aliases, classifications and the maps query use the corrected city from unit.summary.json.
  if (summary.city_fix?.city) { unit.city = summary.city_fix.city; unit.country = summary.city_fix.country ?? unit.country; log(`city fix: ${seed.city} → ${unit.city}`); }
  if (!unit.enRows.length) return hold("REVIEW", "no EN editors rows found for the unit now");
  // Row-level backup (qa_backup_table() is refused: service_role has no CREATE on schema public).
  // Every row this unit may overwrite is snapshotted to a file in the repo and into qa_findings first.
  {
    const ids = unit.enRows.map((r) => r.id);
    const dupNames = (() => { const d = text?.duplicate_choice; return d ? [d.lose, d.duplicate, ...(Array.isArray(d.others) ? d.others : [])].filter((x) => typeof x === "string").map(parseKey).filter(Boolean) as Array<{ name: string; city: string }> : []; })();
    const guides = await db.select<any>("cached_guides", `select=*&id=${inList(ids)}`);
    for (const k of dupNames) guides.push(...(await db.select<any>("cached_guides", `select=*&language=eq.en&interest=eq.editors&name_normalized=eq.${encodeURIComponent(k.name)}&city_normalized=eq.${encodeURIComponent(k.city)}`)));
    const listIds = [...new Set([unit.enrichment?.listId, ...unit.listItems.map((l) => l.listId)].filter(Boolean) as string[])];
    const lists = listIds.length ? await db.select<any>("cached_attractions", `select=*&id=${inList(listIds)}`) : [];
    const snap = { unit_key: seed.unit_key, taken_at: now(), cached_guides: guides, cached_attractions: lists, attraction_coords: unit.coords ? [unit.coords] : [] };
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const bdir = join("tools/content-qa/pilot/backups");
    mkdirSync(bdir, { recursive: true });
    const bfile = join(bdir, `${seed.unit_key.replace(/[^a-z0-9]+/gi, "_")}.${dry ? "dry." : ""}json`);
    writeFileSync(bfile, JSON.stringify(snap));
    if (!dry) await db.insert("qa_findings", [{ unit_key: seed.unit_key, check: "consistency", severity: "info", level: null, detail: `row-level backup before Phase 2 writes: ${guides.length} cached_guides, ${lists.length} cached_attractions rows (file ${bfile}); restore = upsert these rows`, before: JSON.stringify(snap), applied: false }]);
    log(`backup: ${guides.length} guide rows, ${lists.length} list rows → ${bfile}`);
  }
  // Rule 6 + safety: rows edited after the pilot audit (by the app, the factory or a person) → re-audit, not overwrite.
  const changedSince = unit.enRows.filter((r) => r.updated_at > PILOT_AUDIT_START);
  if (changedSince.length) return hold("REVIEW", `EN row(s) changed after the pilot audit: ${changedSince.map((r) => `${r.name_normalized}|${r.city_normalized} @${r.updated_at}`).join(", ")}`);

  // ── 1. text ────────────────────────────────────────────────────────────────
  const patch = patchFile ?? text?.patch ?? null;
  let payload: GuidePayload = unit.enPayload;
  const md5Before = unit.enPayloadMd5;
  const parts = new Set<string>();
  let textLevel = 0;
  if (patch && typeof patch === "object") {
    const merged = { ...unit.enPayload, ...patch } as GuidePayload;
    const normalized = normalizeGuidePayload(merged) as GuidePayload;
    const g1 = gate1Guide(normalized, unit.name);
    if (g1.hard.length) return hold("REVIEW", `gate1 failed on the pilot patch: ${g1.hard.join("; ")}`);
    for (const k of ["title", "script", "key_facts", "look_for", "tips"] as const) if (JSON.stringify((normalized as any)[k]) !== JSON.stringify((unit.enPayload as any)[k])) parts.add(k);
    payload = normalized;
    const keys = unit.enRows.map((r) => ({ name_normalized: r.name_normalized, city_normalized: r.city_normalized }));
    // Duplicate guide: the losing keys get the winning payload (ALIASES §2). Existing EN editors rows only.
    const dup = text?.duplicate_choice;
    const losing: string[] = dup ? [dup.lose, dup.duplicate, ...(Array.isArray(dup.others) ? dup.others : [])].filter((x) => typeof x === "string") : [];
    const dupKeys: Array<{ name_normalized: string; city_normalized: string }> = [];
    for (const l of losing) {
      const k = parseKey(l);
      if (!k) continue;
      if (k.city === "" && unit.homonymNote) { findings.push({ check: "consistency", severity: "soft", level: null, detail: `duplicate key ${l} not merged: bare '' key of a homonym name (held for Beka)`, applied: false }); continue; }
      if (k.name === normalizeName("valley of the kings")) { findings.push({ check: "consistency", severity: "soft", level: null, detail: `duplicate key ${l} not merged: homonym name (Luxor / Qonggyai) — held for Beka`, applied: false }); continue; }
      const have = await db.select<{ id: string; name_normalized: string; city_normalized: string; updated_at: string }>("cached_guides", `select=id,name_normalized,city_normalized,updated_at&language=eq.en&interest=eq.editors&name_normalized=eq.${encodeURIComponent(k.name)}&city_normalized=eq.${encodeURIComponent(k.city)}`);
      if (!have.length) { findings.push({ check: "consistency", severity: "info", level: null, detail: `duplicate key ${l}: no EN editors row exists now; nothing to merge`, applied: false }); continue; }
      if (keys.some((x) => x.name_normalized === k.name && x.city_normalized === k.city)) continue;
      dupKeys.push({ name_normalized: k.name, city_normalized: k.city });
    }
    log(`text: ${[...parts].join(",")} → ${keys.length} unit key(s) + ${dupKeys.length} duplicate key(s)`);
    if (!dry) {
      const t = now();
      await db.upsert("cached_guides", [...keys, ...dupKeys].map((k) => ({ ...k, language: "en", interest: "editors", payload, updated_at: t })), "name_normalized,city_normalized,language,interest");
    }
    for (const f of (text?.findings ?? []) as any[]) {
      const changed = (f.before ?? "") !== (f.after ?? "") || (f.level ?? 0) > 0;
      const check = ["identity", "facts", "style", "look_for", "tips", "hours", "coords", "photos", "aliases", "consistency"].includes(f.check) ? f.check : "consistency";
      if (changed && f.level != null) textLevel = Math.max(textLevel, Number(f.level));
      findings.push({ check, severity: ["hard", "soft", "info"].includes(f.severity) ? f.severity : "soft", level: f.level ?? null, detail: `${f.check !== check ? `[${f.check}] ` : ""}${f.detail ?? ""}`.slice(0, 4000), before: f.before || null, after: f.after || null, evidence_url: f.evidence_url || null, quote: f.quote || null, model: f.model ?? null, applied: changed });
    }
    if (dupKeys.length) { textLevel = Math.max(textLevel, 2); findings.push({ check: "consistency", severity: "soft", level: 2, detail: `duplicate guide merged: ${dupKeys.map((k) => `${k.name_normalized}|${k.city_normalized}`).join(", ")} now carry the audited payload`, applied: true }); }
  }

  // ── 2. about (outside_desc / insider_desc of the EN enrichment item) ───────
  const desc = text?.desc_patch;
  if (desc && desc.apply !== false && (desc.outside_desc || desc.insider_desc)) {
    const e = unit.enrichment;
    if (!e) findings.push({ check: "consistency", severity: "soft", level: null, detail: "desc_patch not applied: the unit has no EN enrichment list item", applied: false });
    else {
      const row = (await db.select<{ id: string; payload: any; updated_at: string }>("cached_attractions", `select=id,payload,updated_at&id=eq.${e.listId}`))[0];
      const item = row?.payload?.attractions?.[e.index];
      if (!item || normalizeName(item.name ?? "") !== normalizeName(e.item.name ?? "")) findings.push({ check: "consistency", severity: "soft", level: null, detail: "desc_patch not applied: enrichment item moved since assembly", applied: false });
      else {
        const before = { outside_desc: item.outside_desc, insider_desc: item.insider_desc };
        if (desc.outside_desc) item.outside_desc = desc.outside_desc;
        if (desc.insider_desc) item.insider_desc = desc.insider_desc;
        if (!dry) await db.update("cached_attractions", `id=eq.${row.id}`, { payload: row.payload });
        parts.add("about"); textLevel = Math.max(textLevel, 2);
        const translatedLists = new Set(unit.listItems.filter((li) => li.language !== "en").map((li) => li.listId)).size;
        findings.push({ check: "consistency", severity: "soft", level: 2, detail: `about: outside_desc/insider_desc replaced in the EN enrichment item (${e.query}); ${translatedLists} translated list(s) still carry the old text — listed for Beka`, before: JSON.stringify(before).slice(0, 2000), after: JSON.stringify({ outside_desc: desc.outside_desc, insider_desc: desc.insider_desc }).slice(0, 2000), applied: true });
      }
    }
  }

  // ── 3. aliases (curated list from the pilot; guide alias keys carry the NEW payload) ──
  let acceptedAliases: AliasRecord[] = [];
  if (al && Array.isArray(al.accepted)) {
    const all = curatedAliases(al);
    acceptedAliases = all.filter((a) => a.accepted);
    unit.aliases = all;
    if (!dry) {
      const fs = await writeAliases({ ...unit, enPayload: payload }, all);
      for (const f of fs) findings.push({ check: "aliases", severity: f.severity, level: f.applied ? 1 : null, detail: f.detail, applied: !!f.applied });
    }
    if (acceptedAliases.length) parts.add("aliases");
    log(`aliases: ${acceptedAliases.length} accepted, ${all.length - acceptedAliases.length} rejected`);
  }

  // ── 4. coords ──────────────────────────────────────────────────────────────
  let coordsAfter: { lat: number; lng: number } | null = null;
  let seoLevel = textLevel;
  const c = geo?.coords;
  if (!textOnly && c?.action === "filled" && c.after && (c.sourcesAgreeing?.length ?? 0) >= 2 && !unit.homonymNote) {
    coordsAfter = { lat: Number(c.after.lat), lng: Number(c.after.lng) };
    const nameKey = unit.name.trim().toLowerCase();
    const existing = await db.select<{ name_key: string }>("attraction_coords", `select=name_key&name_key=eq.${encodeURIComponent(nameKey)}`);
    if (!existing.length && !dry) await db.insertIgnore("attraction_coords", [{ name_key: nameKey, lat: coordsAfter.lat, lng: coordsAfter.lng, source: "qa:wikidata+osm", confidence: "confirmed_2_sources" }], "name_key");
    // Items of this unit without a pin, in every language (coordinates are language-neutral).
    const byList = new Map<string, number[]>();
    for (const li of unit.listItems) if ((li.item as any).lat == null || (li.item as any).lng == null) byList.set(li.listId, [...(byList.get(li.listId) ?? []), li.index]);
    let patched = 0;
    for (const [listId, idx] of byList) {
      const row = (await db.select<{ id: string; payload: any }>("cached_attractions", `select=id,payload&id=eq.${listId}`))[0];
      if (!row) continue;
      for (const i of idx) { const it = row.payload?.attractions?.[i]; if (it && it.lat == null) { it.lat = coordsAfter.lat; it.lng = coordsAfter.lng; patched++; } }
      if (!dry) await db.update("cached_attractions", `id=eq.${listId}`, { payload: row.payload });
    }
    parts.add("coords"); seoLevel = Math.max(seoLevel, 1);
    findings.push({ check: "coords", severity: "soft", level: 1, detail: `pin filled from ${c.sourcesAgreeing.join("+")} (${coordsAfter.lat}, ${coordsAfter.lng}); attraction_coords ${existing.length ? "already had a row (kept)" : "row inserted"}; ${patched} list item(s) in ${byList.size} list(s) patched`, after: JSON.stringify(coordsAfter), applied: true });
    log(`coords: filled, ${patched} list items`);
  } else if (c?.action && c.action !== "kept" && c.action !== "filled") {
    findings.push({ check: "coords", severity: "soft", level: null, detail: `coords action ${c.action} not applied in Phase 2 (held)`, applied: false });
  }

  // ── 5. photos ──────────────────────────────────────────────────────────────
  findings.push({ check: "photos", severity: "hard", level: null, detail: "photo writes held: AZURE_SAS expired 2026-11-27 (PUT 403); final slide lists stay in pilot/results photos.json", applied: false });

  // ── 6. bookkeeping ─────────────────────────────────────────────────────────
  const applied = findings.some((f) => f.applied);
  const verdict = applied ? "FIXED" : "PASS";
  const translationsHeld = textLevel >= 2 && unit.translatedRows.length > 0;
  if (translationsHeld) findings.push({ check: "consistency", severity: "hard", level: null, detail: `translations held: ${unit.translatedRows.length} row(s) (${[...new Set(unit.translatedRows.map((r) => r.language))].join(",")}) repeat the old English; deletion waits for the translation path check (one paid Gemini call, Beka)`, applied: false });
  if (unit.otherInterestRows.length && textLevel >= 2) findings.push({ check: "consistency", severity: "soft", level: null, detail: `${unit.otherInterestRows.length} EN row(s) with other interests repeat the old text (not deleted: regenerating is paid)`, applied: false });
  if (dry) { log(JSON.stringify({ verdict, textLevel, seoLevel, parts: [...parts], findings: findings.length, translationsHeld }, null, 1)); return; }

  await db.insert("qa_findings", findings.map((f) => ({ unit_key: seed.unit_key, check: f.check, severity: f.severity, level: f.level, detail: f.detail, before: f.before ?? null, after: f.after ?? null, evidence_url: f.evidence_url ?? null, quote: f.quote ?? null, model: f.model ?? null, applied: f.applied })));
  if (applied) {
    const textParts = [...parts].filter((p) => ["title", "script", "key_facts", "look_for", "tips", "about", "aliases"].includes(p));
    await db.insert("qa_changes", [{
      unit_key: seed.unit_key, qid: unit.qid, name: unit.name, city: unit.city ?? "", wave: WAVE,
      severity: textLevel, seo_severity: Math.max(seoLevel, textLevel), changed_parts: [...parts],
      en_payload_md5_before: md5Before, en_payload_md5_after: payloadMd5(payload),
      coords_before: unit.coords ? { lat: unit.coords.lat, lng: unit.coords.lng } : null, coords_after: coordsAfter,
      translations_action: textLevel >= 2 ? (unit.translatedRows.length ? "held_for_beka" : "not_needed") : unit.translatedRows.length ? "kept" : "not_needed",
      translations_deleted: [],
      aliases: acceptedAliases.map((a) => ({ alias: a.alias, language: a.language })),
      explore_pages: [],
      maps_query: unit.city ? `${unit.name}, ${unit.city}` : unit.name,
      seo_action: textParts.length ? "regenerate_page" : parts.has("coords") ? "update_geo" : "update_photo",
    }]);
  }
  await setUnit(seed.unit_key, { status: "done", verdict, qid: unit.qid, text_level: textLevel, seo_level: Math.max(seoLevel, textLevel), wave: WAVE, audited_at: now(), claimed_by: null, summary: { phase2: "applied", parts: [...parts], translations: translationsHeld ? "held_for_beka" : "n/a", photos: "held (SAS expired)", pilot: pilotVerdict } });
  log(`${verdict} L${textLevel}/${Math.max(seoLevel, textLevel)} ${unit.name} (${unit.city}) · parts ${[...parts].join(",")} · ${findings.length} findings`);
}

/** Live checks for keys that are now guaranteed cache HITs (PROMPT Phase 2). Reads the DB first and only
 *  calls /api/guide for an EN editors row that exists with a script — a miss would be a paid generation. */
async function verify() {
  const summary = read("unit.summary.json");
  const ch = (await db.select<{ en_payload_md5_after: string }>("qa_changes", `select=en_payload_md5_after&unit_key=eq.${encodeURIComponent(summary.unit_key)}&order=changed_at.desc&limit=1`))[0];
  if (!ch) { log("no qa_changes row; nothing to verify"); return; }
  const [name, city] = summary.unit_key.split("|");
  const rows = await db.select<{ name_normalized: string; city_normalized: string; payload: any }>("cached_guides", `select=name_normalized,city_normalized,payload&language=eq.en&interest=eq.editors&name_normalized=eq.${encodeURIComponent(name)}&city_normalized=eq.${encodeURIComponent(city)}`);
  const row = rows[0];
  if (!row?.payload?.script) { log("row missing or empty — NOT calling /api/guide (would be a paid miss)"); return; }
  const res = await fetch("https://lokali.travel/api/guide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: row.name_normalized, city: row.city_normalized, language: "en", interest: "editors" }) });
  const body: any = await res.json().catch(() => null);
  const ok = res.headers.get("x-cache") === "HIT" && body?.script === row.payload.script;
  log(JSON.stringify({ key: `${name}|${city}`, status: res.status, xCache: res.headers.get("x-cache"), sameScript: body?.script === row.payload.script, ok }));
}

async function hoursBlank() {
  const key = dir, reason = rest[0] ?? "wrong Google match";
  const row = (await db.select<any>("cached_place_details", `select=*&cache_key=eq.${encodeURIComponent(key)}`))[0];
  if (!row) { log("no such place-details row"); return; }
  log(JSON.stringify({ cache_key: row.cache_key, name: row.name, city: row.city, business_status: row.business_status, formatted_address: row.formatted_address, not_found: row.not_found }));
  if (dry) return;
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync("tools/content-qa/pilot/backups", { recursive: true });
  writeFileSync(join("tools/content-qa/pilot/backups", `place_details_${key.replace(/[^\p{L}\p{N}]+/gu, "_")}.json`), JSON.stringify(row));
  await db.update("cached_place_details", `cache_key=eq.${encodeURIComponent(key)}`, { not_found: true, business_status: null, opening_periods: null, weekday_text: null, place_id: null, formatted_address: null, website: null, lat: null, lng: null, updated_at: new Date().toISOString() });
  log(`blanked: ${reason}`);
}

if (cmd === "backup") await backup();
else if (cmd === "unit") await applyUnit();
else if (cmd === "verify") await verify();
else if (cmd === "aliases") await aliasesOnly();
else if (cmd === "hours-blank") await hoursBlank();
else log("commands: backup | unit <results-dir> [--dry] | verify <results-dir> | hours-blank <cache_key> <reason>");
void inList; void selectAll;
