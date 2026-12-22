# -*- coding: utf-8 -*-
"""Decide which /explore/ pages Google may index. The list is scripts/google-keep.json.

WHY (2026-12-23). On 2026-11-27 Google stopped showing the whole domain (clicks 20 -> 1 in
one day, impressions ~1,000 -> ~20 a day, the brand query included) while 6.3K pages stayed
indexed, with no manual action, security issue, removal request or crawl error. About 37,800
near-template pages were open to Google on a new domain with no external links Search Console
knows of; in three months only 2,114 English pages had been shown even once. Google's spam
policy on scaled content says to exclude such pages from Search.

WHAT IT DOES (idempotent, reversible, nothing is deleted)
  1. every /explore/ page that is NOT in google-keep.json gets
         <meta name="googlebot" content="noindex, follow">
     right after its canonical. The tag speaks to Google only: visitors, the app, Bing, and the
     AI crawlers keep every page. Folder twins (<slug>/index.html) get the same edit, so they stay
     byte-identical and scripts/publish-assets.ts keeps leaving them out of the publish.
  2. a page that IS in the list loses that tag (this is how a page is released) and drops the
     hreflang lines that point at pages Google may not index.
  3. sitemap-explore.xml and sitemap-explore-home.xml keep only listed pages, with the same
     hreflang as the pages.
  4. sitemap-recrawl.xml (temporary) lists the pages that were in the sitemap until now, so Google
     comes back and reads the new tag. Submit it once in Search Console; delete it when "Excluded
     by 'noindex' tag" stops growing. It is not linked from sitemap.xml or robots.txt.

Pages with <meta name="robots" content="noindex..."> are left alone.
llms.txt is not touched: it is not for Google.

RUN IT AFTER ANY GENERATOR OR link-langs.py. A page nobody listed is closed to Google by default.
To release pages: add their rels to google-keep.json, run link-langs.py (it puts them back in the
sitemap), then this, commit, publish.

  python3 scripts/google-index.py --dry-run
  python3 scripts/google-index.py
  python3 scripts/google-index.py --release-all     # full rollback of the tags (sitemaps: git revert)
"""
import collections, datetime, html, json, os, re, sys
import urllib.parse as up

HERE = os.path.dirname(os.path.abspath(__file__))
PUB = os.path.join(os.path.dirname(HERE), "public")
EXP = os.path.join(PUB, "explore")
BASE = "https://lokali.travel/explore/"
DRY = "--dry-run" in sys.argv
RELEASE_ALL = "--release-all" in sys.argv

TAG = '<meta name="googlebot" content="noindex, follow">'
TAG_RE = re.compile(r'\n?<meta name="googlebot" content="[^"]*">')
CANON = re.compile(r'<link rel="canonical" href="([^"]*)"\s*/?>')
ROBOTS_NOINDEX = re.compile(r'<meta name="robots" content="[^"]*noindex', re.I)
ALT = re.compile(r'<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\s*/?>\n?')
XALT = re.compile(r'[ \t]*<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\s*/>\n?')

keep = set(json.load(open(os.path.join(HERE, "google-keep.json"), encoding="utf-8"))["pages"])


def rel_of(url):
    """URL -> path under /explore/ ("" when it is not an /explore/ page)"""
    u = up.unquote(html.unescape(url))
    return u[len(BASE):] if u.startswith(BASE) else ""


def listed(rel):
    return RELEASE_ALL or rel in keep


def rd(p):
    with open(p, encoding="utf-8", newline="") as fh:
        return fh.read()


def wr(p, text):
    if DRY:
        return
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)
    os.replace(tmp, p)


def trim_alternates(head):
    """drop hreflang lines to unlisted pages; a group of one carries none (link-langs.py rule)"""
    alts = ALT.findall(head)
    if not alts or RELEASE_ALL:
        return head
    ok = [(l, h) for l, h in alts if listed(rel_of(h))]
    if len(ok) == len(alts):
        return head
    many = len({l for l, _ in ok if l != "x-default"}) >= 2
    return ALT.sub(lambda m: m.group(0) if many and listed(rel_of(m.group(2))) else "", head)


stat = collections.Counter()
seen = set()
for d, _, names in os.walk(EXP):
    for n in sorted(names):
        if not n.endswith(".html"):
            continue
        path = os.path.join(d, n)
        rel = os.path.relpath(path, EXP).replace(os.sep, "/")
        s = rd(path)
        end = s.find("</head>")
        head, rest = s[:end], s[end:]
        if ROBOTS_NOINDEX.search(head):
            stat["already noindex for everyone"] += 1
            continue
        m = CANON.search(head)
        if not m:
            stat["! no canonical, left alone"] += 1
            print("  ! no canonical:", rel)
            continue
        new = TAG_RE.sub("", head)
        # a folder twin or alias follows the page it names as canonical
        target = rel_of(m.group(1)) or rel
        if listed(target):
            seen.add(rel)
            stat["open to Google" if target == rel else "alias of an open page"] += 1
            new = trim_alternates(new)
        else:
            stat["closed to Google" if target == rel else "alias of a closed page"] += 1
            m = CANON.search(new)
            new = new[: m.end()] + "\n" + TAG + new[m.end():]
        if new != head:
            stat["files changed"] += 1
            wr(path, new + rest)

for k, v in sorted(stat.items()):
    print(f"{v:7}  {k}")
missing = sorted(keep - seen)
if missing:
    print("! listed but missing or noindex:", len(missing), missing[:10])

if RELEASE_ALL:
    print("sitemaps not touched: restore them with git")
    sys.exit(0)

# ---------------------------------------------------------------- sitemaps
dropped = []
for name in ("sitemap-explore.xml", "sitemap-explore-home.xml"):
    p = os.path.join(PUB, name)
    sm = rd(p)
    first = re.search(r"[ \t]*<url>", sm).start()
    last = sm.rindex("</url>") + len("</url>")
    out = []
    blocks = re.findall(r"[ \t]*<url>.*?</url>\n?", sm[first:last], re.S)
    for b in blocks:
        loc = re.search(r"<loc>([^<]+)</loc>", b).group(1)
        rel = rel_of(loc)
        if rel and not listed(rel):
            dropped.append(loc)
            continue
        alts = XALT.findall(b)
        ok = [(l, h) for l, h in alts if not rel_of(h) or listed(rel_of(h))]
        if len(ok) != len(alts):
            many = len({l for l, _ in ok if l != "x-default"}) >= 2
            b = XALT.sub(lambda m: m.group(0) if many and listed(rel_of(m.group(2))) else "", b)
        out.append(b if b.endswith("\n") else b + "\n")
    print(f"{name}: {len(blocks)} -> {len(out)} urls")
    wr(p, sm[:first] + "".join(out) + sm[last:].lstrip("\n"))

RECRAWL = os.path.join(PUB, "sitemap-recrawl.xml")
if dropped and not os.path.exists(RECRAWL):  # written once: its lastmod is the day the tag went in
    today = datetime.date.today().isoformat()
    body = "".join(f"  <url><loc>{u}</loc><lastmod>{today}</lastmod></url>\n" for u in dropped)
    wr(RECRAWL,
       '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
       + body + "</urlset>\n")
    print(f"sitemap-recrawl.xml: {len(dropped)} urls")
print("DRY RUN, nothing written" if DRY else "written")
