/**
 * geo.ts — sections G (map location) and F (opening hours) of PROMPT.md. Detection only: returns
 * findings and a proposed action; nothing here writes. Writes (attraction_coords upsert, list-item
 * lat/lng patch, place-details blanking) are applied by the orchestrator after Phase 2 approval.
 *
 * Sources: Wikidata P625 (truth), the OSM element tagged wikidata=<QID> (center + bounds, Overpass),
 * the English Wikipedia summary coordinates, and Google (cached_place_details) only as a weak cross-check.
 * Two sources must agree within the size threshold before anything is filled or moved.
 */
import { normalizeName } from "@/lib/cacheKey";
import { QA_CONFIG } from "../config";
import type { CheckResult, Finding, Level, PlaceDetailsRow, Unit } from "../types";
import { claimValues, kmBetween, wdEntity, wget, wpSummary } from "../wiki";

type LL = { lat: number; lng: number };
type Bounds = { minlat: number; minlon: number; maxlat: number; maxlon: number };
type OsmHit = { center: LL; bounds: Bounds | null; tags: Record<string, string>; id: string };

async function osmWithBounds(qid: string): Promise<OsmHit[]> {
  const q = `[out:json][timeout:25];(node["wikidata"="${qid}"];way["wikidata"="${qid}"];relation["wikidata"="${qid}"];);out tags center bb;`;
  try {
    const res = await wget("https://overpass-api.de/api/interpreter", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `data=${encodeURIComponent(q)}`, signal: AbortSignal.timeout(40_000) }, 1);
    if (!res.ok) return [];
    const d: any = await res.json();
    return (d.elements ?? [])
      .map((e: any) => {
        const c = e.center ?? (e.lat != null ? { lat: e.lat, lon: e.lon } : null);
        return c ? { center: { lat: c.lat, lng: c.lon }, bounds: e.bounds ?? null, tags: e.tags ?? {}, id: `${e.type}/${e.id}` } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Fallback when Overpass is unreachable (measured 2026-12-14 from the cloud: timeouts). Nominatim
 *  (1 req/s): lookup by Wikidata P402 (OSM relation) if present, else a name search whose extratags
 *  must carry wikidata=<QID> — so the element is still tied to the QID, never matched by name alone. */
let lastNominatim = 0;
async function nominatim(url: string): Promise<any[]> {
  const wait = lastNominatim + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatim = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Lokali-content-qa/1.0 (contact@lokali.travel)" }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return (await res.json()) as any[];
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
  return [];
}
const toHit = (r: any): OsmHit => {
  const bb = (r.boundingbox ?? []).map(Number);
  return { center: { lat: Number(r.lat), lng: Number(r.lon) }, bounds: bb.length === 4 ? { minlat: bb[0], maxlat: bb[1], minlon: bb[2], maxlon: bb[3] } : null, tags: { ...(r.extratags ?? {}) }, id: `${r.osm_type}/${r.osm_id}` };
};
async function osmViaNominatim(qid: string, p402: string | null, names: string[], city: string): Promise<OsmHit[]> {
  if (p402) {
    const r = await nominatim(`https://nominatim.openstreetmap.org/lookup?osm_ids=R${p402}&format=json&extratags=1`);
    if (r.length) return r.map(toHit);
  }
  for (const n of names.slice(0, 3)) {
    const r = await nominatim(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(city ? `${n}, ${city}` : n)}&format=json&limit=10&extratags=1`);
    const hit = r.filter((x) => x.extratags?.wikidata === qid);
    if (hit.length) return hit.map(toHit);
  }
  return [];
}

const inBounds = (p: LL, b: Bounds | null, padKm: number) => {
  if (!b) return false;
  const padLat = padKm / 111, padLng = padKm / (111 * Math.max(0.1, Math.cos((p.lat * Math.PI) / 180)));
  return p.lat >= b.minlat - padLat && p.lat <= b.maxlat + padLat && p.lng >= b.minlon - padLng && p.lng <= b.maxlon + padLng;
};

export type GeoResult = CheckResult & {
  coords: { before: LL | null; after: LL | null; sources: Record<string, LL | null>; sourcesAgreeing: string[]; movedKm: number; level: Level; action: "kept" | "filled" | "moved" | "review"; thresholdM: number; osmBoundsUsed: boolean; listItemsOff: Array<{ listId: string; language: string; index: number; km: number }> };
  hours: { rows: number; wrong: Array<{ cache_key: string; reasons: string[] }>; ok: string[]; osmOpeningHours: string | null };
  mapsQuery: string;
};

const TYPE_WORDS = /\b(hotel|hostel|inn|motel|resort|apartments?|cafe|café|coffee|restaurant|bar|pub|bistro|shop|store|boutique|souvenir|market|pharmacy|bank|parking|tour|tours|travel|agency|rent|rental|taxi)\b/i;

function nameSim(a: string, b: string): number {
  const ta = new Set(normalizeName(a).split(/\s+/).filter((w) => w.length > 2));
  const tb = new Set(normalizeName(b).split(/\s+/).filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return 0;
  let n = 0;
  for (const w of ta) if (tb.has(w)) n++;
  return n / Math.min(ta.size, tb.size);
}

export async function runGeo(u: Unit): Promise<GeoResult> {
  const findings: Finding[] = [];
  const T = QA_CONFIG.coords.thresholdM[u.sizeClass] / 1000; // km
  const enrichLL = u.enrichment?.item && (u.enrichment.item as any).lat != null ? { lat: Number((u.enrichment.item as any).lat), lng: Number((u.enrichment.item as any).lng) } : null;
  const before: LL | null = u.coords ? { lat: Number(u.coords.lat), lng: Number(u.coords.lng) } : enrichLL;

  const ent = u.qid ? await wdEntity(u.qid).catch(() => null) : null;
  const p625v = ent ? claimValues(ent, "P625")[0] : null;
  const precKm = p625v?.precision ? Number(p625v.precision) * 111 : 0; // 0.01° ≈ 1.1 km
  const p402 = ent ? (claimValues(ent, "P402")[0] as string | undefined) ?? null : null;
  const titleCase = (s: string) => s.replace(/(^|[\s-])(\p{Ll})/gu, (_m, a, b) => a + b.toUpperCase());
  const rawCity = u.city || u.classifications.find((c) => c.city)?.city || u.keys.find((k) => k.city)?.city || "";
  const cityDisp = rawCity === rawCity.toLowerCase() ? titleCase(rawCity) : rawCity;
  let osm = u.qid ? await osmWithBounds(u.qid) : [];
  let osmVia = "overpass";
  if (u.qid && !osm.length) { osm = await osmViaNominatim(u.qid, p402, [u.wiki.enTitle ?? u.name, u.name], cityDisp); osmVia = "nominatim"; }
  const wd = u.wiki.p625;
  const osmBest = osm.length ? osm.slice().sort((a, b) => (wd ? kmBetween(a.center, wd) - kmBetween(b.center, wd) : 0))[0] : null;
  const wp = u.wiki.enTitle ? await wpSummary("en", u.wiki.enTitle).catch(() => null) : null;
  const wpLL = wp?.coordinates ? { lat: wp.coordinates.lat, lng: wp.coordinates.lon } : null;
  const sources: Record<string, LL | null> = { wikidata: wd, osm: osmBest?.center ?? null, enwiki: wpLL };

  // Agreement: pairs of sources within T (or inside the OSM element's bounds).
  // A low-precision P625 (e.g. 0.01°) can neither confirm nor move a pin closer than its precision.
  const tol = (x: LL, y: LL) => T + ((x === wd || y === wd) ? precKm : 0);
  const close = (a: LL, b: LL) => kmBetween(a, b) <= tol(a, b) || (inBounds(a, osmBest?.bounds ?? null, T) && inBounds(b, osmBest?.bounds ?? null, T));
  const names = Object.keys(sources).filter((k) => sources[k]);
  let truth: LL | null = null;
  let agreeing: string[] = [];
  const order = precKm > T ? ["osm", "enwiki", "wikidata"] : ["wikidata", "osm", "enwiki"];
  for (const anchor of order) {
    const a = sources[anchor];
    if (!a) continue;
    const ag = names.filter((k) => k !== anchor && close(a, sources[k]!));
    if (ag.length) { truth = a; agreeing = [anchor, ...ag]; break; }
  }

  let action: GeoResult["coords"]["action"] = "kept";
  let after: LL | null = null;
  let movedKm = 0;
  let level: Level = 0;
  // Items with several P625 values (groups such as Upper/Lower Düden Falls, pilot 2026-12-14): a pin
  // at ANY listed point is correct, and a pin at none of them is a REVIEW, never an automatic move.
  const wdAll: LL[] = ent ? claimValues(ent, "P625").filter((v: any) => Number.isFinite(v?.latitude)).map((v: any) => ({ lat: v.latitude, lng: v.longitude })) : [];
  const nearAnyWd = (p: LL) => wdAll.some((w) => kmBetween(p, w) <= T + precKm);
  const okForStored = (p: LL) => nearAnyWd(p) || (truth ? close(p, truth) : names.some((k) => close(p, sources[k]!)));

  if (!truth) {
    if (names.length >= 2) { action = "review"; findings.push({ check: "coords", severity: "hard", detail: `sources disagree: ${names.map((k) => `${k} ${sources[k]!.lat.toFixed(4)},${sources[k]!.lng.toFixed(4)}`).join(" · ")}` }); }
    else if (!before) findings.push({ check: "coords", severity: "soft", detail: `no stored coordinates and only ${names.length} source — cannot fill` });
    else findings.push({ check: "coords", severity: "info", detail: `only ${names.length} source available; stored pin kept` });
  } else if (!before) {
    action = "filled"; after = truth; level = 1;
    findings.push({ check: "coords", severity: "soft", level: 1, detail: `missing coordinates; fill from ${agreeing.join("+")}`, after: `${truth.lat},${truth.lng}`, evidenceUrl: `https://www.wikidata.org/wiki/${u.qid}` });
  } else if (!okForStored(before) && wdAll.length > 1) {
    action = "review";
    findings.push({ check: "coords", severity: "hard", detail: `stored pin matches none of the ${wdAll.length} Wikidata points of a multi-point item — which part the guide covers decides the pin`, before: `${before.lat},${before.lng}` });
  } else if (!okForStored(before)) {
    movedKm = kmBetween(before, truth);
    action = "moved"; after = truth; level = movedKm > 50 ? 3 : 2;
    findings.push({ check: "coords", severity: "hard", level, detail: `stored pin ${movedKm.toFixed(2)} km from ${agreeing.join("+")} (threshold ${T} km, ${u.sizeClass})`, before: `${before.lat},${before.lng}`, after: `${truth.lat},${truth.lng}`, evidenceUrl: `https://www.wikidata.org/wiki/${u.qid}` });
  }

  // List items of the unit (all languages, city lists only — homonym rule).
  const ref = after ?? before;
  const listItemsOff: GeoResult["coords"]["listItemsOff"] = [];
  if (ref && truth) {
    for (const li of u.listItems) {
      const it: any = li.item;
      if (it.lat == null || it.lng == null) continue;
      const p = { lat: Number(it.lat), lng: Number(it.lng) };
      if (!okForStored(p)) listItemsOff.push({ listId: li.listId, language: li.language, index: li.index, km: Number(kmBetween(p, truth).toFixed(2)) });
    }
    if (listItemsOff.length) findings.push({ check: "coords", severity: "soft", level: 1, detail: `${listItemsOff.length} list item(s) carry an off pin (max ${Math.max(...listItemsOff.map((x) => x.km))} km)` });
  }

  // ── F: hours ──
  const pinForHours = truth ?? before;
  const allNames = [u.name, ...u.names, ...u.aliases.filter((a) => a.accepted).map((a) => a.alias)];
  const cityN = normalizeName(u.city);
  const wrong: GeoResult["hours"]["wrong"] = [];
  const ok: string[] = [];
  for (const r of u.placeDetails as PlaceDetailsRow[]) {
    if (r.not_found) continue;
    const reasons: string[] = [];
    if (r.lat != null && pinForHours) {
      const km = kmBetween({ lat: Number(r.lat), lng: Number(r.lng) }, pinForHours);
      if (km > Math.max(T, 0.3) && !inBounds({ lat: Number(r.lat), lng: Number(r.lng) }, osmBest?.bounds ?? null, 0.3)) reasons.push(`google pin ${km.toFixed(2)} km from verified`);
    }
    const sim = Math.max(...allNames.map((n) => nameSim(n, r.name ?? "")));
    if (sim < 0.5) reasons.push(`name "${r.name}" unlike the place (sim ${sim.toFixed(2)})`);
    if (TYPE_WORDS.test(r.name ?? "") && !TYPE_WORDS.test(u.name)) reasons.push(`business-type name "${r.name}"`);
    if (r.business_status && /CLOSED/.test(r.business_status)) reasons.push(`business_status ${r.business_status}`);
    if (cityN && r.formatted_address && !normalizeName(r.formatted_address).includes(cityN.split(" ")[0])) findings.push({ check: "hours", severity: "info", detail: `${r.cache_key}: address "${r.formatted_address}" does not name ${u.city}` });
    // Distance alone is decisive; otherwise need two weak signals or a CLOSED status.
    // CLOSED_* alone is not proof of a wrong match (the monument may really be closed for restoration):
    // PROMPT F says verify; if the place itself is closed the unit is REVIEW. So: CLOSED + another signal
    // → wrong match; CLOSED with a matching pin → REVIEW, never an automatic blank.
    const closed = reasons.some((x) => x.startsWith("business_status"));
    const decisive = reasons.some((x) => x.startsWith("google pin")) || reasons.length >= 2;
    if (closed && !decisive) { findings.push({ check: "hours", severity: "hard", detail: `${r.cache_key}: Google says ${r.business_status} with a matching pin — verify whether the place itself is closed → REVIEW` }); ok.push(r.cache_key); continue; }
    if (decisive) { wrong.push({ cache_key: r.cache_key, reasons }); findings.push({ check: "hours", severity: "hard", level: 1, detail: `wrong Google match ${r.cache_key}: ${reasons.join("; ")} → blank (not_found=true)` }); }
    else ok.push(r.cache_key);
  }
  const osmOpeningHours = osmBest?.tags?.opening_hours ?? null;
  // cached_place_details.name holds OUR query, not Google's place name, so name similarity cannot catch a
  // neighbouring business (pilot: Pergamonmuseum closed since 2023-10-23, Google row OPERATIONAL = the
  // separate "Panorama" building). OSM saying closed while Google says open → hours conflict → REVIEW.
  const osmClosed = !!osmOpeningHours && /^(off|closed)$/i.test(osmOpeningHours.trim()) || /^(yes|temporary)/i.test(osmBest?.tags?.["disused"] ?? "");
  for (const k of ok.slice()) {
    const r = (u.placeDetails as PlaceDetailsRow[]).find((x) => x.cache_key === k);
    if (osmClosed && r?.business_status === "OPERATIONAL") {
      findings.push({ check: "hours", severity: "hard", detail: `${k}: Google says OPERATIONAL but OSM opening_hours="${osmOpeningHours}" (closed) — wrong match or the place itself is closed → REVIEW` });
    }
  }
  if (!u.placeDetails.length) findings.push({ check: "hours", severity: "info", detail: `no place-details row${osmOpeningHours ? `; OSM opening_hours "${osmOpeningHours}"` : ""}` });

  return {
    findings,
    costUsd: 0,
    calls: 0,
    verdictHint: action === "review" || findings.some((f) => f.check === "hours" && f.detail.includes("→ REVIEW")) ? "REVIEW" : undefined,
    coords: { before, after, sources, sourcesAgreeing: agreeing, movedKm: Number(movedKm.toFixed(2)), level, action, thresholdM: T * 1000, osmBoundsUsed: !!osmBest?.bounds, osmVia: osm.length ? osmVia : "none", wikidataPrecisionKm: Number(precKm.toFixed(2)), listItemsOff } as any,
    hours: { rows: u.placeDetails.length, wrong, ok, osmOpeningHours },
    mapsQuery: cityDisp ? `${u.name}, ${cityDisp}` : u.name,
  };
}
