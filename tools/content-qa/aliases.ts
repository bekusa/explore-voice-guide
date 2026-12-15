/**
 * aliases.ts — every name of the place, and making the app find it by all of them.
 *
 * Sources (all free): Wikidata labels + aliases, Wikipedia title + redirects, form variants,
 * names already in our DB, what users typed (name_resolution_logs). AI is a JUDGE and a
 * gap-filler, never the source of truth: an alias is written to app tables only when a non-AI
 * check ties it to the same QID (see prompt ALIASES "Where AI fits").
 *
 * Writes (free): qa_aliases, target_guide_aliases, cached_classifications (insert-only, collisions
 * → REVIEW), cached_guides alias keys (never overwrite a different payload), cached_photos alias keys.
 */
import { normalizeName, normalizeLang } from "@/lib/cacheKey";
import { runClaude } from "../content-factory/transport";
import { slugify } from "../content-factory/publish";
import { QA_CONFIG } from "./config";
import { db, DRY_RUN, inList, selectAll } from "./db";
import { wdEntity, wdItemIds, wpRedirectsTo, wpSummary, sparql } from "./wiki";
import type { AliasRecord, CheckResult, Finding, Unit } from "./types";

const GENERIC = new Set(["old town", "old city", "cathedral", "castle", "fortress", "church", "mosque", "museum", "palace", "bridge", "tower", "square", "park", "garden", "beach", "market", "bazaar", "monastery", "temple", "lighthouse", "harbour", "harbor", "port", "lake", "river", "waterfall", "mountain", "national park", "city hall", "town hall", "main square", "central park", "botanical garden", "zoo", "aquarium", "opera house", "theatre", "theater", "library", "university", "stadium", "grand bazaar", "sulphur baths", "baths"]);
const TYPE_WORDS = new Set(["the", "church", "cathedral", "basilica", "mosque", "temple", "monastery", "abbey", "chapel", "synagogue", "castle", "fortress", "fort", "citadel", "palace", "museum", "gallery", "bridge", "tower", "square", "park", "garden", "gardens", "beach", "market", "bazaar", "lighthouse", "harbour", "harbor", "port", "lake", "river", "falls", "waterfall", "mountain", "mount", "hill", "island", "cave", "canyon", "valley", "national", "monument", "memorial", "ruins", "site", "complex", "hall", "house", "villa", "zoo", "aquarium", "theatre", "theater", "opera", "stadium", "station", "street", "avenue", "road", "gate", "wall", "walls", "old", "town", "city", "of", "and", "de", "la", "le", "del", "della", "di", "da", "du", "des", "san", "santa", "saint", "st"]);

const stripThe = (s: string) => s.replace(/^the\s+/i, "");
const properWords = (s: string) => normalizeName(stripThe(s)).split(/[^\p{L}\p{N}]+/u).filter((w) => w && !TYPE_WORDS.has(w));

/** Collect candidate aliases from every free source. */
export async function collectAliases(unit: Unit): Promise<AliasRecord[]> {
  const out = new Map<string, AliasRecord>();
  const add = (alias: string, language: string | null, source: string) => {
    const a = alias.trim();
    // Wikipedia disambiguation-style titles ("Duomo (Florence)") are not names people type.
    if (!a || /[()]/.test(a)) return;
    const n = normalizeName(a);
    if (!n || out.has(n)) return;
    out.set(n, { alias: a, aliasNormalized: n, language, source, accepted: false, ambiguous: false, reason: null });
  };
  const canonN = normalizeName(unit.name);

  // Wikidata labels and aliases in the chosen languages (+ local language from sitelinks).
  if (unit.qid) {
    const e = await wdEntity(unit.qid);
    if (e) {
      const langs = new Set<string>(QA_CONFIG.aliases.languages);
      if (QA_CONFIG.aliases.includeLocalLanguage) for (const site of Object.keys(e.sitelinks)) if (site.endsWith("wiki") && site.length <= 7) langs.add(site.replace(/wiki$/, ""));
      for (const l of langs) {
        if (e.labels[l]) add(e.labels[l], l, "wikidata_label");
        for (const a of e.aliases[l] ?? []) add(a, l, "wikidata_alias");
      }
      if (e.sitelinks.enwiki) {
        add(e.sitelinks.enwiki, "en", "wp_title");
        for (const r of (await wpRedirectsTo("en", e.sitelinks.enwiki)).slice(0, 40)) add(r, "en", "wp_redirect");
      }
    }
  }
  // Form variants of the canonical name.
  const base = stripThe(unit.name);
  if (base !== unit.name) add(base, "en", "form_variant");
  const words = base.split(/\s+/);
  // Drop the type word only when what is left still reads as a name ("Metekhi Church" → "Metekhi"),
  // not a truncated phrase ("Kazbegi National Park" → "Kazbegi National").
  if (words.length >= 2 && TYPE_WORDS.has(words[words.length - 1].toLowerCase()) && !/^(national|state|royal|grand|great|old|new|upper|lower|north|south|east|west|central|historic|archaeological|botanical|city|municipal)$/i.test(words[words.length - 2])) add(words.slice(0, -1).join(" "), "en", "form_variant");
  if (unit.city) add(`${base}, ${unit.city}`, "en", "form_variant");
  // Names already in our database.
  for (const n of unit.names) if (n !== canonN) add(n, null, "db_key");
  for (const li of unit.listItems) { if (li.item.name) add(li.item.name, li.language, "db_list"); if (li.item.name_en) add(li.item.name_en, "en", "db_list"); }
  for (const c of unit.classifications) if (c.query_normalized !== canonN) add(c.query_normalized, null, "db_classification");
  // What users typed and the resolver mapped to this place.
  // Match resolved_to by normalizeName against every English name we already hold for the place
  // (pilot 2026-12-14: exact-string match dropped "İstiklal Avenue" logs for "Istiklal Avenue").
  // The table is small (hundreds of rows), so it is read once per process and filtered here.
  const targets = new Set([unit.name, unit.wiki.enTitle ?? "", ...unit.names, ...[...out.values()].filter((a) => a.language === "en").map((a) => a.alias)].map((n) => normalizeName(n)).filter(Boolean));
  allLogs ??= await selectAll<{ input: string; source_lang: string | null; resolved_to: string | null; resolved_by: string }>("name_resolution_logs", "select=input,source_lang,resolved_to,resolved_by");
  const logs = allLogs.filter((l) => l.resolved_to && targets.has(normalizeName(l.resolved_to)));
  for (const l of logs) add(l.input, l.source_lang, "user_log");

  out.delete(canonN);
  return [...out.values()];
}

let allLogs: Array<{ input: string; source_lang: string | null; resolved_to: string | null; resolved_by: string }> | null = null;

/** Non-AI filters, then homonym detection through Wikidata, then the AI judge. */
export async function judgeAliases(unit: Unit, cands: AliasRecord[]): Promise<{ aliases: AliasRecord[]; costUsd: number; calls: number }> {
  let costUsd = 0, calls = 0;
  const cityN = normalizeName(unit.city);
  for (const a of cands) {
    if (a.aliasNormalized.length < QA_CONFIG.aliases.minLength) { a.reason = "too short"; continue; }
    if (a.aliasNormalized === cityN) { a.reason = "equals city"; continue; }
    if (GENERIC.has(a.aliasNormalized) || properWords(a.alias).length === 0) { a.ambiguous = true; a.reason = "generic type words only"; }
  }
  // Homonyms: does another real place carry this label/alias? One SPARQL for all English-script candidates.
  // Latin script incl. diacritics ("Düden Şelalesi" was skipped by the old ASCII-only filter), each
  // label in its own language tag (+@en), in chunks so the SPARQL stays small.
  const latin = cands.filter((a) => !a.reason && /^[\p{Script=Latin}0-9 ,.'’-]+$/u.test(a.alias));
  if (latin.length && unit.qid) {
    const rows: Array<{ name: string; item: string }> = [];
    for (let i = 0; i < latin.length; i += 60) {
      const values = latin.slice(i, i + 60).flatMap((a) => { const esc = a.alias.replace(/"/g, '\\"'); const langs = new Set(["en", (a.language ?? "en").replace(/[^a-z-]/g, "") || "en"]); return [...langs].map((l) => `"${esc}"@${l}`); }).join(" ");
      rows.push(...(await sparql<{ name: string; item: string }>(
        `SELECT ?name ?item WHERE { VALUES ?name { ${values} } ?item rdfs:label|skos:altLabel ?name . ?item wdt:P625 ?c . FILTER(?item != wd:${unit.qid}) } LIMIT 500`,
      )));
    }
    const taken = new Set(rows.map((r) => normalizeName(r.name)));
    for (const a of latin) if (taken.has(a.aliasNormalized)) { a.ambiguous = true; a.reason = (a.reason ? a.reason + "; " : "") + "also names another place"; }
  }
  // AI judge: same item? not a part/parent/other place? Haiku first, Sonnet on reject/unsure.
  const toJudge = cands.filter((a) => !a.reason || a.ambiguous);
  if (toJudge.length) {
    const system = "You judge whether each candidate name refers to EXACTLY the same place as the reference (same Wikidata item): not a part of it, not its parent complex, district or city (reference.parent_or_location_items_NOT_aliases lists them in several languages — any form of those names is same_place=false), not a namesake elsewhere, not a restaurant/shop/venue inside it, not a person it is named after (a bare surname like 'Eiffel'), and not a mere description ('300-metre tower', 'Landmark of Paris') — all of those are same_place=false. " +
      "Also set ambiguous=true when a traveller typing this name alone could plausibly mean ANOTHER real place: generic dedications or descriptions shared by many sites (e.g. 'Church of Saint Sophia', 'Great Church', 'Old Town', 'Grand Mosque', a translated 'Saint Sophia Cathedral'), and in ANY language or script a city name plus a type word or a bare descriptive phrase ('Tbilisi Fortress', 'Тбилисская крепость', 'თბილისის ციხე', 'Lower fortress', 'Tbilisi baths'), or a name that is the main name of a different well-known place, or a name a traveller could reasonably mean for one of reference.other_places_in_app_with_similar_names (e.g. a translated 'Pergamon Museum' that equally reads as a museum in Bergama). A name that only this place is known by is not ambiguous. Answer strictly in JSON.";
    const user = JSON.stringify({ reference: { qid: unit.qid, name: unit.name, city: unit.city, description: unit.wiki.description, enTitle: unit.wiki.enTitle }, candidates: toJudge.map((a) => ({ alias: a.alias, language: a.language, source: a.source })) });
    const schema = { type: "object", properties: { verdicts: { type: "array", items: { type: "object", properties: { alias: { type: "string" }, same_place: { type: "boolean" }, confidence: { type: "number" }, ambiguous: { type: "boolean" }, reason: { type: "string" } }, required: ["alias", "same_place", "confidence", "ambiguous"] } } }, required: ["verdicts"] };
    // Batches of 25: one call with 100+ candidates ran out of turns/budget and returned no verdicts
    // at all (pilot 2026-12-14, Hagia Sophia: 137 × "no verdict").
    // Namesakes already in our app (pilot: "Bergama Müzesi"/"Pergamum Museum" were accepted bare for
    // Berlin's Pergamon Museum while "Pergamon Acropolis, Bergama" exists): give the judge the other
    // places whose names share this place's distinctive words.
    const distinct = properWords(unit.name).filter((w) => w.length >= 5).slice(0, 2);
    const namesakes: string[] = [];
    const namesakeNames = new Set<string>();
    for (const w of distinct) {
      const rows = await db.select<{ name: string; city: string; unit_key: string }>("qa_units", `select=name,city,unit_key&or=(name.ilike.*${encodeURIComponent(w)}*,unit_key.ilike.*${encodeURIComponent(w)}*)&unit_key=neq.${encodeURIComponent(unit.unitKey)}&limit=20`).catch(() => []);
      // Both the display name and the KEY name ("louvre|" is the museum's key while its title is
      // "Louvre Museum"): a bare "Louvre" for the palace must count as another unit's name.
      for (const r of rows) { namesakes.push(r.city ? `${r.name} (${r.city})` : r.name); namesakeNames.add(normalizeName(stripThe(r.name))); namesakeNames.add(r.unit_key.split("|")[0]); }
    }
    // Deterministic: an alias that IS another unit's name (e.g. "Valley of the Kings" for both Luxor and
    // Qonggyai County) is ambiguous whatever the judge says.
    for (const a of toJudge) if (namesakeNames.has(normalizeName(stripThe(a.alias)))) { a.ambiguous = true; a.reason = (a.reason ? a.reason + "; " : "") + "same name as another place in the app"; }
    // Parent / location items (P361 part of, P131 located in, P276 location) with their labels in
    // several languages (pilot: "Hradschin", "Hradcany" — the Hradčany district — passed for Prague Castle).
    const parents: string[] = [];
    if (unit.qid) {
      const self = await wdEntity(unit.qid).catch(() => null);
      const ids = self ? [...new Set(["P361", "P131", "P276"].flatMap((p) => wdItemIds(self, p)))].slice(0, 4) : [];
      for (const id of ids) {
        const pe = await wdEntity(id).catch(() => null);
        if (pe) parents.push([...new Set(["en", "de", "es", "fr", "ru", "el", "tr", "ka"].map((l) => pe.labels[l]).filter(Boolean))].join(" / "));
      }
    }
    const ref = { qid: unit.qid, name: unit.name, city: unit.city, description: unit.wiki.description, enTitle: unit.wiki.enTitle, other_places_in_app_with_similar_names: [...new Set(namesakes)].slice(0, 15), parent_or_location_items_NOT_aliases: parents };
    const judgeBatch = async (model: string, batch: AliasRecord[]) => {
      const r = await runClaude({ system, user: JSON.stringify({ reference: ref, candidates: batch.map((a) => ({ alias: a.alias, language: a.language, source: a.source })) }), model, jsonSchema: schema, maxBudgetUsd: QA_CONFIG.maxBudgetPerCallUsd, noCache: true, timeoutMs: 180_000 });
      costUsd += r.costUsd; calls++;
      const v = (r.structured as any)?.verdicts;
      if (!Array.isArray(v)) console.error(`alias judge ${model}: no structured verdicts for a batch of ${batch.length} (${(r as any).error ?? (r as any).errorKind ?? "unknown"})`);
      return Array.isArray(v) ? v : [];
    };
    const judge = async (model: string, list: AliasRecord[] = toJudge) => { const out: any[] = []; for (let i = 0; i < list.length; i += 25) out.push(...(await judgeBatch(model, list.slice(i, i + 25)))); return out; };
    void user;
    const first: any[] = await judge(QA_CONFIG.aliases.judgeModel);
    const byAlias = new Map(first.map((v) => [normalizeName(v.alias), v]));
    const unsure = toJudge.filter((a) => { const v = byAlias.get(a.aliasNormalized); return !v || !v.same_place || v.confidence < 0.8; });
    if (unsure.length) {
      const second: any[] = await judge(QA_CONFIG.aliases.judgeSecondOpinion, unsure);
      for (const v of second) byAlias.set(normalizeName(v.alias), v);
    }
    for (const a of toJudge) {
      const v = byAlias.get(a.aliasNormalized);
      if (v?.same_place && v.confidence >= 0.8) { a.accepted = true; a.reason = a.reason ?? null; if (v.ambiguous) { a.ambiguous = true; a.reason = `ambiguous (city-qualified only): ${v.reason ?? ""}`.slice(0, 200); } }
      else { a.accepted = false; const unsure = !!v?.same_place && v.confidence >= 0.6; a.reason = `${unsure ? "UNSURE " + v.confidence.toFixed(2) + " — curator to tie via local wiki: " : "judge: "}${v?.reason ?? "no verdict"}`; }
    }
  }
  // Non-AI tie for anything the judge accepted that did not come from Wikidata/our DB: the alias must
  // resolve (title or redirect) to the QID's article in its language, else it stays a proposal.
  for (const a of cands.filter((c) => c.accepted && ["user_log", "ai_proposal", "form_variant"].includes(c.source) && c.language)) {
    const lang = a.language!.split("-")[0];
    const s = await wpSummary(lang, a.alias).catch(() => null);
    if (!(s?.wikibase_item === unit.qid)) {
      // Form variants of our own canonical name are inherently tied; others need the check.
      if (a.source !== "form_variant") { a.accepted = false; a.reason = `not tied to ${unit.qid} on ${lang}.wikipedia`; }
    }
  }
  return { aliases: cands, costUsd, calls };
}

/** Write accepted aliases so the app finds the place by them. Returns findings for the report. */
export async function writeAliases(unit: Unit, aliases: AliasRecord[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  const accepted = aliases.filter((a) => a.accepted);
  const now = new Date().toISOString();
  const cityN = normalizeName(unit.city);

  // 1. Records.
  await db.upsert("qa_aliases", aliases.map((a) => ({ unit_key: unit.unitKey, qid: unit.qid, alias: a.alias, alias_normalized: a.aliasNormalized, language: a.language, source: a.source, accepted: a.accepted, ambiguous: a.ambiguous, reason: a.reason })), "unit_key,alias_normalized");
  if (unit.qid) await db.insertIgnore("target_guide_aliases", accepted.filter((a) => !a.ambiguous).map((a) => ({ qid: unit.qid, alias: a.alias, alias_normalized: a.aliasNormalized })), "qid,alias_normalized");

  // 2. Search: cached_classifications, insert-only; a row pointing elsewhere is a collision → REVIEW.
  // Chunked: one in.(…) with 100+ aliases overflowed the request URL (pilot, Florence Cathedral).
  const existing: Array<{ query_normalized: string; name: string; city: string | null }> = [];
  for (let i = 0; i < accepted.length; i += 25) existing.push(...(await db.select<{ query_normalized: string; name: string; city: string | null }>("cached_classifications", `select=query_normalized,name,city&query_normalized=${inList(accepted.slice(i, i + 25).map((a) => a.aliasNormalized))}`)));
  const existingMap = new Map(existing.map((e) => [e.query_normalized, e]));
  const clsRows = [];
  for (const a of accepted) {
    const e = existingMap.get(a.aliasNormalized);
    if (e) {
      if (normalizeName(e.name) !== normalizeName(unit.name)) findings.push({ check: "aliases", severity: "soft", detail: `classification collision: "${a.alias}" → ${e.name} (${e.city ?? ""}), not ${unit.name}`, applied: false });
      continue;
    }
    // Ambiguous names are never routed bare; they get the city-qualified search form "<alias> <city>"
    // (PROMPT ALIASES §1/§3), insert-only like every classification row.
    if (a.ambiguous) {
      if (unit.city) clsRows.push({ query_normalized: normalizeName(`${a.alias} ${unit.city}`), kind: "attraction", name: unit.name, city: unit.city, country: unit.country, slug: slugify(unit.name), updated_at: now });
      continue;
    }
    clsRows.push({ query_normalized: a.aliasNormalized, kind: "attraction", name: unit.name, city: unit.city || null, country: unit.country, slug: slugify(unit.name), updated_at: now });
  }
  await db.insertIgnore("cached_classifications", clsRows, "query_normalized");

  // 3. Guide alias keys: EN payload under (alias, city) always, (alias, '') only if unambiguous.
  //    Never overwrite a row with a different payload (duplicate guide → finding).
  const latinAccepted = accepted.filter((a) => /^[a-z0-9 ,.'-]+$/.test(a.aliasNormalized));
  const keyRows = [];
  for (const a of latinAccepted) {
    if (cityN) keyRows.push({ name_normalized: a.aliasNormalized, city_normalized: cityN });
    if (!a.ambiguous) keyRows.push({ name_normalized: a.aliasNormalized, city_normalized: "" });
  }
  if (keyRows.length) {
    const names = [...new Set(keyRows.map((k) => k.name_normalized))];
    const have: Array<{ name_normalized: string; city_normalized: string; payload: unknown }> = [];
    for (let i = 0; i < names.length; i += 25) have.push(...(await db.select<{ name_normalized: string; city_normalized: string; payload: unknown }>("cached_guides", `select=name_normalized,city_normalized,payload&language=eq.en&interest=eq.editors&name_normalized=${inList(names.slice(i, i + 25))}`)));
    const haveSet = new Set(have.map((h) => `${h.name_normalized}|${h.city_normalized}`));
    // Only rows at the exact (name, city) keys we would write: "valley of the kings|luxor" is not a
    // duplicate of the Tibetan unit just because the name matches (pilot 2026-12-15).
    const wanted = new Set(keyRows.map((k) => `${k.name_normalized}|${k.city_normalized}`));
    for (const h of have) if (wanted.has(`${h.name_normalized}|${h.city_normalized}`) && JSON.stringify(h.payload) !== JSON.stringify(unit.enPayload)) findings.push({ check: "aliases", severity: "hard", detail: `duplicate guide under alias key ${h.name_normalized}|${h.city_normalized}: different payload — audit both, keep the better one (ALIASES §2)`, applied: false });
    const fresh = keyRows.filter((k) => !haveSet.has(`${k.name_normalized}|${k.city_normalized}`)).map((k) => ({ ...k, language: normalizeLang("en"), interest: "editors", payload: unit.enPayload, updated_at: now }));
    await db.insertIgnore("cached_guides", fresh, "name_normalized,city_normalized,language,interest");
    findings.push({ check: "aliases", severity: "info", detail: `aliases: ${accepted.length} accepted (${aliases.length - accepted.length} rejected); ${clsRows.length} classification rows, ${fresh.length} guide alias keys written`, applied: !DRY_RUN });
  }
  // 4. Photo alias keys are written by checks/photos.ts (it owns the final slide list).
  return findings;
}

export async function runAliases(unit: Unit): Promise<CheckResult> {
  const cands = await collectAliases(unit);
  const { aliases, costUsd, calls } = await judgeAliases(unit, cands);
  unit.aliases = aliases;
  const findings = await writeAliases(unit, aliases);
  const dups = (unit as Unit & { duplicates?: unknown[] }).duplicates ?? [];
  if (dups.length) findings.push({ check: "aliases", severity: "hard", detail: `${dups.length} EN editors row(s) under this unit's names carry a different payload (duplicate guide)`, applied: false });
  return { findings, costUsd, calls };
}
