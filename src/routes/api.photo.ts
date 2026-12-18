import { createFileRoute } from "@tanstack/react-router";
import { corsJson, corsPreflight } from "@/lib/cors.server";
import { describeThrown, logError } from "@/lib/errorLog.server";
import { getCachedPhotoEntry, putCachedPhoto, putCachedPhotoMiss } from "@/lib/sharedCache.server";
import { isAzureConfigured, mirrorPhotoToBlob } from "@/lib/azureBlob.server";

/**
 * Server-side photo lookup proxy.
 *
 * Why server-side: Lovable's default CSP blocks `eval`, which breaks the
 * Google Maps JS SDK's PlacesService. Calling the Google Places HTTP API
 * directly from our server avoids the SDK entirely — faster (no script
 * load), CSP-safe, and lets us add a Wikipedia fallback.
 *
 * Key setup: GOOGLE_PLACES_KEY must be set in the Cloudflare Workers
 * environment. We do NOT ship a fallback literal — the committed key
 * fallback that lived here previously was flagged by the pre-Capacitor
 * security review (App Store reviewers grep for the `AIzaSy` prefix on
 * Google API keys in submitted code, and the key sat in plaintext in
 * a public GitHub repo). The literal has been removed and the
 * compromised key needs rotation in Google Cloud Console.
 *
 * If the env var isn't set, googlePhoto() short-circuits to null and
 * the Wikipedia path still works — Google Places is only the fallback
 * for places Wikipedia doesn't cover.
 */
const GOOGLE_KEY = typeof process !== "undefined" ? (process.env?.GOOGLE_PLACES_KEY ?? "") : "";

// Allowlist of Wikipedia language subdomains. Used to gate the `lang`
// query parameter before it's interpolated into outbound fetch URLs
// (SSRF guard — without it `?lang=evil.com/x` would coerce the Worker
// into fetching attacker-controlled hosts via `https://${lang}.wikipedia.org/...`).
const ALLOWED_WIKI_LANGS = new Set([
  "en",
  "ka",
  "es",
  "fr",
  "de",
  "it",
  "pt",
  "nl",
  "pl",
  "sv",
  "nb",
  "da",
  "fi",
  "cs",
  "el",
  "hu",
  "ro",
  "ru",
  "uk",
  "tr",
  "ar",
  "he",
  "fa",
  "hi",
  "bn",
  "ur",
  "id",
  "ms",
  "th",
  "vi",
  "ja",
  "ko",
  "zh",
  // 2026-06-22 market expansion locales (localised Wikipedia photo lookup).
  "hy",
  "az",
  "bg",
  "hr",
  "sr",
  "ta",
  "te",
  "mr",
  "sw",
  "af",
  // 2026-08-08 CIS expansion — both have their own Wikipedias.
  "uz",
  "kk",
]);
export function sanitizeWikiLang(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const base = raw.toLowerCase().split("-")[0];
  return ALLOWED_WIKI_LANGS.has(base) ? base : fallback;
}

// Per-worker in-memory cache (resets on cold start, but cheap on a hot worker).
const cache = new Map<string, string | null>();

/**
 * Common-vocabulary attraction-name words. A name composed entirely
 * from this set is "generic" — every city has an "Old Town", every
 * country has "Sulphur Baths" or "Central Park" somewhere. Without
 * a city qualifier, Wikipedia search for these returns the article
 * for some other city's version (Beka caught Stralsund Altstadt
 * coming back for a Tbilisi "Old Town" query).
 *
 * The set covers:
 *   - directional / size modifiers (old, new, central, main, north…)
 *   - generic place categories (town, city, square, plaza, street…)
 *   - religious-building generics (cathedral, church, mosque…)
 *   - civic-building generics (palace, castle, tower, gate, bridge…)
 *   - market / leisure generics (market, bazaar, park, garden, bath…)
 *   - water-feature generics (river, lake, embankment, fountain…)
 *   - landscape generics (hill, mountain, valley, ridge, cliff…)
 *   - district generics (district, quarter, neighborhood…)
 *   - common connective words (the, of, in, on, at, by, and)
 *
 * A name is "generic" when EVERY significant word in it (≥ 3 chars)
 * belongs to this set. Specific words (proper names: Eiffel, Acropolis,
 * Mtatsminda, Bosphorus, Brandenburg) break the generic classification
 * and route the lookup back to bare-first (the canonical-article path).
 */
const GENERIC_ATTRACTION_WORDS = new Set([
  // directional / size modifiers
  "old",
  "new",
  "central",
  "main",
  "great",
  "little",
  "small",
  "big",
  "upper",
  "lower",
  "high",
  "low",
  "north",
  "south",
  "east",
  "west",
  "inner",
  "outer",
  "royal",
  "imperial",
  "national",
  "public",
  "ancient",
  "modern",
  "historical",
  "historic",
  "medieval",
  "holy",
  "sacred",
  "eternal",
  // generic place categories
  "town",
  "city",
  "village",
  "settlement",
  "place",
  "square",
  "plaza",
  "piazza",
  "street",
  "avenue",
  "boulevard",
  "lane",
  "alley",
  "promenade",
  "walk",
  // religious-building generics
  "cathedral",
  "church",
  "basilica",
  "temple",
  "mosque",
  "synagogue",
  "chapel",
  "monastery",
  "abbey",
  "priory",
  "shrine",
  // civic-building generics
  "palace",
  "castle",
  "fort",
  "fortress",
  "citadel",
  "tower",
  "gate",
  "bridge",
  "wall",
  "walls",
  "house",
  "mansion",
  "villa",
  "residence",
  "theatre",
  "theater",
  "library",
  "monument",
  "memorial",
  "statue",
  "obelisk",
  // market / leisure generics
  "market",
  "bazaar",
  "souk",
  "souq",
  "park",
  "garden",
  "gardens",
  "museum",
  "gallery",
  "exhibition",
  "baths",
  "bath",
  "spa",
  "sulphur",
  "sulfur",
  "thermal",
  "mineral",
  "hot",
  "cold",
  // water features
  "embankment",
  "boardwalk",
  "waterfront",
  "riverfront",
  "riverside",
  "seafront",
  "lakefront",
  "harbour",
  "harbor",
  "port",
  "dock",
  "pier",
  "river",
  "lake",
  "pond",
  "fountain",
  "well",
  "spring",
  "beach",
  "bay",
  // landscape generics
  "hill",
  "mountain",
  "peak",
  "valley",
  "ridge",
  "cliff",
  "summit",
  "rock",
  "stone",
  "cave",
  "grove",
  "forest",
  "meadow",
  "field",
  "view",
  "viewpoint",
  "lookout",
  "observation",
  // district generics
  "district",
  "quarter",
  "neighborhood",
  "neighbourhood",
  "block",
  "area",
  "zone",
  "region",
  // connectives + articles (don't count against generic-detection)
  "the",
  "of",
  "in",
  "on",
  "at",
  "by",
  "and",
  "or",
  "for",
]);

/**
 * Filename-pattern photo-suitability gate. Mirrors the gallery's
 * looksLikePhoto check in api.photo-gallery.ts but applied to the
 * single-image lookup path so it catches Wikipedia hero images that
 * are obviously NOT modern photographs of the queried place.
 *
 * Returns true when the URL's filename suggests a usable modern
 * photo; false when it looks like:
 *   - non-photo media (SVG vectors, audio/video extensions)
 *   - admin / branding chrome (flag, logo, coat of arms, emblem,
 *     seal, signature)
 *   - cartography (maps, plans, diagrams, blueprints)
 *   - icons / wiki chrome
 *   - historical illustrations (engravings, lithographs, woodcuts,
 *     "drawing of", "painting of", "illustration of", "print of",
 *     "watercolor")
 *   - filenames carrying a 17xx / 18xx / pre-1940 year token, which
 *     reliably mark Wikipedia files for historical photos / engravings
 *     / paintings of a landmark (Beka caught Aivazovsky's 1869 "Tiflis"
 *     painting coming back as the "Old Tbilisi" article's hero)
 *
 * The 1940 cut-off splits "actual historical photos / illustrations
 * of the landmark" from "modern photos that happen to have a year in
 * the filename" — uploads with 2010s / 2020s years pass cleanly.
 */
function looksLikeUsablePhoto(url: string): boolean {
  if (!url) return false;
  // Take just the filename portion of the URL for the heuristic so
  // path components ("/wikipedia/commons/3/3a/") never trip the rejects.
  const filename = (url.split("/").pop() ?? url).toLowerCase();
  // Raster image extensions only — drop svgs, ogg audio, webm video.
  if (!/\.(jpe?g|png|webp|gif)(\?|$)/.test(filename)) return false;
  const reject = [
    // Admin / branding assets.
    "flag_of",
    "flag-of",
    "logo",
    "coat_of_arms",
    "seal_of",
    "emblem",
    "signature",
    "wordmark",
    // Cartography & diagrams.
    "_map",
    "map_",
    "plan_of",
    "floor_plan",
    "floorplan",
    "diagram",
    "blueprint",
    "schematic",
    "graph",
    "chart",
    "spectrum",
    // Icons & wiki chrome.
    "icon",
    "wikidata",
    "wikimedia",
    "commons-",
    "blank_",
    "question_book",
    "ambox",
    // Historical illustrations of the landmark / place.
    "engraving",
    "etching",
    "lithograph",
    "lithography",
    "woodcut",
    "drawing_of",
    "drawing-of",
    "sketch_of",
    "sketch-of",
    "painting_of",
    "painting-of",
    "illustration_of",
    "illustration-of",
    "print_of",
    "print-of",
    "watercolor",
    "watercolour",
    "engraved",
    "depicted",
    "1800s",
    "19th_century",
    "18th_century",
    "17th_century",
  ];
  if (reject.some((r) => filename.includes(r))) return false;
  // Pre-1940 year token in the filename — Wikipedia files for
  // historical photos / engravings / paintings carry "Vue_du_Louvre_1798",
  // "1850_view_of…", "Photo_of_Eiffel_Tower_1889". Modern uploads
  // rarely have a 4-digit year that isolated. Word-boundary check
  // keeps random hex / dimension tokens ("1280px") from false-firing.
  if (/(?:^|[^0-9])(?:17\d{2}|18\d{2}|19[0-3]\d)(?:[^0-9]|$)/.test(filename)) {
    return false;
  }
  return true;
}

/**
 * Returns true when every significant word (≥ 3 chars) in the name
 * is in the generic-vocabulary set. Strips punctuation before
 * splitting so trailing commas / apostrophes don't false-positive
 * a specific word as un-generic.
 *
 * Examples:
 *   "Old Town"        → true  (old, town both generic)
 *   "Sulphur Baths"   → true  (sulphur, baths both generic)
 *   "Eiffel Tower"    → false ("eiffel" not generic)
 *   "Mtatsminda Park" → false ("mtatsminda" not generic)
 *   "Central Park"    → true  (every city has one)
 *   "Liberty Square"  → false ("liberty" not generic)
 */
function isGenericAttractionName(name: string | null | undefined): boolean {
  if (!name) return false;
  const words = name
    .toLowerCase()
    .replace(/[^\p{L}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  // Names with 0 or >4 words are unlikely to be the failure pattern;
  // the bug is short generic compounds, not long ones.
  if (words.length === 0 || words.length > 4) return false;
  const significant = words.filter((w) => w.length >= 3);
  if (significant.length === 0) return false;
  return significant.every((w) => GENERIC_ATTRACTION_WORDS.has(w));
}

/**
 * Wikimedia thumb URL transformer. Wikipedia's REST summary endpoint
 * gives us `originalimage.source` — the original full-resolution upload
 * which is often 2-6 MB per city panorama. Rendering 10 of those on the
 * Home page made the first-paint feel sluggish even on a fast pipe
 * (Beka caught the home-cities strip taking ~5 s to fill in over a
 * mid-tier mobile connection).
 *
 * Wikipedia auto-generates a thumbnail at any reasonable width via the
 * `/wikipedia/commons/thumb/<hash>/<filename>/<W>px-<filename>` URL
 * shape; the file is rendered on first request and CDN-cached at the
 * Wikimedia edge for everyone after that. Hot files (Tbilisi pano,
 * Colosseum, Hagia Sophia) are already cached globally.
 *
 * We default to 1024px wide — sharp on a phone retina display
 * (~720 effective pixels at 360px CSS width) and headroom for the
 * /destinations hero (which goes a bit wider). For attraction-card
 * thumbnails (~240px tall) this is overkill but the file is still
 * tiny compared to originalimage.
 *
 * Pass-through (returns the URL unchanged) when:
 *   - URL isn't an upload.wikimedia.org commons file
 *   - URL is already a thumb (we'd double-thumb otherwise)
 *   - Filename has no recognisable extension we can re-key around
 */
// `mirrorPhotoToBlob` moved to `src/lib/azureBlob.server.ts` (2026-06-08)
// so /api/photo-gallery can share the same implementation. Import
// added at the top of the file.

const WIKI_THUMB_WIDTH = 1280;

/**
 * RESTORED 2026-10-12, with the flaw that forced the revert removed.
 *
 * The 2026-06-07 version built `/thumb/<a>/<ab>/<file>/1280px-<file>`
 * by hand, and Wikimedia's 2024 width restriction (https://w.wiki/GHai)
 * returns HTTP 400 for any width above a file's true raster size. We
 * had no way to know that size in advance, so the transformation broke
 * images and Beka reverted it. The note then said "can come back as a
 * per-file size probe later" — this is that probe, and it costs one
 * request instead of a guess.
 *
 * `Special:FilePath/<file>?width=N` is MediaWiki's own resolver: it
 * redirects to the correct thumb when the file is wider than N, and to
 * the original when it is not. It cannot 400 on width, it handles SVG
 * and TIFF renditions, and it works for local en.wikipedia files as
 * well as Commons. We follow the redirect once and store the resolved
 * upload.wikimedia.org URL, so the redirect is never paid again — and
 * because this runs only on the path that mirrors a photo into our own
 * blob, it happens once per photo in the app's lifetime.
 *
 * Measured over the 536 Wikimedia images used by /explore/: median file
 * 78% smaller, some heroes 8.7 MB -> 250 KB.
 *
 * Fails open: any error, non-Wikimedia host, or already-small thumb
 * returns the URL untouched.
 */
async function toWikimediaThumb(
  url: string | null,
  width = WIKI_THUMB_WIDTH,
): Promise<string | null> {
  if (!url) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.hostname !== "upload.wikimedia.org") return url;

  // Already a thumb that is small enough — nothing to do.
  const existing = u.pathname.match(/\/(\d+)px-/);
  if (existing && Number(existing[1]) <= width) return url;

  // /wikipedia/<project>/[thumb/]<a>/<ab>/<File name>[/<N>px-<File name>]
  const m = u.pathname.match(/^\/wikipedia\/([a-z-]+)\/(?:thumb\/)?\w\/\w\w\/([^/]+)/);
  if (!m) return url;
  const [, project, rawName] = m;
  const fileName = rawName.replace(/^\d+px-/, "");
  const host = project === "commons" ? "commons.wikimedia.org" : `${project}.wikipedia.org`;

  try {
    const res = await fetch(`https://${host}/wiki/Special:FilePath/${fileName}?width=${width}`, {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": WIKI_USER_AGENT },
    });
    if (res.ok && res.url.startsWith("https://")) {
      return res.url.split("?")[0];
    }
  } catch {
    // network hiccup — keep the original, a big image beats no image
  }
  return url;
}

/**
 * Places API (New) Text Search response, trimmed to the field mask we
 * request. `photos[].name` is a resource path like
 * `places/ChIJ.../photos/AeJb...` which is then fed to the photo media
 * endpoint.
 */
type SearchTextResponse = {
  places?: Array<{
    photos?: Array<{ name?: string }>;
  }>;
};

type WikiSearchResponse = {
  query?: { search?: Array<{ title: string }> };
};

type WikiSummaryResponse = {
  thumbnail?: { source: string };
  originalimage?: { source: string };
  /** Short tagline from Wikidata, e.g. "1937 novel by Kurban Said" or
   *  "Statue in Batumi, Georgia". We use this to reject summaries whose
   *  topic is clearly a non-place (a book, film, song, …) when the
   *  caller is looking for a physical attraction. */
  description?: string;
  type?: string;
  title?: string;
};

let lastPlacesPhotoLog = 0;

/**
 * Beka 2026-12-19: the Places daily limit ran out again, this time
 * through photos — 279 photo rows in ONE minute (19:56 UTC on 18 Dec),
 * datacentre "visitors" from SG/HK opening attraction pages in parallel.
 * Two things made it worse than it had to be:
 *  - after Google started answering 429, each request still tried both
 *    query variants and then recorded a 14-day MISS, so 73 places got
 *    pinned as "no photo" for two weeks for no reason of their own;
 *  - every Worker logged its own row once a minute.
 * Now: a refusal (429 quota, 403 billing/key, 5xx) pauses Google for
 * this Worker for 10 minutes, the lookup is marked "incomplete" so no
 * miss is recorded, and one row is logged per pause.
 */
const PLACES_PAUSE_MS = 10 * 60 * 1000;
let placesPausedUntil = 0;

/** Filled in by googlePhoto so the caller knows not to record a miss. */
type GoogleOutcome = { unavailable: boolean };

/** Log a refused Places call — at most once per pause per Worker. */
async function reportPlacesPhotoFailure(res: Response, query: string): Promise<void> {
  const detail = await res.text().catch(() => "");
  const now = Date.now();
  if (now - lastPlacesPhotoLog < PLACES_PAUSE_MS) return;
  lastPlacesPhotoLog = now;
  await logError({
    service: "google-places",
    route: "/api/photo",
    status: res.status,
    message: `Places searchText HTTP ${res.status}: ${detail.slice(0, 300)}`,
    context: { query: query.slice(0, 120) },
  });
}

/**
 * Google Places photo lookup. Tries multiple query variants because
 * Google's `findplacefromtext` is sensitive to query wording — a bare
 * Georgian name often misses, but adding the city ("ბოტანიკური ბაღი
 * Batumi") usually disambiguates well.
 */
async function googlePhoto(
  q: string,
  city: string | null,
  outcome?: GoogleOutcome,
): Promise<string | null> {
  // Short-circuit when GOOGLE_PLACES_KEY isn't set. The committed
  // literal that used to backstop this was removed in the pre-Capacitor
  // security pass; without the env var we just skip the Google path
  // and let Wikipedia (called earlier in the dispatch chain) carry the
  // lookup. That's already where 80%+ of attractions resolve.
  if (!GOOGLE_KEY) return null;
  // Google refused recently (quota, billing): don't ask again yet.
  if (Date.now() < placesPausedUntil) {
    if (outcome) outcome.unavailable = true;
    return null;
  }
  // Build query variants in priority order. If city is provided AND the
  // name doesn't already contain it, try "name + city" first.
  const variants: string[] = [];
  if (city && !q.toLowerCase().includes(city.toLowerCase())) {
    variants.push(`${q} ${city}`);
  }
  variants.push(q);

  for (const variant of variants) {
    // ── Places API (NEW). Migrated off `findplacefromtext` on
    // 2026-09-01 because Beka is moving the Google services to another
    // account, and Google froze the legacy Places API on 2025-03-01:
    // it CANNOT be enabled on a new Cloud project. Keeping the legacy
    // call would have meant every attraction photo silently stopping
    // the moment the new key went in, with a 403 that reads like a bad
    // key rather than a dead API.
    //
    // The old call passed `locationbias=ipbias` to cancel out the key's
    // region setting — Beka's project is registered in Georgia, so
    // unbiased legacy calls ranked Tbilisi matches above everything
    // (Liberty Bank for "Liberty Leading the People", a Tbilisi suburb
    // for "The Lacemaker"). The New API has no ipbias, and does not
    // apply the project's region as a ranking bias in the first place,
    // so simply omitting bias gives the globally-neutral behaviour we
    // were using ipbias to get back. The "name + city" variant still
    // carries the disambiguation.
    const searchRes = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": GOOGLE_KEY,
        // Photos only — the field mask is what Google bills on.
        "X-Goog-FieldMask": "places.photos",
      },
      body: JSON.stringify({
        textQuery: variant,
        maxResultCount: 1,
        languageCode: "en",
      }),
    });
    if (!searchRes.ok) {
      /* Beka 2026-11-29: Google refused every call from 11 November
       * (billing account closed) and photos quietly fell back to
       * Wikipedia with no trace anywhere. Now logged, once per pause
       * per Worker. A refusal is not "no photo": pause Google and tell
       * the caller, so no 14-day miss gets recorded for this place. */
      placesPausedUntil = Date.now() + PLACES_PAUSE_MS;
      if (outcome) outcome.unavailable = true;
      await reportPlacesPhotoFailure(searchRes, variant);
      return null;
    }

    const searchData = (await searchRes.json()) as SearchTextResponse;
    const photoName = searchData.places?.[0]?.photos?.[0]?.name;
    if (!photoName) continue;

    // `skipHttpRedirect=true` makes the media endpoint answer with JSON
    // carrying `photoUri` instead of a 302. Cleaner than the legacy
    // dance of reading a Location header off a manual redirect, and it
    // avoids depending on `redirect: "manual"` semantics inside a
    // Cloudflare Worker.
    const mediaRes = await fetch(
      `https://places.googleapis.com/v1/${photoName}/media` +
        `?maxWidthPx=600&skipHttpRedirect=true`,
      { headers: { "X-Goog-Api-Key": GOOGLE_KEY } },
    );
    if (!mediaRes.ok) {
      // GetPhotoMediaRequest has its own daily limit (also 300).
      if (mediaRes.status === 429 || mediaRes.status === 403 || mediaRes.status >= 500) {
        placesPausedUntil = Date.now() + PLACES_PAUSE_MS;
        if (outcome) outcome.unavailable = true;
        await reportPlacesPhotoFailure(mediaRes, variant);
        return null;
      }
      continue;
    }
    const media = (await mediaRes.json()) as { photoUri?: string };
    if (media.photoUri) return media.photoUri;
  }
  return null;
}

/**
 * Wikipedia fallback. Two-step strategy because Action API's pageimages
 * misses many articles that DO have lead images:
 *
 *   1. action=query&list=search → find the most relevant page title
 *   2. /api/rest_v1/page/summary/{title} → fetch summary which includes
 *      thumbnail more reliably (it returns lead image from infobox OR
 *      first image in the article body)
 *
 * Tries the user's language first, then English (much wider coverage).
 */
// Wikipedia API etiquette requires a descriptive User-Agent string
// per https://meta.wikimedia.org/wiki/User-Agent_policy. Without it
// requests get rate-limited or rejected outright with no body —
// which is exactly what hit Beka after the artwork-scope rollout
// (Cloudflare workers default to a generic UA that Wikipedia treats
// as a misbehaving bot). Identifies the app + a contact email so
// the foundation can reach us if we ever start hammering them.
const WIKI_USER_AGENT = "LokaliApp/1.0 (https://lokali.travel; contact@lokali.travel)";
const WIKI_HEADERS: HeadersInit = { "User-Agent": WIKI_USER_AGENT, Accept: "application/json" };

/**
 * Met Museum collection lookup. Their public API
 * (https://collectionapi.metmuseum.org/public/collection/v1) is
 * unauthenticated, generous on rate limits, and returns curator-
 * attributed photos of every object in the collection — the
 * authoritative source for any artwork actually held at the Met.
 *
 * Two-step:
 *   1. /search?q={name}&isHighlight=true → first-page list of
 *      objectIDs. The `isHighlight` filter keeps the candidates
 *      tight and biases toward the museum's signature works.
 *   2. /objects/{id} → full record including `primaryImage` and
 *      `primaryImageSmall`. We prefer the small one (~ 600 px wide,
 *      fast load, sized roughly like the highlight card thumbnail).
 *
 * Returns null on any miss / failure so the caller falls through
 * to Wikipedia just like before. Beka asked for the museum's own
 * site to take priority for accuracy — this is the first museum
 * to land; British Museum / Louvre / Tate can follow once we
 * confirm the Met path works in production.
 */
type MetSearchResponse = { total?: number; objectIDs?: number[] | null };
type MetObjectResponse = {
  primaryImage?: string;
  primaryImageSmall?: string;
  isHighlight?: boolean;
};

async function metMuseumPhoto(q: string): Promise<string | null> {
  try {
    const searchUrl =
      `https://collectionapi.metmuseum.org/public/collection/v1/search` +
      `?q=${encodeURIComponent(q)}&isHighlight=true`;
    const searchRes = await fetch(searchUrl);
    if (!searchRes.ok) return null;
    const searchData = (await searchRes.json()) as MetSearchResponse;
    const ids = searchData.objectIDs ?? [];
    if (!ids.length) return null;

    // Walk the first few candidates; the API ranks highlights by
    // relevance but the top match occasionally has no image (e.g.
    // an entry that's just a curator's note). Three retries is
    // plenty — most highlights resolve on the first hit.
    for (const id of ids.slice(0, 3)) {
      const objRes = await fetch(
        `https://collectionapi.metmuseum.org/public/collection/v1/objects/${id}`,
      );
      if (!objRes.ok) continue;
      const obj = (await objRes.json()) as MetObjectResponse;
      const url = obj.primaryImageSmall || obj.primaryImage;
      if (url) return url;
    }
  } catch {
    /* swallow — fall through to Wikipedia */
  }
  return null;
}

/**
 * Maps an arbitrary museum name to a known museum-specific photo
 * lookup. Returns null when we don't have a dedicated path for
 * the museum (most of them today — only Met is wired up so far).
 * Beka wants to expand this list; Louvre, British Museum, MoMA,
 * Tate, Uffizi, etc. all have programmatic image sources we can
 * add the same way.
 */
async function museumOwnPhoto(museum: string, q: string): Promise<string | null> {
  const m = museum.toLowerCase();
  // Met Museum — accept any name that mentions "metropolitan museum"
  // or "the met" (the dataset has it as "Metropolitan Museum of Art").
  if (m.includes("metropolitan museum") || /\bthe met\b/i.test(museum)) {
    return metMuseumPhoto(q);
  }
  return null;
}

type WikiLookupOpts = {
  /** Caller is looking up a museum artwork — flip accept/reject
   *  rules so paintings, sculptures, and drawings PASS (instead of
   *  being filtered out by the generic isNonPlaceTopic gate) and
   *  villages, towns, biblical sites, panoramas, museum-self
   *  articles are REJECTED. */
  isArtwork?: boolean;
  /** Name of the museum hosting the artwork. Used to reject
   *  Wikipedia hits that landed on the museum's own article
   *  (Beka caught the Louvre pyramid coming back as "The Flood"'s
   *  photo because "The Flood Louvre" full-text-search ranked the
   *  Louvre article ahead of Leonardo's drawing). */
  museumToReject?: string;
  /** Name of the artwork's artist. Used to reject Wikipedia hits
   *  that landed on the ARTIST's biography page (Beka caught
   *  "The Turkish Bath Ingres" → Ingres's portrait photo and
   *  "The Swing Fragonard" → Fragonard's sketch portrait, because
   *  full-text search ranks the painter's biography ahead of the
   *  painting when the query mashes work + artist together with
   *  no disambiguator). */
  artistToReject?: string;
};

async function wikipediaPhoto(
  q: string,
  lang: string,
  opts: WikiLookupOpts = {},
): Promise<string | null> {
  const langs = lang === "en" ? ["en"] : [lang, "en"];

  // Beka observed full-text search misfire: "The Lacemaker Louvre Paris"
  // ranked the Louvre's own Wikipedia page above Vermeer's painting
  // because the Louvre article mentions every famous work it holds,
  // and "Liberty Leading the People" matched a Tbilisi bank because
  // bare-text search ranks any page with "Liberty". Three-stage
  // strategy now tries the most-specific lookup first and only falls
  // back to the noisy text search if nothing else hits.
  //
  // Stage 1 — direct REST summary by exact title. Many famous artworks
  // have a Wikipedia page named exactly the artwork's English title.
  // The summary endpoint returns the lead image without a search step,
  // so disambiguation noise can't push the wrong page to the top.
  //
  // Stage 2 — `srsearch=intitle:"{name}"` requires the phrase in the
  // page title, filtering out any article that just MENTIONS the
  // term in its body (museums, banks, biographies). Helps for items
  // whose canonical Wikipedia title has a parenthetical disambiguator
  // ("The Lacemaker (Vermeer)", "Liberty Leading the People").
  //
  // Stage 3 — original full-text search. Last resort for items that
  // don't have their own article (very rare for top-30 highlights).
  for (const l of langs) {
    // Stage 1: bare exact-title lookup.
    const directTitle = q.trim().replace(/\s+/g, "_");
    const direct = await tryWikiSummary(l, directTitle, opts);
    if (direct) return direct;

    // Stage 2: intitle: phrase search.
    try {
      const intitleSearchUrl =
        `https://${l}.wikipedia.org/w/api.php` +
        `?action=query&format=json&list=search` +
        `&srsearch=${encodeURIComponent(`intitle:"${q}"`)}&srlimit=1&origin=*`;
      const intitleRes = await fetch(intitleSearchUrl, { headers: WIKI_HEADERS });
      if (intitleRes.ok) {
        const intitleData = (await intitleRes.json()) as WikiSearchResponse;
        const intitleTitle = intitleData.query?.search?.[0]?.title;
        // Relevance check — Beka caught Wikipedia's intitle: search
        // landing on a *related* page that happened to share a phrase
        // (e.g. "Burj Khalifa Dubai" matched "Burj Khalifa/Dubai
        // Mall Metro Station" because both phrases appear in the
        // station's full title — the metro photo came back). The
        // article title must share at least one significant word
        // (4+ chars, not a city qualifier) with the query, otherwise
        // we treat the hit as off-topic and fall through.
        if (intitleTitle && titleMatchesQuery(intitleTitle, q)) {
          const fromIntitle = await tryWikiSummary(l, intitleTitle, opts);
          if (fromIntitle) return fromIntitle;
        }
      }
    } catch {
      /* fall through */
    }

    // Stage 3: original full-text search (last resort).
    try {
      const searchUrl =
        `https://${l}.wikipedia.org/w/api.php` +
        `?action=query&format=json&list=search` +
        `&srsearch=${encodeURIComponent(q)}&srlimit=1&origin=*`;
      const searchRes = await fetch(searchUrl, { headers: WIKI_HEADERS });
      if (!searchRes.ok) continue;
      const searchData = (await searchRes.json()) as WikiSearchResponse;
      const title = searchData.query?.search?.[0]?.title;
      if (!title) continue;
      // Same relevance gate — full-text search routinely returns
      // country / continent articles when the query mentions a
      // region (e.g. "Al Fahidi Historical District Dubai" returned
      // "United Arab Emirates" and we shipped the UAE flag as the
      // hero image). Require at least one significant-word overlap.
      if (!titleMatchesQuery(title, q)) continue;
      const src = await tryWikiSummary(l, title, opts);
      if (src) return src;
    } catch {
      // try next language
    }
  }
  return null;
}

/**
 * Relevance gate for Wikipedia search hits. Returns true when the
 * matched article title shares at least one meaningful word (4+
 * chars, lowercase) with the user's query — meaningful here means
 * "not a stop-word, not a city/country qualifier we appended".
 *
 * The intent isn't strict semantic matching; it's a cheap filter
 * that catches the catastrophic misfires Beka kept reporting:
 *   - "Burj Khalifa Dubai"      → "Burj Khalifa/Dubai Mall Metro Station"
 *      (passes: shares "burj", "khalifa" — but those are weak
 *       discriminators because the station also has them in title;
 *       the relevance check alone won't catch this, but stage-1
 *       direct-title lookup will resolve "Burj_Khalifa" first
 *       and short-circuit before stage 2 runs.)
 *   - "Al Fahidi Historical District Dubai" → "United Arab Emirates"
 *      (rejects: no significant overlap; "Dubai" is excluded as a
 *       city qualifier; "Al", "of" too short; result discarded.)
 *
 * We strip city / country qualifiers from the query because those
 * were appended by us for disambiguation — they shouldn't count as
 * "relevance overlap" with a matched title that ALSO mentions the
 * country in a generic way.
 */
function titleMatchesQuery(title: string, query: string): boolean {
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "of",
    "in",
    "at",
    "on",
    "to",
    "from",
    "by",
    "an",
    "a",
    "is",
    "as",
    "or",
  ]);
  const significant = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !stopWords.has(w));
  const titleWords = new Set(significant(title));
  const queryWords = significant(query);
  if (queryWords.length === 0) return true; // unable to tell — don't reject
  return queryWords.some((w) => titleWords.has(w));
}

/**
 * Fetch the lead image for a single Wikipedia page by exact title.
 * Returns null on 404, disambiguation pages (no thumbnail), or any
 * other failure. Quiet on errors so the caller can keep trying
 * fallback strategies.
 *
 * `opts` carries scope-specific accept / reject rules. When
 * `opts.isArtwork` is true we INVERT several gates — paintings and
 * sculptures by an artist PASS instead of being filtered out, but
 * villages, towns, panoramic views, biblical sites, and the museum's
 * own article get rejected.
 */
async function tryWikiSummary(
  lang: string,
  title: string,
  opts: WikiLookupOpts = {},
): Promise<string | null> {
  try {
    const summaryUrl =
      `https://${lang}.wikipedia.org/api/rest_v1/page/summary/` + encodeURIComponent(title);
    const summaryRes = await fetch(summaryUrl, { headers: WIKI_HEADERS });
    if (!summaryRes.ok) return null;
    const summaryData = (await summaryRes.json()) as WikiSummaryResponse;
    // Skip disambiguation pages — their thumbnails are usually wrong
    // or absent; better to fall through to the next strategy and let
    // intitle: pick the most relevant disambiguated page.
    if (summaryData.type === "disambiguation") return null;

    if (opts.isArtwork) {
      // Artwork-scope rejections (Beka's bug catches, 2026-05-20):
      //
      // (a) Museum-self filter. "The Flood Louvre" full-text-search
      //     ranks the Louvre's own article ahead of Leonardo's
      //     drawing because the Louvre article mentions every famous
      //     work. The summary then returns the Louvre pyramid as
      //     the artwork's photo. Reject when the matched title
      //     points at the host museum OR a sibling architecture
      //     article (the Pyramid, the Palace, the Building) — Beka
      //     caught the rejection missing those siblings on his
      //     second pass ("The Lute Player Louvre" landed on the
      //     "Louvre Pyramid" article, which my exact-equality
      //     check failed to reject).
      if (
        opts.museumToReject &&
        summaryData.title &&
        isMuseumSelfHit(summaryData.title, opts.museumToReject)
      ) {
        return null;
      }
      // (a2) Artist-self filter. "The Turkish Bath Ingres" full-
      //      text-search lands on Wikipedia's biography of Ingres
      //      (lead image: a 19th-c portrait photo of the painter)
      //      instead of the painting article. "The Swing Fragonard"
      //      lands on Fragonard's biography (lead image: a sketch
      //      portrait of the artist). Reject when the matched title
      //      is the artist's own name.
      if (
        opts.artistToReject &&
        summaryData.title &&
        isArtistSelfHit(summaryData.title, opts.artistToReject)
      ) {
        return null;
      }
      // (a3) Generic biography filter. Even without knowing the
      //      artist's exact name, Wikipedia's REST description
      //      tags biographies with a year-range lifespan
      //      ("French Neoclassical painter (1780–1867)"). Reject
      //      any summary that looks like a person's bio.
      if (summaryData.description && isPersonBiography(summaryData.description)) {
        return null;
      }
      // (b) Wrong-topic-for-artwork filter. "The Wedding Feast at
      //     Cana" without disambiguation lands on the biblical
      //     village of Cana (described "Town in Northern Israel") →
      //     church photo. "The Calling of Saint Matthew" landed on
      //     a city panorama (description "View of Saint Petersburg")
      //     by the same fall-through. Reject summaries whose
      //     description tags them as a settlement, biblical site,
      //     country, region, or panoramic view when we're looking
      //     for a painting / sculpture / drawing.
      if (summaryData.description && isWrongTopicForArtwork(summaryData.description)) {
        return null;
      }
      // NOTE: we deliberately DO NOT run isNonPlaceTopic here — that
      // function rejects "painting by X" / "sculpture by X" /
      // "drawing of …" because the default caller wants a real
      // place. For artwork lookups those descriptions are exactly
      // what we want to ACCEPT. Beka caught "The Wedding Feast at
      // Cana" failing because Wikipedia's correct article carries
      // the description "1562-1563 painting by Veronese", which
      // isNonPlaceTopic blocklisted on "painting" — so the lookup
      // fell through to the biblical Cana village.
    } else if (
      summaryData.description &&
      (isNonPlaceTopic(summaryData.description) ||
        // Person-biography filter for PLACE lookups (Beka 2026-07-05):
        // "Sarpi" — the Georgian border village near Batumi — fell
        // through to the intitle:/full-text stages, which ranked the
        // biography of Paolo Sarpi (16th-century Venetian friar) first.
        // titleMatchesQuery passed it ("sarpi" overlaps), and the
        // result card showed a Renaissance engraving of a monk instead
        // of the seaside village. isPersonBiography already guards the
        // artwork path; places can never be people, so applying it
        // here is strictly safe.
        isPersonBiography(summaryData.description))
    ) {
      // Standard (non-artwork) path — skip novel/film/song/painting/
      // sculpture topics AND person biographies that happen to share
      // the name of a landmark.
      return null;
    }
    // Prefer the full-resolution `originalimage` over Wikipedia's
    // ~320px `thumbnail`. The thumbnail is enough for tiny result-
    // card icons but it visibly blurs when stretched into the
    // full-bleed city hero (440px tall × ~420px wide on the phone
    // frame, even higher on the desktop preview). Beka caught the
    // pixelation on Tbilisi / Rome / Istanbul landmark slides in
    // the new HeroCarousel. originalimage usually resolves to a
    // 2-4 MP commons file — sharp at any phone resolution, still
    // fine for the 240×96 result-card image because the browser
    // downscales cleanly.
    //
    // Fall back to thumbnail only when the article has no original
    // (rare — mostly disambiguation stubs we'd reject anyway).
    const url = summaryData.originalimage?.source ?? summaryData.thumbnail?.source ?? null;
    // Skip national flag images. Wikipedia's lead image for any
    // country / sovereign-territory article is the flag (filename
    // pattern "Flag_of_…"), and that's what got returned for English
    // city queries that happen to also be a country name —
    // "Singapore", "Monaco", "Vatican City". The card needs a city
    // photo, not a flag, so pretend this hit didn't exist and let
    // the next strategy (city-qualified search, full-text) try.
    if (url && /flag[_ ]of[_ ]/i.test(url)) return null;
    // Commons-only license gate. Wikipedia's `originalimage`
    // happily serves locally-uploaded fair-use images alongside
    // Commons-hosted free ones — fair-use covers movie posters,
    // album art, modern artworks under copyright, brand logos
    // and the like. Redistributing those in our app would be a
    // copyright issue. The URL itself tells us the license tier:
    //   Commons (CC / public domain): /wikipedia/commons/...
    //   Local fair-use:               /wikipedia/<lang>/...     ← reject
    // (Lovable code-review caught this — "Wikipedia REST returns
    // fair-use images; must filter or migrate to Commons API".)
    if (url && !/\/wikipedia\/commons\//.test(url)) return null;
    // Filename suitability gate — mirrors the gallery's looksLikePhoto
    // check (see api.photo-gallery.ts). Beka caught three failure
    // modes that this catches:
    //   - Old Town in Tbilisi → Wikipedia's "Old Tbilisi" article
    //     used Aivazovsky's 1869 painting as the hero image;
    //     filename contained "1869" → year-token reject.
    //   - Liberty Square in Tbilisi → article landed on a "Square"
    //     typographic logo (SVG, "logo" in filename) → extension
    //     and keyword reject.
    //   - Various landmark cards → 18th/19th century engravings of
    //     the place came back instead of modern photos; filenames
    //     carry "engraving", "lithograph", "1798", etc.
    // Non-artwork only: artworks legitimately ARE engravings /
    // lithographs / paintings, so applying this filter to them would
    // wrongly reject the actual museum-highlight images.
    if (url && !opts.isArtwork && !looksLikeUsablePhoto(url)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Returns true when a Wikipedia summary description points at a
 * non-physical topic (book, film, song, etc.). Used to dodge cover
 * art when our query was actually a landmark with the same name.
 *
 * The list mirrors Wikidata's common "instance of" tags surfaced in
 * REST summaries — additions welcome as Beka spots new false hits.
 */
function isNonPlaceTopic(description: string): boolean {
  const d = description.toLowerCase();
  return /\b(novel|book|short story|poem|epic|memoir|film|movie|tv series|television series|series by|series of|episode|song|single|album|ep by|studio album|video game|board game|opera|play|musical|painting|sculpture by|comic|manga|cartoon|podcast|band|song by|song from)\b/.test(
    d,
  );
}

/**
 * Mirror of `isNonPlaceTopic` but tuned for artwork lookups. Wikipedia
 * routinely returns settlement / region / panorama articles when an
 * artwork query falls through full-text search to a place that shares
 * the artwork's title. Examples Beka caught:
 *   - "The Wedding Feast at Cana" → "Town in Northern Israel" (Cana
 *     village) → church photo.
 *   - "The Calling of Saint Matthew" → "View of Saint Petersburg" →
 *     city panorama.
 * Reject any summary whose description tags it as one of these
 * geographic / panoramic topics; the caller falls through to the next
 * candidate query (`name painting`, `name sculpture`, …) which lands
 * on the actual artwork article.
 */
function isWrongTopicForArtwork(description: string): boolean {
  const d = description.toLowerCase();
  // Settlements + regions — towns / villages / cities / countries /
  // provinces. The artwork is never literally a settlement.
  if (
    /\b(village|town|city|capital|hamlet|borough|municipality|commune|county|province|region|country|district|prefecture|island|peninsula|archipelago|state in|nation in|nation of)\b/.test(
      d,
    )
  ) {
    return true;
  }
  // Aerial / panoramic views — Wikipedia tags cityscape photos as
  // "View of <city>" or "Panorama of <city>".
  if (/\b(view of|panorama of|panoramic view|aerial view|cityscape)\b/.test(d)) {
    return true;
  }
  // Biblical / religious narrative articles (separate from the
  // artwork they inspired). Cana, Bethlehem, Galilee, … all tag
  // themselves as biblical sites or events.
  if (
    /\b(biblical site|biblical event|biblical narrative|gospel passage|new testament event|old testament event)\b/.test(
      d,
    )
  ) {
    return true;
  }
  // Festivals + rituals — sometimes a Wikipedia article exists for
  // the religious feast a painting depicts, separate from the
  // painting itself.
  if (
    /\b(feast day|feast of|christian festival|religious festival|jewish festival|public holiday)\b/.test(
      d,
    )
  ) {
    return true;
  }
  // Films / albums / songs / novels / plays. Beka caught Wikipedia
  // returning "La Dentellière" (the 1981 Isabelle Huppert film) for
  // Vermeer's "The Lacemaker", and Santana's album "The Swing of
  // Delight" for Fragonard's "The Swing". These all carry descriptions
  // like "1981 film", "studio album by Santana", "1925 novel by
  // Fitzgerald". The artwork we want has descriptions like
  // "1665 painting by Johannes Vermeer" — we need to keep painting
  // (which is why this filter is separate from isNonPlaceTopic) but
  // reject any media-type that ISN'T a visual artwork.
  if (/\b(\d{4}\s+(?:film|movie|tv film|television film))\b/.test(d)) return true;
  if (
    /\b(album by|studio album|live album|compilation album|soundtrack|extended play|single by)\b/.test(
      d,
    )
  )
    return true;
  if (/\b(\d{4}\s+(?:novel|play|opera|musical|video game|comic|manga|short story|poem))\b/.test(d))
    return true;
  if (/\b(song by|song from|composition by|symphony by)\b/.test(d)) return true;
  // Music groups and bands. Beka caught "The Spinners" (Velázquez's
  // "Las Hilanderas") landing on Wikipedia's article for the Detroit
  // R&B group — the resulting hero photo was five musicians in white
  // suits, not the Prado canvas. Wikipedia summaries tag bands with
  // genre + format compounds: "American R&B group", "British boy band",
  // "Hip-hop trio", "Vocal quartet", etc.
  if (
    /\b(music group|musical group|vocal group|vocal trio|vocal quartet|vocal duo|vocal ensemble|vocal harmony group|rock band|pop band|punk band|metal band|jazz band|jazz ensemble|brass band|funk band|disco band|r ?& ?b group|r ?& ?b trio|r ?& ?b vocal|soul group|soul trio|hip[- ]hop group|hip[- ]hop trio|hip[- ]hop duo|boy band|girl group|boy group|girl band)\b/.test(
      d,
    )
  ) {
    return true;
  }
  // Real-world buildings the artwork DEPICTS (the artwork article and
  // the building article are separate Wikipedia pages). Beka caught
  // "Flatford Mill" returning the actual Suffolk watermill instead of
  // Constable's 1816-17 canvas. The building article describes the
  // physical site ("watermill in Suffolk, England"); the painting
  // article would say "1816-1817 oil painting by John Constable".
  // Reject building descriptions when the same description does NOT
  // also flag a visual-artwork medium — safest gate, doesn't filter
  // out architectural artworks that happen to be themselves famous
  // (e.g. the Sainte-Chapelle interior reproduced as illuminations).
  if (
    /\b(mill in|watermill|windmill|sawmill|manor in|manor house|country house|country estate|cottage in|farmhouse|townhouse|barn in|stable in|inn in|tavern in|warehouse in|factory in|building in|cathedral in|chapel in|church in|monastery in|abbey in|priory in|castle in|fortress in|tower in|bridge in|station in|theatre in|theater in|stadium in|opera house in|residence in|palace in|villa in|garden in|park in)\b/.test(
      d,
    ) &&
    !/\b(painting|sculpture|drawing|fresco|altarpiece|tapestry|engraving|lithograph|mural|watercolor|watercolour|illumination|illustration|etching|pastel|miniature|woodcut|print by|series of paintings|cycle of paintings)\b/.test(
      d,
    )
  ) {
    return true;
  }
  // Historical maps / atlases / charts. Beka caught "The Winged Bull
  // (Lamassu)" returning a Wikipedia map of the Achaemenid Empire —
  // full-text search ranked the historical map ahead of the Lamassu
  // article because the map article mentions winged bulls as imperial
  // iconography. Reject cartographic article descriptions.
  if (
    /\b(map of|atlas of|historical map|world map|map showing|chart of|map depicting|topographic map|administrative map|political map|geographic map|cartographic|empire in|kingdom in|caliphate in|dynasty in)\b/.test(
      d,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Normalise a Wikipedia title (or museum name) for case-insensitive,
 * whitespace-insensitive comparison. Strips diacritics, lowercases,
 * collapses spaces. Used to detect when an artwork's Wikipedia hit
 * actually pointed at the museum hosting it.
 */
function normaliseTitleSlug(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Detect whether a Wikipedia article title actually refers to the
 * museum itself (the building, the campus, the institution) rather
 * than to an artwork in its collection. Beka caught two failure
 * modes my first cut missed:
 *
 *   - Exact equality alone misses sibling architecture articles.
 *     "The Lute Player Louvre" → full-text matched the "Louvre
 *     Pyramid" article (a separate page from "Louvre"), and
 *     `title === "Louvre"` returned false → we shipped the
 *     pyramid as the painting's photo.
 *   - Foreign-language variants. "Musée du Louvre" is the French-
 *     wiki form; in some lookup paths we route there and get back
 *     that title.
 *
 * We accept the museum's name OR the museum's name plus a short
 * architecture / institution suffix as a reject. We also accept
 * common prefixes ("The Louvre", "Musée du Louvre").
 */
/**
 * Detect whether a Wikipedia article title is the ARTIST's own
 * biography rather than the artwork. Wikipedia stores painters under
 * pages like "Jean-Auguste-Dominique Ingres" or "Jean-Honoré
 * Fragonard". A naive "{Work} {Artist}" full-text-search ranks these
 * biographies above the painting article — Beka caught the Ingres
 * portrait coming back for "The Turkish Bath" and Fragonard's sketch
 * for "The Swing".
 *
 * Accept either:
 *   - exact name match (after diacritic / case normalisation), OR
 *   - title that ENDS with the artist's surname AND has 1-3 first-
 *     name tokens ahead of it (handles middle names, hyphenated
 *     given names: "Jean-Auguste-Dominique Ingres" → ends in
 *     "ingres", 3 extra tokens — accept).
 *
 * The artist string is typically the full name, so we also try the
 * trailing surname extracted from it.
 */
function isArtistSelfHit(title: string, artist: string): boolean {
  const t = normaliseTitleSlug(title);
  const a = normaliseTitleSlug(artist);
  if (!t || !a) return false;
  if (t === a) return true;
  // Last-word surname from the artist string ("Jean-Auguste-Dominique
  // Ingres" → "ingres"). Use it for endsWith / equality match.
  const surnameTokens = a.split(" ").filter(Boolean);
  const surname = surnameTokens[surnameTokens.length - 1] ?? "";
  if (!surname || surname.length < 4) return false;
  if (t === surname) return true;
  if (t.endsWith(` ${surname}`)) {
    const extra = t
      .slice(0, t.length - surname.length)
      .trim()
      .split(/\s+/);
    // Bios have 1–4 first-name tokens; artworks usually have 0
    // (bare title) or many (full phrase). Cap at 4 so a long
    // painting title that happens to end with the surname doesn't
    // get rejected.
    if (extra.length >= 1 && extra.length <= 4) return true;
  }
  return false;
}

/**
 * Reject Wikipedia summaries whose `description` field tags them
 * as a person's biography rather than an artwork. Wikidata
 * descriptions for biographies follow a tight pattern:
 *   - "French Neoclassical painter (1780–1867)"
 *   - "Italian Baroque painter (1593–1656)"
 *   - "Dutch Golden Age painter (b. 1632)"
 *
 * Painting-article descriptions instead read:
 *   - "Painting by Jean-Auguste-Dominique Ingres"
 *   - "1862 painting by Ingres"
 *   - "Oil on canvas painting by Caravaggio"
 *
 * The reliable discriminator is the year-range / "b. YYYY" / "d.
 * YYYY" pattern in parentheses, which biographies have and paintings
 * don't. We also catch "born YYYY" / "died YYYY" inline.
 */
function isPersonBiography(description: string): boolean {
  // (YYYY–YYYY), (YYYY-YYYY), (YYYY‒YYYY), (YYYY−YYYY) — any of the
  // common dash forms Wikipedia / Wikidata use for lifespans.
  if (/\(\s*\d{3,4}\s*[-–—‒−]\s*\d{3,4}\s*\)/.test(description)) return true;
  // (b. YYYY) or (d. YYYY) — "born" / "died" abbreviated forms.
  if (/\(\s*[bd]\.\s*\d{3,4}\b/i.test(description)) return true;
  // Inline "born YYYY" / "died YYYY" — less common but seen in
  // longer Wikidata blurbs.
  if (/\bborn\s+\d{3,4}\b/i.test(description)) return true;
  if (/\bdied\s+\d{3,4}\b/i.test(description)) return true;
  return false;
}

function isMuseumSelfHit(title: string, museum: string): boolean {
  const t = normaliseTitleSlug(title);
  const m = normaliseTitleSlug(museum);
  if (!t || !m) return false;
  if (t === m) return true;
  // Suffix variants — Wikipedia commonly splits famous museums
  // across separate articles for the institution and the building
  // ("Louvre" + "Louvre Pyramid" + "Louvre Palace"). Reject all of
  // those.
  const suffixes = [
    "pyramid",
    "palace",
    "museum",
    "building",
    "main building",
    "complex",
    "campus",
    "hall",
    "gallery",
    "courtyard",
    "entrance",
    "lobby",
    "exterior",
    "facade",
    "rotunda",
    "wing",
  ];
  for (const s of suffixes) {
    if (t === `${m} ${s}`) return true;
    if (t === `${s} ${m}`) return true;
  }
  // Prefix variants — "The Louvre", "Musée du Louvre", "The British
  // Museum", "The Met". We accept any title that ends with the
  // museum name AND has ≤ 3 extra words ahead of it (so a real
  // artwork title that happens to contain the museum's name in a
  // long phrase doesn't get rejected).
  if (t.endsWith(` ${m}`)) {
    const extra = t
      .slice(0, t.length - m.length)
      .trim()
      .split(/\s+/);
    if (extra.length <= 3) return true;
  }
  // Starts-with variant — "Louvre Museum exterior at night" etc.
  // Same ≤ 3 extra words guard.
  if (t.startsWith(`${m} `)) {
    const extra = t.slice(m.length).trim().split(/\s+/);
    if (extra.length <= 3) return true;
  }
  return false;
}

export const Route = createFileRoute("/api/photo")({
  server: {
    handlers: {
      OPTIONS: async () => corsPreflight(),
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get("q")?.trim();
        const lang = sanitizeWikiLang(url.searchParams.get("lang"), "ka");
        // City context — the original search query (e.g. "Batumi") helps
        // disambiguate generic names like "ბოტანიკური ბაღი" in Google.
        const city = url.searchParams.get("city")?.trim() || null;
        // Scope hint. "artwork" → skip Google Places entirely and go
        // straight to Wikipedia. Beka observed Google Places returning
        // Tbilisi-area matches for highlight names ("Liberty Leading
        // the People" → Liberty Bank, "The Lacemaker" → a Tbilisi
        // suburb) because the project's Places API key is regionally
        // biased and "city=Paris" alone wasn't strong enough to
        // override it. Artworks aren't places — Wikipedia is the
        // right source, period.
        const scope = url.searchParams.get("scope")?.trim() || null;
        // Museum context for artwork-scoped lookups. When we know
        // which museum an artwork belongs to (e.g. "Metropolitan
        // Museum of Art" for a Met highlight), try the museum's
        // own collection API first — Beka asked for those to take
        // priority because Wikipedia matches a wrong picture often
        // enough for canon-named artworks to be misleading.
        const museum = url.searchParams.get("museum")?.trim() || null;
        // Artist context for artwork-scoped lookups. When known, lets
        // /api/photo reject Wikipedia hits that landed on the artist's
        // own biography page — Beka caught "The Turkish Bath Ingres"
        // returning Ingres's portrait photo and "The Swing Fragonard"
        // returning Fragonard's sketch, both because full-text-search
        // ranks the painter's bio ahead of the painting article when
        // the query lumps work + artist together.
        const artist = url.searchParams.get("artist")?.trim() || null;
        /* `h=1`: the page has seen a person (tap, click, key, wheel —
         * src/lib/humanSignal.ts). Only then may a miss fall through to
         * PAID Google Places. Beka 2026-12-19: crawlers rendering
         * attraction pages from SG/HK used up the whole daily Places
         * limit through this endpoint. Without h=1 the lookup is
         * Wikipedia-only and, if that misses, nothing is recorded, so
         * the person who opens the page next still gets the Google try
         * (the client repeats the request with h=1 after the first
         * touch). Not a security boundary — anyone can add h=1 — just
         * the switch that keeps page-rendering crawlers off the bill. */
        const human = url.searchParams.get("h") === "1";
        const google: GoogleOutcome = { unavailable: false };
        /** True when Google was skipped or refused: a null is then not a real miss. */
        let lookupIncomplete = false;

        if (!q) {
          return corsJson({ url: null });
        }

        const cacheKey = `${scope ?? ""}:${lang}:${city ?? ""}:${museum ?? ""}:${artist ?? ""}:${q}`;
        if (cache.has(cacheKey)) {
          return corsJson({ url: cache.get(cacheKey) ?? null });
        }

        // Persistent Supabase cache — the per-worker in-memory cache
        // above only survives until the worker cold-starts. Without
        // this layer, every cold-worker request paid Google Places
        // $0.024 again even for attractions we'd looked up a thousand
        // times before. Now: first user pays once, every visitor
        // afterward (on any device, any worker) reads the URL from
        // Postgres in ~50 ms. Note we DON'T cache nulls — a server-
        // side fix or new image source shouldn't be pinned behind a
        // stale miss row.
        const persistentKey = {
          name: q,
          scope: scope ?? "",
          city: city ?? "",
          museum: museum ?? "",
        };
        const persistedEntry = await getCachedPhotoEntry(persistentKey);

        // ⚠️ COST GATE. A recorded, still-fresh miss short-circuits the
        // ENTIRE lookup chain — Met, Wikipedia and above all Google
        // Places. Before this existed, every photo-less attraction
        // re-ran the chain on every single page view, and Google bills
        // Text Search attempts (~$32/1,000) whether or not they match.
        // That is the mechanism behind the ~$1,500 bill in Aug 2026.
        // See PHOTO_MISS_TTL_MS in sharedCache.server.ts.
        //
        // `no-store` on the way out is deliberate and unchanged: the
        // BROWSER must not remember the null, so a lookup fix reaches
        // users immediately. Only the SERVER remembers it.
        if (persistedEntry?.miss) {
          return corsJson(
            { url: null },
            { headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } },
          );
        }

        const persistedRaw = persistedEntry?.url ?? null;
        // Rewrite legacy cache entries on read — rows written before
        // the Wikimedia thumb transformation landed will still hold
        // the full-resolution `originalimage` URL. Transforming on
        // read means existing users see the speed-up without us
        // having to wipe `cached_photos` and re-pay the lookup chain.
        const persisted = await toWikimediaThumb(persistedRaw);
        if (persisted) {
          cache.set(cacheKey, persisted);
          return corsJson(
            { url: persisted },
            {
              headers: {
                // 30 days — photo URLs at Wikimedia / lh3 (Google
                // Places CDN) are content-addressed, they don't
                // rotate. Bumped from 24 h after Beka caught the
                // re-fetch storms on every cold worker.
                "Cache-Control": "public, max-age=2592000, immutable",
              },
            },
          );
        }

        let photoUrl: string | null = null;
        const isArtwork = scope === "artwork";

        // Stage 0 (artworks only): museum's own collection API.
        // Currently only Met Museum is wired up — see museumOwnPhoto
        // for the dispatch and the planned-additions note.
        if (isArtwork && museum) {
          try {
            photoUrl = await museumOwnPhoto(museum, q);
          } catch {
            /* fall through to Wikipedia */
          }
        }

        // Stage 1 (everything): Wikipedia FIRST. Moved up from the
        // fallback slot per Beka's repeated reports — even with
        // `locationbias=ipbias` Google Places kept returning
        // Tbilisi-area lookalikes ("Grand Palace" → a local
        // restaurant; "The Lacemaker" → a residential street). The
        // bias is baked into the API key's project region in Google
        // Cloud Console, which ipbias doesn't override on every
        // request. Wikipedia is region-neutral and has high-quality
        // lead images for any place / artwork with an article — the
        // vast majority of attractions and museum highlights.
        //
        // ORDER MATTERS: try the BARE query first now (was: with-city
        // first). Famous attractions ("Burj Khalifa", "Eiffel Tower",
        // "Colosseum") have a Wikipedia article at exactly that bare
        // title — the direct REST summary returns the canonical hero
        // photo immediately, before any noisy intitle/fulltext search
        // can drag in a wrong-but-related article. Previously we
        // tried `q + city` first and intitle: matched
        // "Burj Khalifa/Dubai Mall Metro Station" → the wrong photo.
        // The city-qualified lookup is still useful for ambiguous
        // bare names like "Grand Palace" (a disambiguation page),
        // so we keep it as a fallback when bare misses.
        if (!photoUrl) {
          try {
            // Pass scope/museum context down to Wikipedia so the
            // summary handler can apply artwork-specific accept/
            // reject rules (paintings PASS, settlements / panoramas
            // / museum-self articles REJECT). Beka caught a
            // string of Caravaggio + Veronese highlights landing
            // on biblical villages / city panoramas / origami photos
            // because the lookup ran without this context.
            const wikiOpts: WikiLookupOpts = {
              isArtwork,
              museumToReject: museum ?? undefined,
              artistToReject: artist ?? undefined,
            };
            // PARENTHETICAL-INNER FAST PATH: when Claude emits a name
            // like "The Winged Bull (Lamassu)" (against the no-parens
            // prompt rule), the OUTER name routinely lands on a wrong
            // article (Beka caught a Persian-Empire historical map for
            // "The Winged Bull" outer) while the INNER name is usually
            // the canonical Wikipedia title ("Lamassu" resolves cleanly
            // to the Assyrian sculpture article). Try the inner as a
            // standalone query first when it looks like a canonical
            // proper-noun title (1-3 capitalized tokens, no descriptive
            // commas / "by"). The rest of the lookup chain still runs
            // if the inner misses.
            if (isArtwork) {
              const parenMatch = q.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
              if (parenMatch) {
                const inner = parenMatch[2].trim();
                const innerTokens = inner.split(/\s+/);
                const looksLikeCanonical =
                  innerTokens.length >= 1 &&
                  innerTokens.length <= 3 &&
                  /^\p{Lu}/u.test(inner) &&
                  !/^\d/.test(inner) &&
                  !/[,;:]|\bby\b|\bof\b/i.test(inner);
                if (looksLikeCanonical) {
                  photoUrl = await wikipediaPhoto(inner, lang, wikiOpts);
                }
              }
            }
            // ARTWORK-WITH-ARTIST FAST PATH: when we have an artist
            // (museum-highlights always passes one when it knows it),
            // the most reliable Wikipedia lookup is the artist-
            // disambiguated form Wikipedia itself uses for ambiguous
            // titles. Beka's catches that this fixes:
            //   - "The Spinners" alone landed on Wikipedia's Detroit
            //     R&B group, returning a black-and-white photo of
            //     five musicians; the painting article is at
            //     "Las Hilanderas" with an alternate redirect from
            //     "The Spinners (Velázquez)".
            //   - "Flatford Mill" alone landed on the real Suffolk
            //     watermill; Constable's painting article is at
            //     "Flatford Mill (Constable)".
            // We try the parenthetical-disambiguator form first, then
            // a bare "Artist Surname Title" combination, BEFORE
            // falling through to the bare title that mis-resolves.
            // The artist's last token is enough — Wikipedia
            // disambiguators use the surname ("(Vermeer)", "(El
            // Greco)", "(Velázquez)") rather than the full name.
            if (isArtwork && artist) {
              const artistTokens = artist.trim().split(/\s+/).filter(Boolean);
              const artistSurname = artistTokens[artistTokens.length - 1] ?? "";
              if (artistSurname && !q.toLowerCase().includes(artistSurname.toLowerCase())) {
                // 1a) "{Artwork} ({Surname})" — Wikipedia disambiguator
                //     form. Matches articles like
                //     "Flatford Mill (Constable)" exactly.
                photoUrl = await wikipediaPhoto(`${q} (${artistSurname})`, lang, wikiOpts);
                // 1b) "{Artist Full Name} {Artwork}" — for cases
                //     where Wikipedia stores the painting under a
                //     different canonical title, the full-text search
                //     with artist name as a prefix is very specific.
                if (!photoUrl) {
                  photoUrl = await wikipediaPhoto(`${artist} ${q}`, lang, wikiOpts);
                }
              }
            }
            // GENERIC-VOCABULARY FAST PATH (non-artwork only): when the
            // attraction name is made entirely of common nouns ("Old
            // Town", "Sulphur Baths", "Central Park", "Town Square"),
            // Wikipedia's lead image for the queried-city version
            // tends to be one of three things — and all three are
            // wrong for the user:
            //   (1) A panoramic / aerial view of the neighbourhood
            //       (Abanotubani article shows a Tbilisi skyline with
            //       the Mtkvari, not the iconic brick bath domes).
            //   (2) A 19th-century painting of the city by an Old
            //       Master (Old Tbilisi article uses Aivazovsky's 1869
            //       canvas as the hero).
            //   (3) Decorative typography for the bare term (Liberty
            //       Square landed on a Wikipedia "SQUARE" wordmark
            //       graphic).
            // Google Places, in contrast, returns tourist close-ups
            // of the actual landmark building — exactly what the
            // result card needs. Route generic-vocabulary names to
            // Google FIRST, fall through to Wikipedia only if Google
            // misses (or the key isn't set). Specific named landmarks
            // ("Eiffel Tower", "Mtatsminda Park", "Acropolis") still
            // go to Wikipedia first because they have canonical
            // articles with proper hero photos.
            if (
              !photoUrl &&
              !isArtwork &&
              city &&
              isGenericAttractionName(q) &&
              !q.toLowerCase().includes(city.toLowerCase())
            ) {
              if (human) {
                try {
                  photoUrl = await googlePhoto(q, city, google);
                } catch {
                  /* fall through to Wikipedia city-qualified search */
                }
              } else {
                lookupIncomplete = true;
              }
            }
            // Wikipedia city-qualified search — runs for generic
            // names that Google missed AND as the original
            // generic-fast-path (this is the previous behaviour, now
            // a fallback after Google for generic names).
            if (
              !photoUrl &&
              !isArtwork &&
              city &&
              isGenericAttractionName(q) &&
              !q.toLowerCase().includes(city.toLowerCase())
            ) {
              photoUrl = await wikipediaPhoto(`${q} ${city}`, lang, wikiOpts);
            }
            // 2) bare q — catches famous attractions with a canonical
            //    Wikipedia article at the exact title. Runs after the
            //    artwork+artist fast path so the Detroit R&B group
            //    no longer wins for "The Spinners".
            if (!photoUrl) {
              photoUrl = await wikipediaPhoto(q, lang, wikiOpts);
            }
            // 3) q + city — only if bare missed AND we have a city
            //    that isn't already part of the name. Helps when the
            //    bare title resolves to a disambiguation page (e.g.
            //    "Grand Palace") where the city qualifier picks the
            //    right one.
            if (!photoUrl && city && !q.toLowerCase().includes(city.toLowerCase())) {
              photoUrl = await wikipediaPhoto(`${q} ${city}`, lang, wikiOpts);
            }
          } catch (err) {
            /* fall through to Google Places (non-artwork) — but say
             * so. This single catch wraps the whole Wikipedia stage,
             * so before Beka's 2026-10-25 "log every type" it could
             * swallow a genuine outage (Wikimedia 429, a thrown bug
             * in wikipediaPhoto) and present it as "no photo found",
             * which is indistinguishable from a place that simply
             * has no picture. */
            const { message, kind } = describeThrown(err);
            await logError({
              service: "wikipedia",
              route: "/api/photo",
              kind,
              message,
              context: { query: q.slice(0, 120), lang, city, scope, artist, museum },
            });
          }
        }

        // Stage 2 (non-artworks only): Google Places as a fallback
        // for places Wikipedia doesn't cover (small businesses,
        // shops, viewpoints). Skipped for artworks — even the
        // fallback shouldn't pollute artwork lookups.
        if (!photoUrl && !isArtwork && !human) {
          // A crawler, or a person who has not touched the page yet —
          // Wikipedia only. See `human` above.
          lookupIncomplete = true;
        } else if (!photoUrl && !isArtwork) {
          try {
            photoUrl = await googlePhoto(q, city, google);
          } catch (err) {
            // give up — frontend will show the MapPin placeholder
            /* Logged because a Google key/quota/billing failure looks
             * EXACTLY like "this place has no photo" from the UI, and
             * that ambiguity is what let a billing problem run for
             * days. A run of these on one service is the signal. */
            const { message, kind } = describeThrown(err);
            await logError({
              service: "google-places",
              route: "/api/photo",
              kind,
              message,
              context: { query: q.slice(0, 120), city },
            });
          }
        }

        // Only cache successful lookups. Caching nulls (Wikipedia
        // miss, Google quota error) pinned the wrong answer for a
        // full day on every visitor — Beka caught it after the User-
        // Agent fix shipped: the highlights still showed no photos
        // because every browser was serving the pre-fix `{url:null}`
        // straight from disk cache for 24 h. Successful URLs cache
        // for 30 days; misses get short no-store responses so a
        // retry from any client picks up the corrected lookup
        // immediately.
        // Wikipedia thumb-URL re-write — drops file sizes from 2-6 MB
        // to ~150-300 KB for upload.wikimedia.org URLs while leaving
        // Google Places (`lh3.googleusercontent.com`) URLs untouched
        // because those are already constrained to `s1600-w600`.
        if (photoUrl) {
          photoUrl = await toWikimediaThumb(photoUrl);
        }
        // Track the upstream URL BEFORE the Azure mirror swaps it for
        // the blob URL — Beka wants the original Wikipedia / Google
        // Places URL stored in `cached_photos.source_url` so he can
        // periodically click through and QA whether the lookup picked
        // the right photo.
        const sourceUrl: string | null = photoUrl;
        // Azure Blob mirror — fetch the upstream bytes ONCE per photo
        // ever, upload them to our own blob container, and from this
        // point on hand out the blob URL instead of the upstream one.
        // Subsequent users skip Wikipedia / Google Places entirely —
        // no rate limits, no signed-URL expiry, no thumb-width
        // restriction. Fail-open: if the upload errors, we still
        // return the upstream URL so the user sees something.
        if (photoUrl && isAzureConfigured()) {
          try {
            const mirrored = await mirrorPhotoToBlob(photoUrl);
            if (mirrored) photoUrl = mirrored;
          } catch (err) {
            console.warn("[api.photo] Azure mirror failed", err);
            /* Falls through to the upstream URL, so the user still
             * sees a picture and nothing looks broken — which is why
             * the Azure storage account sitting disabled for days
             * (2026-10-11, billing) produced no signal at all. */
            const { message, kind } = describeThrown(err);
            await logError({
              service: "azure-blob",
              route: "/api/photo",
              kind,
              message: `mirror failed: ${message}`,
              context: { query: q.slice(0, 120), scope, city },
            });
          }
        }
        if (photoUrl) {
          // Per-worker in-memory cache (fast, resets on cold start).
          cache.set(cacheKey, photoUrl);
          // Persistent Supabase cache (survives worker / browser
          // restarts). MUST be awaited on Cloudflare Workers — the
          // platform cancels pending promises the moment Response is
          // returned, so an unawaited `void putCachedPhoto(...)` got
          // killed before it could write. The other tables
          // (cached_guides / cached_attractions) all await their
          // writes for the same reason; Beka caught the photo write
          // silently dropping rows when this one didn't.
          //
          // Cost: ~50-100 ms added before sending the URL back to
          // the user. Worth it — once written, every subsequent
          // visitor reads from Postgres in ~50 ms and skips the
          // ~12 s Wikipedia / Google round-trip.
          await putCachedPhoto(persistentKey, photoUrl, sourceUrl);
        } else if (lookupIncomplete || google.unavailable) {
          /* Google was skipped (no person yet) or refused (quota,
           * billing): this null says nothing about the place, so it is
           * NOT recorded — the next request tries again. Beka
           * 2026-12-19: recording these pinned 73 places as "no photo"
           * for 14 days after the limit ran out. */
        } else {
          // ⚠️ COST CONTROL — record the miss. Without this line the
          // whole chain (including a paid Google Places Text Search)
          // re-runs for every visitor to this place, forever. This is
          // the single change that stops the billing leak; see
          // PHOTO_MISS_TTL_MS in sharedCache.server.ts.
          //
          // Awaited for the same Cloudflare reason as the success
          // path: a floating promise is killed when Response returns,
          // which would silently write nothing — and "silently writes
          // nothing" is exactly how this cost $1,500 the first time.
          await putCachedPhotoMiss(persistentKey);
        }
        return corsJson(
          { url: photoUrl },
          {
            headers: {
              "Cache-Control": photoUrl
                ? // 30 days, immutable — Wikimedia / Google Places
                  // CDN URLs are content-addressed and don't rotate.
                  // Was 24 h previously, which produced re-fetch
                  // storms every cold worker on the same content.
                  "public, max-age=2592000, immutable"
                : "no-store, no-cache, must-revalidate",
            },
          },
        );
      },
    },
  },
});
