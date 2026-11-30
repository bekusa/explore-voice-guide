# -*- coding: utf-8 -*-
"""Prep step of a content-factory wave (wave 3, 2026-11-29): published factory guides -> FACTORY_DATA for
gen_factory_en.py and gen_factory_hubs.py.

    python3 scripts/factory_wave_prep.py --export DIR --wd wd.json --commons commons.json \
        --cache HOME_CACHE --skip-items OLD_ITEMS.json [...] --out FACTORY_DATA [--wave 3] [--month "November 2026"]

Inputs (none of them in the repo):
  --export      the published guide jobs with their EN cached_guides payload (JSON lists of
                {id, name, city, country, qid, meta{lat,lng,category}, payload}), read from the database
  --wd          Wikidata facts per QID {desc, iso, country, enwiki, web, img, p31, end, label}
  --commons     Commons facts per file name {img (1280px), card (500px), page, artist, lic}
  --cache       lk_home_scan.py output for the CURRENT tree (en.json / en@*.json): the pre-wave snapshot
  --skip-items  items.json of earlier waves: their QIDs already have pages

Writes to --out: items.json, exist_img.json, hubs_plan.json, wave1.json (rank order), meta.json (pre-wave
snapshot for gen_factory_hubs.py, CM_META), held.json and skipped.json (with reasons), hold_rels.json.

Nothing here writes prose: the page text is the guide, the lead is Wikidata's description.
Rules (same as waves 1-2, README-lang-pages.md):
  * a guide whose QID or name+place already has a page is skipped;
  * Wikidata "dissolved / demolished" (P576) places are skipped unless they are ruins by nature
    (archaeological site, castle, fortification, monument, historic site);
  * disputed / occupied areas are held (no page), by coordinates: Jerusalem, West Bank, Gaza, Golan,
    Crimea and the occupied parts of eastern and southern Ukraine, Northern Cyprus, Western Sahara,
    Transnistria, Karabakh. Abkhazia and the Tskhinvali region are Georgia (content policy): country
    Georgia / GE whatever Wikidata says;
  * city: an existing EN hub when the factory city matches it (slug) or the place is within 4 km of it
    (near), otherwise the factory city (own); a factory city whose places span more than 300 km or sit in
    several countries gets the country as a suffix;
  * a new city hub needs 3+ guides and a city-like name (no "Oblast", "County"...), and its places within 300 km;
    a new country hub is made for any country with pages (it stays noindex under 3, gen_factory_hubs.py).
"""
import argparse, collections, glob, json, math, os, re, statistics, unicodedata, urllib.parse

ap = argparse.ArgumentParser()
ap.add_argument("--export", required=True)
ap.add_argument("--wd", required=True)
ap.add_argument("--commons", required=True)
ap.add_argument("--cache", required=True)
ap.add_argument("--skip-items", nargs="*", default=[])
ap.add_argument("--out", required=True)
ap.add_argument("--wave", type=int, default=3)
ap.add_argument("--iso", required=True, help="country name -> ISO 3166 code (modern states)")
ap.add_argument("--flags", help="Wikidata flags per QID: destroyed (P5816), in_museum (P276 -> a museum), former_state")
args = ap.parse_args()
os.makedirs(args.out, exist_ok=True)

TR = str.maketrans({"ħ": "h", "ø": "o", "ł": "l", "ß": "ss", "æ": "ae", "đ": "d", "ı": "i", "œ": "oe", "ð": "d", "þ": "th"})


def slug(s):
    s = unicodedata.normalize("NFKD", (s or "").translate(TR))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower().replace("'", "").replace("’", "")
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")


def fold(s):
    return slug(s).replace("-", "")


def km(a, b):
    return math.hypot((a[1] - b[1]) * 111 * math.cos(math.radians(a[0])), (a[0] - b[0]) * 111)


def inside(poly, la, lo):
    """point in polygon, poly = [(lat, lng), ...]"""
    c = False
    for i in range(len(poly)):
        (y1, x1), (y2, x2) = poly[i], poly[i - 1]
        if (y1 > la) != (y2 > la) and lo < (x2 - x1) * (la - y1) / (y2 - y1) + x1:
            c = not c
    return c


BOX = lambda s, n, w, e: [(s, w), (s, e), (n, e), (n, w)]
HOLD = {  # coarse on purpose: a borderline place is held, never labelled wrongly
    "Jerusalem": BOX(31.70, 31.86, 35.13, 35.30),
    "West Bank": [(32.55, 35.55), (32.40, 35.05), (32.20, 34.98), (31.90, 34.96), (31.85, 35.0), (31.75, 34.98),
                  (31.55, 34.88), (31.35, 34.95), (31.34, 35.40), (31.50, 35.47), (31.80, 35.55), (32.10, 35.57), (32.40, 35.57)],
    "Gaza": BOX(31.21, 31.60, 34.20, 34.57),
    "Golan Heights": BOX(32.68, 33.34, 35.62, 35.95),
    "Crimea": BOX(44.30, 46.25, 32.40, 36.65),
    "Occupied eastern Ukraine": BOX(47.00, 49.70, 37.40, 40.30),
    "Occupied southern Ukraine": BOX(46.00, 47.30, 33.40, 37.40),
    "Northern Cyprus": BOX(35.17, 35.72, 32.70, 34.60),
    "Western Sahara": BOX(20.70, 27.67, -17.20, -8.67),
    "Transnistria": BOX(46.55, 48.20, 29.05, 30.15),
    "Karabakh": BOX(39.30, 40.30, 46.40, 47.30),
}
# boxes that also cover land outside the zone: only places Wikidata / the factory put in this country are held
HOLD_ONLY_IN = {"Crimea": {"Ukraine", "Russia"}, "Occupied eastern Ukraine": {"Ukraine"}, "Occupied southern Ukraine": {"Ukraine"},
                "Karabakh": {"Azerbaijan", "Republic of Artsakh"}, "Northern Cyprus": {"Cyprus", "Northern Cyprus", "Turkish Republic of Northern Cyprus"}}
HOLD_TITLE = re.compile(r"\bLine of Control\b", re.I)          # Kashmir
NONPLACE = {"Q220659", "Q3305213", "Q12292478", "Q2668072", "Q11424", "Q7397", "Q43229", "Q4830453", "Q1144661",
            "Q11060274", "Q93184", "Q1371849", "Q133442", "Q852190", "Q19860854", "Q11514315", "Q2973801", "Q15893266"}
            # ... city-state, shipwreck, destroyed building, historical period, defence line, former entity   # artefact, painting, private estate, collection, film, software, organisation,
                                                 # business, amusement ride, print, drawing, ... : not a place you visit
SETTLEMENT = {"Q15661340", "Q2202509", "Q22674925", "Q677678", "Q1549591", "Q515", "Q3957"}  # ancient / Roman / former city...
AREA = re.compile(r"\b(oblast|region|county|province|municipality|district|governorate|prefecture|state|krai|kray|department|"
                  r"voivodeship|canton|raion|rayon|regency|territory|parish|borough|shire|island|islands|peninsula|valley|"
                  r"park|reserve|republic|autonomous|okrug|emirate|county|division|zone|area)\b", re.I)
HOLD_COUNTRY = {"Western Sahara", "State of Palestine", "Palestine", "Republic of Artsakh", "Turkish Republic of Northern Cyprus",
                "Sahrawi Arab Democratic Republic", "Transnistria", "Donetsk People's Republic", "Luhansk People's Republic"}
GEORGIA = {"Abkhazia": BOX(42.40, 43.60, 40.00, 42.20), "Tskhinvali region": BOX(42.05, 42.70, 43.40, 44.50)}
RUINS_OK = {"archaeological site", "castle", "fortification", "monument", "historic site", "cultural property",
            "world heritage site", "memorial", "tower", "temple", "church", "monastery", "mosque", "synagogue", "cathedral"}

# ------------------------------------------------------------------ the current tree (pre-wave snapshot)
rows = []
for f in glob.glob(os.path.join(args.cache, "en.json")) + glob.glob(os.path.join(args.cache, "en@*.json")):
    rows += json.load(open(f, encoding="utf-8"))


def geo_of(r):
    try:
        return (float(r["lat"]), float(r["lng"]))
    except (TypeError, ValueError):
        return None


def self_can(r):
    return not r["can"] or urllib.parse.unquote(r["can"]) == "https://lokali.travel/explore/" + r["rel"]


META, EXI = {}, {}
for r in rows:
    g = geo_of(r)
    META[r["rel"]] = {"h1": r["h1"], "ni": "noindex" in r["robots"].lower(), "can": r["rel"] if self_can(r) else r["can"],
                      "geo": list(g) if g else None}
    if r["kind"] == "attr" and g and r["img"] and not META[r["rel"]]["ni"] and self_can(r):
        img = re.sub(r"/\d+px-", "/500px-", r["img"]) if "/thumb/" in r["img"] else r["img"]
        EXI[r["rel"]] = {"img": img, "h1": r["h1"], "geo": list(g)}
pages = [r for r in rows if r["kind"] == "attr"]
hubs = {r["rel"][3:-5]: r for r in rows if r["kind"] == "city"}
hub_fold = collections.defaultdict(list)
for s in hubs:
    hub_fold[fold(s)].append(s)
    hub_fold[fold(hubs[s]["h1"])].append(s)
CITY_N = collections.Counter(p["rel"].split("/")[1] for p in pages)
centre = {}
for s in hubs:
    g = [geo_of(p) for p in pages if p["rel"].startswith(f"en/{s}/") and geo_of(p)]
    if g:
        centre[s] = (statistics.median(x[0] for x in g), statistics.median(x[1] for x in g))
countries = {r["h1"]: r["rel"][len("en/country/"):-5] for r in rows if r["kind"] == "country"}
ALIAS = {"People's Republic of China": "China", "Turkey": "Türkiye", "United States of America": "United States",
         "Czech Republic": "Czechia", "Kingdom of the Netherlands": "Netherlands", "Kingdom of Denmark": "Denmark",
         "Republic of Ireland": "Ireland", "Republic of the Congo": "Congo", "Ivory Coast": "Côte d’Ivoire",
         "Côte d'Ivoire": "Côte d’Ivoire", "The Bahamas": "Bahamas", "The Gambia": "Gambia", "Federated States of Micronesia": "Micronesia",
         "Democratic Republic of the Congo": "DR Congo", "Vatican City": "Vatican City", "East Timor": "Timor-Leste",
         "Somaliland": "Somalia", "Republic of China": "Taiwan", "Russian Federation": "Russia"}
ALIAS = {k: v for k, v in ALIAS.items()}
for h1 in countries:      # hub names win over Wikidata labels ("Czechia", "Türkiye")
    ALIAS.setdefault(h1, h1)

# ------------------------------------------------------------------ jobs
J = [j for f in sorted(glob.glob(os.path.join(args.export, "*.json"))) for j in json.load(open(f, encoding="utf-8"))]
WD = json.load(open(args.wd, encoding="utf-8"))
CM = json.load(open(args.commons, encoding="utf-8"))
# ISO code per MODERN country name (--iso: every Wikidata item with an ISO 3166 code and no end date), under
# the hub's own name ("Türkiye", "Czechia"); former states ("Ancient Rome", "Soviet Union") are not in it
ISO = {}
for k, v in json.load(open(args.iso, encoding="utf-8")).items():
    ISO[ALIAS.get(k, k)] = v
FLAGS = json.load(open(args.flags, encoding="utf-8"))["flags"] if args.flags else {}
STANDING = {"castle", "fortification", "archaeological site", "church", "monastery", "mosque", "cathedral", "temple",
            "synagogue", "historic site", "palace", "chateau", "cultural property", "world heritage site"}  # ruins you can visit
MUSEUMS = {"museum", "art museum", "historic house museum", "art gallery"}
done_q = set()
for p in args.skip_items:
    done_q |= {a["q"] for a in json.load(open(p, encoding="utf-8"))}

grid = collections.defaultdict(list)
for p in pages:
    g = geo_of(p)
    if g:
        grid[(round(g[0]), round(g[1]))].append((g, fold(p["h1"])))


def has_page(name, g):
    n = fold(name)
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for pg, pn in grid.get((round(g[0]) + dx, round(g[1]) + dy), ()):
                d = km(g, pg)
                if (d < 2 and pn == n) or (d < 0.15 and n and pn and (n in pn or pn in n)):
                    return True
    return False


items, held, skipped = [], [], []
seen = collections.defaultdict(list)
for j in sorted(J, key=lambda x: x["id"]):
    p, m, w = j.get("payload") or {}, j.get("meta") or {}, WD.get(j["qid"], {})
    why = None
    try:
        g = (float(m["lat"]), float(m["lng"]))
    except (KeyError, TypeError, ValueError):
        g = None
    if j["qid"] in done_q:
        continue
    if not p.get("script") or not g:
        why = "no guide text or coordinates"
    elif has_page(j["name"], g) or has_page(w.get("label") or "", g):
        why = "already has a page"
    elif w.get("end") and (m.get("category") or "") not in RUINS_OK:
        why = "dissolved / demolished (Wikidata P576)"
    if why:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": why}); continue
    # the factory's country first: Wikidata's P17 can be a historical state ("Ancient Rome", "Russian Empire")
    raw = j["country"] or w.get("country") or ""
    country = ALIAS.get(raw, raw)
    wc = ALIAS.get(w.get("country") or "", w.get("country") or "")
    # Wikidata's modern state wins when the two disagree ("Elizabeth Castle": France -> Jersey) or the factory has
    # none / a former state ("Soviet Union"); a former state on the Wikidata side (code SU) never wins
    if ISO.get(wc) and wc != country:
        raw, country = w["country"], wc
    cc = ISO.get(country) or (w.get("iso") if ALIAS.get(w.get("country"), w.get("country")) == country else "") or ""
    zone = next((k for k, poly in HOLD.items() if inside(poly, *g) and (k not in HOLD_ONLY_IN or {raw, w.get("country")} & HOLD_ONLY_IN[k])), None) \
        or (raw if raw in HOLD_COUNTRY or w.get("country") in HOLD_COUNTRY else None)
    if HOLD_TITLE.search(j["name"]) and not zone:
        zone = "Kashmir"
    if zone:
        held.append({"id": j["id"], "q": j["qid"], "name": j["name"], "zone": zone, "lat": g[0], "lng": g[1]}); continue
    p31 = set((w.get("p31") or "").split("|")) - {""}
    fl, cat = set(FLAGS.get(j["qid"], [])), (m.get("category") or "")
    if "destroyed" in fl and cat not in STANDING:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "destroyed (Wikidata state of conservation)"}); continue
    if "in_museum" in fl and cat not in MUSEUMS:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "an object kept in a museum"}); continue
    if "former_state" in fl and "Q839954" not in p31 and cat not in STANDING:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "a former state, not a place"}); continue
    if p31 & NONPLACE:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "not a place to visit (Wikidata type)"}); continue
    if p31 & SETTLEMENT and "Q839954" not in p31:
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "a former / ancient city, not one site (no archaeological-site type)"}); continue
    if any(inside(poly, *g) for poly in GEORGIA.values()) or country in ("Abkhazia", "South Ossetia"):
        country, cc = "Georgia", "GE"
    if not ISO.get(country):
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "no modern country"}); continue
    cc = ISO.get(country) or cc
    title = (p.get("title") or j["name"]).strip().strip('"“”')
    key = fold(title)
    if any(km(g, o) < 2 for o in seen[key]):
        skipped.append({"id": j["id"], "q": j["qid"], "name": j["name"], "why": "duplicate inside this wave"}); continue
    seen[key].append(g)
    img = w.get("img")
    ph = CM.get(urllib.parse.unquote(img.rsplit("/", 1)[1]).replace("_", " ")) if img else None
    ph = ph if ph and ph.get("img") else None
    items.append({
        "q": j["qid"], "id": j["id"], "title": title, "wname": w.get("label") or j["name"],
        "fcity": j["city"] or "", "country": country, "cc": cc, "lat": round(g[0], 6), "lng": round(g[1], 6),
        "desc": w.get("desc") or "", "cat": (m.get("category") or "tourist attraction").strip(), "enwiki": w.get("enwiki") or "",
        "web": w.get("web") or None, "img": ph["img"] if ph else None, "card": ph["card"] if ph else None,
        "credit": {"page": ph["page"], "artist": ph["artist"], "lic": ph["lic"]} if ph else None,
        "dur": p.get("estimated_duration_seconds") or 0, "script": p["script"], "key_facts": p.get("key_facts") or [],
        "look_for": p.get("look_for") or [], "tips": p.get("tips") or [], "wave": args.wave})

# ------------------------------------------------------------------ cities
by_fcity = collections.defaultdict(list)
for a in items:
    by_fcity[(slug(a["fcity"]), a["country"])].append(a)
spread = collections.defaultdict(set)
for (s, c), v in by_fcity.items():
    spread[s].add(c)
WIDE = set()   # city folders whose places lie far apart: no hub, the pages sit in the country list
for (s, c), v in by_fcity.items():
    g = [(a["lat"], a["lng"]) for a in v]
    wide = len(spread[s]) > 1 or (len(g) > 1 and max(km(x, y) for x in g for y in g) > 300)
    for a in v:
        cand = [h for h in hub_fold.get(fold(a["fcity"]), []) if h in centre and km((a["lat"], a["lng"]), centre[h]) < 60]
        if cand:   # an existing hub of that name within 60 km: always that hub
            a["city"], a["how"] = cand[0], "slug"
            continue
        near = min(((km((a["lat"], a["lng"]), cg), h) for h, cg in centre.items()
                    if abs(cg[0] - a["lat"]) < 0.1), default=(99, None))
        if near[0] <= 4:
            a["city"], a["how"] = near[1], "near"
            continue
        base = slug(a["fcity"]) or slug(a["country"])
        a["city"] = f"{base}-{slug(a['country'])}" if (wide or base in hubs) and a["country"] else base
        a["how"] = "own"
        if len(g) > 1 and max(km(x, y) for x in g for y in g) > 300:
            WIDE.add(a["city"])
for a in items:
    h = hubs.get(a["city"])
    a["city_disp"] = h["h1"] if h else (a["fcity"] if a["fcity"] else "")
    a["cslug_country"] = countries.get(a["country"]) or slug(a["country"])

# unique slug per city folder (existing files and this wave)
existing = {r["rel"] for r in rows}
taken, keep = set(existing), []
for a in items:
    base = slug(a["title"]) or slug(a["wname"]) or a["q"].lower()
    if f"en/{a['city']}/{base}.html" in existing:   # the same name already has a page in that city
        skipped.append({"id": a["id"], "q": a["q"], "name": a["title"], "why": "already has a page (same name, same city)"}); continue
    s, k = base, 2
    while f"en/{a['city']}/{s}.html" in taken:
        s, k = f"{base}-{k}", k + 1
    a["slug"] = s
    taken.add(f"en/{a['city']}/{s}.html")
    keep.append(a)
items = keep

# ------------------------------------------------------------------ hub plan
cnt = collections.Counter(a["city"] for a in items)
_pts = collections.defaultdict(list)
for a in items:
    _pts[a["city"]].append((a["lat"], a["lng"]))
SPAN = {c: max((km(x, y) for x in v for y in v), default=0) for c, v in _pts.items() if len(v) <= 400}
names = collections.defaultdict(collections.Counter)
for a in items:
    names[a["city"]][a["city_disp"]] += 1
city = {}
for s, n in cnt.items():
    if s in hubs:
        city[s] = {"name": hubs[s]["h1"], "existing": True, "ni": META[f"en/{s}.html"]["ni"]}
    elif n >= 3 and names[s].most_common(1)[0][0] and s not in WIDE and not AREA.search(names[s].most_common(1)[0][0]) \
            and SPAN.get(s, 0) <= 60:   # a city's places sit close together; a wider spread is a region
        city[s] = {"name": names[s].most_common(1)[0][0], "existing": False, "ni": False}
country = dict(countries)
newc = {c: slug(c) for c, n in collections.Counter(a["country"] for a in items if a["country"] not in countries).items() if n >= 1 and c}
country.update(newc)

hold_rels = [f"en/{a['city']}/{a['slug']}.html" for a in items]
hold_rels += [f"en/{s}.html" for s, v in city.items() if not v["existing"] or v["ni"]]   # new hubs, and hubs that may turn indexable
hold_rels += [f"en/country/{s}.html" for s in newc.values()]

dump = lambda name, obj: json.dump(obj, open(os.path.join(args.out, name), "w", encoding="utf-8"), ensure_ascii=False)
dump("items.json", items)
dump("exist_img.json", EXI)
dump("hubs_plan.json", {"city": city, "country": country, "new_country": newc})
dump("wave1.json", [[a["q"], a["title"], a["city_disp"], a["country"], a["cat"]] for a in items])
dump("meta.json", META)
dump("held.json", held)
dump("skipped.json", skipped)
dump("hold_rels.json", hold_rels)
print("items", len(items), "| held", len(held), collections.Counter(h["zone"] for h in held).most_common(),
      "| skipped", collections.Counter(s["why"] for s in skipped).most_common())
print("how", collections.Counter(a["how"] for a in items), "| city hubs", len(city), "new", sum(not v["existing"] for v in city.values()),
      "| new countries", newc)
print("no photo", sum(1 for a in items if not a["img"]), "| no country hub", collections.Counter(a["country"] for a in items if a["country"] not in country).most_common(10))
