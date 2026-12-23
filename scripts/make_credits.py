#!/usr/bin/env python3
"""Photo credits page for the Lokali reels: public/about/photo-credits.html (short address: /credits).

    python scripts/make_credits.py          # rebuild the page from scripts/reel_credits.json

Every reel made from Wikimedia Commons photos gets one entry in reel_credits.json BEFORE it is posted;
the captions then only say "Photo credits: lokali.travel/credits" (Beka, 2026-12-23).
"""
import html, json, os, re, urllib.parse
H = os.path.dirname(os.path.abspath(__file__))
PUB = os.path.normpath(os.path.join(H, "..", "public"))
LIC = {"CC BY-SA 4.0": "by-sa/4.0", "CC BY-SA 3.0": "by-sa/3.0", "CC BY-SA 3.0 DE": "by-sa/3.0/de", "CC BY-SA 2.0": "by-sa/2.0",
       "CC BY 4.0": "by/4.0", "CC BY 3.0": "by/3.0", "CC BY 2.0": "by/2.0"}
e = lambda s: html.escape(s, quote=True)


def lic(n):
    if n in LIC:
        return f'<a href="https://creativecommons.org/licenses/{LIC[n]}/" rel="license noopener">{e(n)}</a>'
    if n == "CC0":
        return '<a href="https://creativecommons.org/publicdomain/zero/1.0/" rel="license noopener">CC0</a>'
    if n == "Public domain":
        return "Public domain"
    raise SystemExit(f"unknown licence {n!r}: add it to LIC")


def main():
    reels = json.load(open(os.path.join(H, "reel_credits.json"), encoding="utf-8"))["reels"]
    css = re.search(r"<style>.*?</style>", open(os.path.join(PUB, "about", "editorial-process.html"), encoding="utf-8").read(), re.S).group(0)
    secs = ""
    for r in reels:
        li = "".join(
            f'<li><a href="https://commons.wikimedia.org/wiki/File:{urllib.parse.quote(p["file"].replace(" ", "_"))}" rel="noopener">{e(p["file"])}</a>'
            f'<br>{e(p["author"])} &middot; {lic(p["license"])}</li>' for p in r["photos"])
        secs += f'<section>\n<h2 class="sec">{e(r["title"])}</h2>\n<ul class="cr">{li}</ul>\n</section>\n'
    url = "https://lokali.travel/about/photo-credits.html"
    page = f'''<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#110c08">
<title>Photo credits | Lokali</title>
<meta name="description" content="Authors and licences of the photos used in Lokali's short videos.">
<meta name="robots" content="noindex,follow">
<link rel="canonical" href="{url}">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Playfair+Display:ital,wght@0,500;0,600;1,500&display=swap" rel="stylesheet">
{css}
<style>.cr{{list-style:none}}.cr li{{padding:11px 0;border-bottom:1px solid var(--border);font-size:14px;color:var(--muted);overflow-wrap:anywhere}}.cr li:last-child{{border-bottom:0}}</style>
</head>
<body>
<div class="page">
<header class="topbar"><a class="brand" href="https://lokali.travel/">Lokali</a></header>
<h1>Photo credits</h1>
<div class="answer">Thank you to the photographers whose work appears in our short videos. The photos come from Wikimedia Commons. We cropped them to a vertical frame, darkened them where text sits on top, and added slow camera movement.</div>
<div class="cta-row"><a class="cta" href="https://lokali.travel/app?utm_source=web&amp;utm_medium=credits&amp;utm_campaign=reels"><span class="lbl"><b>Get the free Lokali app</b></span></a></div>
{secs}<section>
<h2 class="sec">Something missing?</h2>
<div class="tour"><p>If a credit is wrong or you would like a photo removed, write to <a href="mailto:contact@lokali.travel">contact@lokali.travel</a>.</p></div>
</section>
<footer><a href="https://lokali.travel">Lokali</a> &middot; <a href="https://lokali.travel/explore/index.html">All cities</a></footer>
</div>
</body>
</html>
'''
    out = os.path.join(PUB, "about", "photo-credits.html")
    with open(out + ".tmp", "w", encoding="utf-8", newline="\n") as fh:
        fh.write(page)
    os.replace(out + ".tmp", out)
    print(f"{out}: {len(reels)} videos, {sum(len(r['photos']) for r in reels)} photos")


if __name__ == "__main__":
    main()
