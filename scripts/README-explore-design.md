# /explore/ design system (lk-design)

Every /explore/ page uses the Lokali app look: shared stylesheet `public/explore/assets/lk-1.css`,
a full-width photo hero, photo cards, an app panel and the "Get the app" button on every page.

Files:
- `lk_sys.py`: tokens, CSS and card/topbar helpers
- `lk_l10n.py`: app-panel copy in 47 languages
- `lk_restyle.py`: re-skins any existing page (attraction, city hub, country; all templates and languages)
- `lk_home_scan.py` + `lk_home.py`: build the Explore home pages, `public/explore/index.html` and
  `public/explore/<lang>/index.html` (see "Explore home pages" below). `lk_index.py` is retired.

**Run order after any generator (gen.py, link-langs.py, a new language):**
1. Generate pages as before.
2. Run `lk_restyle.py` over the new or changed files. Pages that already carry
   `<meta name="lk-design">` are skipped, so it's safe to run over everything.
3. Rebuild the home pages: `python scripts/lk_home_scan.py <cache>` then `python scripts/lk_home.py <cache>`.

The restyler keeps the head, hreflang, canonical and JSON-LD byte-for-byte. It refuses to write
if the counts of alternates, ld+json or canonical change. It never invents text; non-English pages
reuse their own localized CTA, headings and footer.

## App card (lk-sheet), 2026-11-06

Every /explore/ attraction, city and country page in every language ends with
`<script src="/explore/assets/lk-sheet.js" defer></script>` (no `?v=`). The card's
settings (on/off, which page types, timing, hide-for-days) and its wording in all
47 page languages are the two blocks at the top of `public/explore/assets/lk-sheet.js`
— that file is the only place to edit; a push updates every page. The file is served
without Cache-Control, so browsers revalidate it (ETag) and pick up a change at once.
Test any page with `?lksheet=1`. Generators that write pages must append the same tag
(`gen_factory_en.SHEET` does).

v5 (2026-11-07): on attraction pages the card lists up to `nearbyCount` (3) places
within `nearbyMaxKm` (3 km), read from the page's own Nearby rail (`.rail .pcard`
name + "x.x km"). With none that close it says "{city}: more free audio guides in the
app." (`TEXT.<lang>.city`), using the page's JSON-LD `addressLocality`, else the last
breadcrumb link. Nothing is fetched; the card only repeats what the page already shows.

v6 (2026-11-07, iOS app approved): the store side follows the device — iPhone/iPad
(incl. iPadOS "Mac + touch") → Apple's official App Store badge, Android → Google Play,
laptop/desktop → QR (`assets/app-qr-explore.svg` → https://lokali.travel/app, which sends
each phone to its store) + both badges, any other device → both badges. Badge files:
`assets/app-store-badge.svg` (Apple's official black badge, self-hosted) and
`assets/google-play-badge.png`. Inside the iOS/Android app the card never shows
(`isNativePlatform()`), per Apple guideline 2.3.10.

v7 (2026-11-07): nearby places come from `assets/near/<lang>/<city>.json`, built by
`scripts/build-near-index.py` from every published attraction page (h1 + JSON-LD
coordinates): up to 5 pages within 3 km per page, same language first, topped up with
English pages when the language has fewer, noindex duplicates and the place itself
excluded. The card waits for that file (max 2 s) and falls back to the page's Nearby
rail. **Rerun `python scripts/build-near-index.py` after any page generation**, or new
pages will be missing from their neighbours' cards.

Page store buttons (2026-11-07, `SETTINGS.fixPageLinks`): lk-sheet.js also rewrites the pages'
own buttons — top-bar "Get the app", the #gpb pill, the blog CTA (all generated as Google Play
links) and the gold "Open / Get the Lokali app" buttons (which pointed at lokali.travel/) — to
the visitor's store: iPhone/iPad → App Store, Android → Google Play, else lokali.travel/app;
utm_* kept, clicks tracked as `page_cta_click`. Inside the app the store buttons are hidden and
on iPhone the #gpb pill (Google Play logo) is hidden. The generators now emit the Play link for
the gold buttons too (`gen_factory_en.store_url`); explore/index.html (lk_index.py) loads the
script for the same reason (it shows no card). The card itself shows after 5 s.

App screen in the card (2026-11-07): `assets/app/<city>.anim.webp` — animated WebP loops of
real app screens captured from lokali.travel (city screen → city page → a cached guide →
language picker; Paris: still + language picker; others: `cities`). 100–280 KB, loaded only
when the card shows; `SETTINGS.appAnimation = false` or the visitor's "reduce motion"
setting falls back to the still `<city>.webp`. Pages in the other 44 languages show the app
in their own language: `assets/app/lang/<lang>.anim.webp` (home → Hagia Sophia guide → language
picker, captured with the app set to that language; UI strings only from the bundled
ui-locales, /api/translate was blocked, so place names stay as the app shows them) + the
still `<lang>.webp`; the list is `SETTINGS.appLangs`. Blog pages get the card too (kind `blog`,
generic title, no nearby list); `scripts/soro-sync.py` writes the script tag into new posts.

## "Listen" buttons (2026-11-10, central since 2026-11-12)

Beka's rule: the buttons and the card are the same on every page, and changing them must never mean
editing pages. So each part lives in ONE file that every page loads (no `?v=`, ETag revalidation):

| what | file | change it and … |
|---|---|---|
| look (variant B: dark pill, gold ▶, drifting orange/gold sound waves) | `public/explore/assets/lk-listen.css` | every page changes at the next push |
| words, 47 languages, picked by the page language | `LK_LISTEN_TEXT` in `public/explore/assets/lk-sheet.js` | every page changes at the next push (the script rewrites the button text on load) |
| where the button goes (App Store / Play / lokali.travel/app, hidden in the app) | `fixStoreLinks()` in `lk-sheet.js` | same |
| the card (popup) | `lk-sheet.js` | same |

The page HTML carries the same words for search engines; `scripts/lk_listen.py` reads them from
`LK_LISTEN_TEXT`, so HTML and live text cannot drift. Rerunning `lk_listen.py run` after a wording
change is optional (it only refreshes what crawlers see). The button carries the page's own facts as
`data-kind`, `data-min` (the "Lokali audio guide" minutes, in the page language) and
`data-name` (English hubs); no `data-n` since 2026-11-13 (no counts, see below). Every page links
`/explore/assets/lk-listen.css` (explore pages, the explore index, the Journal). Wording as of 2026-11-13:

- top bar: `▶ Listen in app` (was "Get the app")
- attraction gold buttons: `▶ Listen to this guide` + `Free · 9 min · in the Lokali app`. The minutes
  are the page's own "Lokali audio guide" fact, copied as written in the page language. A page
  without that fact shows `Free · in the Lokali app`. On a computer the same button opens this
  guide in the web app (fixStoreLinks, `data-store="web"`), so listenText() ends its line with the
  `inbrowser` words instead: `Free · 9 min · in your browser` (Beka 2026-11-14). Phones keep
  "in the Lokali app" (their button opens the App Store / Google Play), and so does the HTML
  crawlers read.
- EN city hubs: `▶ Listen to Tbilisi guides` + `Free · in the Lokali app`; EN country hubs: `▶ Listen
  to guides in Georgia` + the same line. Other languages: `▶ Listen to the guides` (no city
  name, so no grammar cases to get wrong; the h1 right above already names the city).
- explore index: `▶ Listen to the guides` + `Free · 50+ languages · in the Lokali app`
- Journal (`.cta` and the install bar): `▶ Listen in app`

A bare "Play" was rejected on purpose: the button opens a store, so it says "in the app". Links,
`rel`, `target` and classes are kept (class `play` is added), so lk-sheet.js still sends each
visitor to their store and hides store links inside the app. The ▶ is `&#9654;&#xFE0E;` so iOS
does not draw the emoji. The bottom bar on phones (#gpb, generated as a Google Play pill) is rebuilt
by `storeBar()` in lk-sheet.js with both official badges, the visitor's store first (Beka 2026-11-13);
lk-listen.css keeps it invisible until then, so the old pill never flashes. The waves are two CSS
pseudo-elements with a tiny inline SVG (no images, ~3 KB for the whole file); "reduce motion"
visitors get them still. Journal pills use class `lkl`.

All generators call it before writing (`gen_factory_en.wr`, `gen_factory_hubs.wr`, `gen.wr`,
lk_restyle, lk_index, soro-sync), so new pages come out the same way. `build-explore-hub.mjs`
(Node) does not: pass its output through `python scripts/lk_listen.py run …` afterwards.
The existing tree (28,319 pages + 29 Journal pages) was converted with
`lk_listen.py list` / `run <list> <start> <end>` / `blog`. The transform is idempotent.

## No counts, "Updated" line at the bottom (lk_post.py, 2026-11-13)

Beka's rule: no numbers of guides, places, cities or countries on any page ("Tbilisi has 38 guides",
"70 free audio guides in Georgia, across 5 cities", "565 cities · 7,268 free guides", "190+ cities").
The collection grows every week, so any count is wrong soon after it is published. What stays: visit
times, audio minutes, distances, "#1" ranks, dates, "50+ languages", and `numberOfItems` in JSON-LD
(machine data the generators keep current).

`scripts/lk_post.py` is the last step for every /explore/ page: `finish(html, rel)` =
`lk_listen.apply()` + `lk_post.apply()`. All generators call it (`gen_factory_en.wr`,
`gen_factory_hubs.wr`, `gen.wr`, lk_restyle, lk_index); `build-explore-hub.mjs` (Node) does not,
so pass its output through `python scripts/lk_post.py run <list> <start> <end>` afterwards
(the list comes from `lk_listen.py list`). What it does, idempotently:

- hubs in every language: counts out of title, description, og/twitter, JSON-LD descriptions, lead,
  badge, tagline, eyebrows, the "See all N" button, the Listen subline; the stats boxes
  (`<div class="stats">`) and the "How many guides…?" FAQ (HTML and FAQPage JSON-LD) are removed.
  English sentences are rewritten (`EN_RULES`); other languages use rules built from their own hub
  templates (`XX_RULES`, `PAREN` for the shared "(7)" template), so nothing new had to be translated.
- the `✓ Updated <month> · how we write these guides` line moves to just above the footer.
- English country hubs: the city cards are a readable list (`.hub-list` / `.hub-card` in lk_sys.CSS)
  with no sight names copied from the city pages and no counts.
- the explore index (`INDEX_RULES`) and the app panel ("190+ cities" -> "No ticket · …").
- the Journal: `lk_post.blog()` (called by soro-sync.py on every page; `python scripts/lk_post.py blog`
  for existing posts) turns "more than 190 cities in 45 languages" into "cities around the world in
  50+ languages" and the CTA into "Free audio guides worldwide".

The SPA (`src/routes/__root.tsx`, `index.tsx`, `destinations.tsx`) and `public/about/editorial-process.html`
were changed by hand the same day; they carry no counts either.

## Explore home pages (lk_home.py, 2026-11-14)

Beka approved the new home (mockup 2026-11-14: lokali.travel style, "Near me", English first) and asked for
it in every language. One page per language: `/explore/index.html` (English, same URL as before) and
`/explore/<lang>/index.html` for every language in `scripts/lk_home_text.json` (43 today, each with its own
city pages). All of them carry the same hreflang set (+ x-default = English) and are listed, with that set,
in `public/sitemap-explore-home.xml` (linked from `sitemap.xml`).

    python scripts/lk_home_scan.py <cache> [lang | en@3/32 ...]   # reads the published pages; parallel, shardable
    python scripts/lk_home.py <cache> [lang ...]                   # writes the pages + data files

The scan reads every published page once (h1, og:image, lead, story length, JSON-LD coordinates, type,
breadcrumbs, hreflang). First reads on the OneDrive folder are slow (~30 pages/s from Windows Python, far
slower through the Linux mount), so run it on Windows in shards that fit the tool time limit. Nothing comes
from the database: the home pages only show what a visitor can already open.

| part | where it comes from |
|---|---|
| copy (title, hero, sections, FAQ, Near me messages) | `scripts/lk_home_text.json`, one block per language (translated in-session 2026-11-14, no paid API) |
| app block wording | `lk_l10n.L10N` (the app panel every page already uses) |
| Listen button and top-bar text | `LK_LISTEN_TEXT` in `lk-sheet.js` (`langs` added for all 47 languages) |
| look | `public/explore/assets/lk-home.css` (on top of lk-1.css + lk-listen.css) |
| behaviour (search, Near me, tabs, collections, place of the day, store badge per device) | `public/explore/assets/lk-home.js` |
| page data for the script | `<script id="lk-home-data">` in each page |

Sections: hero (city photos, Listen, Browse cities) · search + **Near me** · How it works · Place of the day ·
Travel by region (English: countries; other languages: their own city pages, biggest region first) ·
Cities to start with · Collections (two rails open, the rest behind tiles) · the app (badges, QR on computers,
the app animation in the page language) · Journal (English only, the three newest posts on blog.html) · FAQ
(+ FAQPage JSON-LD) · All cities A–Z · footer.

Choices, all from the pages themselves:
- Collections = the old index's editorial themes (`THEMES`): famous places first, filled by the page's own
  "type"; other languages show the same places through the English pages' hreflang links, then their own
  pages of that type (via their English twin). A rail needs 6 places (5 in other languages).
- A place is only featured (rails, place of the day) when its page has its story (≥300 characters) or a long
  lead. Place of the day: up to 14 candidates, one per theme in turn; the build shows today's, lk-home.js
  keeps it current by date, so no rebuild is needed for it to change.
- Two city pages with one name (e.g. `sanliurfa` / `şanlıurfa`) are listed once (indexable first).

Data files (rewritten by every run):
- `/explore/search-index.json` — English: cities (with country), countries, places.
- `/explore/assets/search/<lang>.json` — the language's own cities and places; `e` = the English twin, so
  the page can add the English list without showing a place twice (English results carry "· EN").
- `/explore/assets/geo/<lang>.json` — Near me: `c` = cities `[name, slug, lat, lng]` (median of their
  places), `p` = places `[lat, lng, name, "city/slug", city index(, English twin)]`. Places more than 80 km
  from their city are left out (doubtful coordinates, same rule as build-near-index.py). The browser asks
  for the position, loads the language file + English, and lists up to 8 places within 50 km (one place
  with two pages is listed once); with none, the 4 nearest cities. The position never leaves the device.

Other languages' pages link "Explore" (top bar, breadcrumb, footer) to their own home: `lk_post.apply`
rewrites `/explore/index.html` to `/explore/<lang>/index.html` for every language in lk_home_text.json, so
new pages get it from their generator. The existing pages of all 43 languages (≈12,500 files with their
folder twins) got the same replace on 2026-11-14 as a plain one-time pass, so nothing else in them changed.

Rerun both scripts after adding pages, a language (add its block to lk_home_text.json first) or a Journal post
you want on the English home.

Search lists (2026-11-29, content-factory wave 3): entries now use site-relative URLs (`/explore/...`) and
places carry no photo (cities and countries keep theirs; lk-home.js shows a pin instead). With wave 3 in it
the English list had passed 10 MB; it is ~4 MB now and is only fetched when the search box gets focus.
The home pages were rebuilt from the scan caches plus a scan of the wave-3 pages (the new pages and hubs are
in search, Near me and the A–Z even though they are held out of the sitemap).

## Social links in the footer (2026-12-24)

Every static page (/explore/, the Explore home pages, the Journal) gets a row of social icons
(Facebook, Instagram, TikTok, Pinterest, YouTube) appended to its `<footer>` by
`public/explore/assets/lk-sheet.js` (`LK_SOCIAL`, top of the file). No page HTML contains it, so
no regeneration is needed to change it. Grey icons, brand colour on hover; "Follow Lokali" label on
English pages only. The same list lives in `src/components/SocialLinks.tsx` (Profile → About) and in
the Organization `sameAs` in `src/routes/index.tsx` — keep all three in sync.
