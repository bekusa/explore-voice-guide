import json, glob, html, os, sys, urllib.parse
R = sys.argv[1]; OUT = sys.argv[2]
def load(p):
    try: return json.load(open(p))
    except Exception: return None
def e(x): return html.escape(str(x if x is not None else ""))
units = []
for d in sorted(glob.glob(os.path.join(R, "*"))):
    s = load(os.path.join(d, "unit.summary.json"))
    if not s: continue
    s["_text"] = load(os.path.join(d, "text.json")) or {}
    s["_photos"] = load(os.path.join(d, "photos.json")) or {}
    s["_geo"] = load(os.path.join(d, "geo.json")) or {}
    s["_review"] = load(os.path.join(d, "review.json")) or {}
    units.append(s)
units.sort(key=lambda u: u["n"])
def vclass(v):
    v = v.upper()
    return "fixed" if v.startswith("FIXED") else "regen" if v.startswith("REGEN") else "review"
cards = []
for u in units:
    t = u["_text"]; g = u["_geo"]; p = u["_photos"]
    finds = t.get("findings") or []
    frows = []
    for f in finds[:14]:
        if not isinstance(f, dict): continue
        ev = f.get("evidence_url") or f.get("evidenceUrl") or ""
        frows.append(f"<tr><td>{e(f.get('check'))}</td><td>{e(f.get('level',''))}</td><td>{e(f.get('detail',''))[:400]}"
                     + (f"<div class=ba><span class=b>{e(f.get('before',''))[:300]}</span> → <span class=a>{e(f.get('after',''))[:300]}</span></div>" if f.get('before') or f.get('after') else "")
                     + (f"<div class=q>“{e(f.get('quote',''))[:240]}” <a href='{e(ev)}'>source</a></div>" if f.get('quote') or ev else "") + "</td></tr>")
    sb, sa = t.get("style_before") or {}, t.get("style_after") or {}
    def sm(x): return f"words {x.get('words','?')}, ¶ {x.get('paragraphs','?')}, median {x.get('medianSentence','?')}, >22w {round(100*x.get('shareOver22',0)) if isinstance(x.get('shareOver22'),(int,float)) else '?'}%, Flesch {x.get('flesch','?')}" if x else "—"
    c = g.get("coords") or {}
    def ml(ll, label):
        if not ll: return "—"
        return f"<a href='https://www.google.com/maps/search/?api=1&query={ll['lat']},{ll['lng']}'>{label} {ll['lat']:.5f}, {ll['lng']:.5f}</a>"
    hours = g.get("hours") or {}
    final = p.get("final") or []
    thumbs = []
    for x in final[:5]:
        if not x: continue
        src = x if "lokaliphotos" in x else ("https://commons.wikimedia.org/wiki/Special:FilePath/" + urllib.parse.quote(x.split("/")[-1].replace("File:","")) + "?width=300" if "wikimedia" in x or "/" not in x else x)
        thumbs.append(f"<a href='{e(x)}'><img loading=lazy src='{e(src)}' alt=''></a>")
    rv = u["_review"]
    sev = {"FIXED":"რომ ჩაწერილიყო: ტექსტის დონე 0–1 → თარგმანები რჩება; 2–3 → არაინგლისური თარგმანები წაიშლება და თავიდან ითარგმნება"}
    cards.append(f"""
<section class="card {vclass(u['verdict'])}" id="u{u['n']}">
 <h2>{u['n']}. {e(u['name'])} <small>{e(u.get('city',''))} · {e(u.get('qid') or 'no QID')}</small></h2>
 <p class=verdict><b>{e(u['verdict'])}</b> — {e(u.get('reason') or u.get('reviewer') or '')}</p>
 <details open><summary>Text — level {e((u.get('text') or {}).get('level','?'))} · words {e((u.get('text') or {}).get('words',''))}</summary>
  <p class=muted>Style before: {e(sm(sb))}<br>Style after: {e(sm(sa))}</p>
  <table class=f><tr><th>check</th><th>lvl</th><th>finding · before → after · evidence</th></tr>{''.join(frows) or '<tr><td colspan=3>see unit summary</td></tr>'}</table>
 </details>
 <details><summary>Map pin & hours</summary>
  <p>Action: <b>{e(c.get('action','?'))}</b> (level {e(c.get('level','?'))}, moved {e(c.get('movedKm',0))} km, threshold {e(c.get('thresholdM','?'))} m, sources agreeing: {e(', '.join(c.get('sourcesAgreeing') or []))})<br>
  Before: {ml(c.get('before'),'pin')} · After: {ml(c.get('after'),'pin')}<br>
  Maps link by name: <a href="https://www.google.com/maps/search/?api=1&query={urllib.parse.quote(g.get('mapsQuery',''))}">{e(g.get('mapsQuery',''))}</a><br>
  Hours rows: {e(hours.get('rows',0))}, wrong matches: {e(len(hours.get('wrong') or []))}, OSM: {e(hours.get('osmOpeningHours') or '—')}</p>
 </details>
 <details open><summary>Photos — final {len(final)} slide(s)</summary><div class=thumbs>{''.join(thumbs) or '<i>none</i>'}</div>
  <pre>{e(json.dumps(u.get('photos'), ensure_ascii=False, indent=1))[:1500]}</pre></details>
 <details><summary>Aliases, duplicates, reviewer</summary><pre>{e(json.dumps({k:u.get(k) for k in ('aliases','duplicate','duplicates','keys','HOMONYM_CONTAMINATION','desc_patch','recommendation','code_fixed','lessons') if u.get(k)}, ensure_ascii=False, indent=1))[:3000]}</pre>
  <p>Reviewer: confirm={e(rv.get('confirm'))} flip={e(rv.get('flip_to'))}</p></details>
</section>""")
tally = {}
for u in units: tally[vclass(u['verdict'])] = tally.get(vclass(u['verdict']),0)+1
head = open(os.path.join(R, "..", "REPORT-ka.html.part")).read() if os.path.exists(os.path.join(R, "..", "REPORT-ka.html.part")) else ""
doc = f"""<!doctype html><html lang=ka><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Content QA pilot review</title>
<style>
:root{{--bg:#fbfaf7;--fg:#1d1d1b;--muted:#6b6b66;--card:#fff;--line:#e4e1da;--fixed:#2f7d4f;--regen:#b86b00;--review:#b3261e}}
@media (prefers-color-scheme:dark){{:root:not([data-theme=light]){{--bg:#151514;--fg:#ecebe6;--muted:#a3a29b;--card:#1f1f1d;--line:#34332f}}}}
body{{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Noto Sans Georgian",sans-serif;margin:0;padding:16px;max-width:1100px;margin:auto}}
h1{{font-size:22px}} h2{{font-size:18px;margin:.2em 0}} small{{color:var(--muted);font-weight:400}}
.card{{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--review);border-radius:8px;padding:12px 14px;margin:14px 0}}
.card.fixed{{border-left-color:var(--fixed)}} .card.regen{{border-left-color:var(--regen)}}
.muted{{color:var(--muted)}} table.f{{width:100%;border-collapse:collapse;font-size:13px}} .f td,.f th{{border-top:1px solid var(--line);padding:4px;vertical-align:top;text-align:left}}
.ba{{margin-top:3px}} .b{{text-decoration:line-through;color:var(--review)}} .a{{color:var(--fixed)}} .q{{color:var(--muted);font-style:italic}}
.thumbs img{{height:110px;margin:3px;border-radius:4px;border:1px solid var(--line)}} pre{{white-space:pre-wrap;font-size:12px;overflow-x:auto}}
.tally span{{display:inline-block;margin-right:12px}} a{{color:inherit}}
</style></head><body>
<h1>Lokali · Content QA — Phase 1 pilot (20 units, dry run)</h1>
<p class=tally><span style="color:var(--fixed)">FIXED {tally.get('fixed',0)}</span><span style="color:var(--regen)">REGENERATE {tally.get('regen',0)}</span><span style="color:var(--review)">REVIEW {tally.get('review',0)}</span> · nothing was written to the app tables.</p>
{head}
{''.join(cards)}
</body></html>"""
open(OUT, "w").write(doc)
print(OUT, len(doc))
