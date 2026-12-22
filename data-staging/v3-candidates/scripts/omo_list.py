# -*- coding: utf-8 -*-
"""Crawl the PBoC open-market-operations announcement list (read-only, gentle).
Usage: python omo_list.py <work_dir> [stop_before_date=2012-12-01]
Writes <work>/omo_list.json : [{id, href, title, date}]
"""
import sys, os, re, json, time, datetime as dt
import requests

WORK = sys.argv[1]
STOP_BEFORE = sys.argv[2] if len(sys.argv) > 2 else '2012-12-01'
BASE = 'https://www.pbc.gov.cn'
COL = '/zhengcehuobisi/125207/125213/125431/125475/'
H = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
     'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9'}
PAT = re.compile(r'<a[^>]+href="(' + re.escape(COL) + r'(\d+)/index\.html)"[^>]*>(.*?)</a>\s*</font>\s*<span class="hui12">(\d{4}-\d\d-\d\d)</span>', re.S)
S = requests.Session(); S.headers.update(H)
STATS = dict(requests=0, retries=0, failed=0)


def get(url):
    delay = 3
    for attempt in range(1, 7):
        STATS['requests'] += 1
        try:
            r = S.get(url, timeout=30, allow_redirects=True)
            if r.status_code == 200:
                h = r.content.decode('utf-8', errors='replace')
                if 'hui12' in h:
                    return h
            code = r.status_code
        except Exception as e:
            code = repr(e)[:80]
        STATS['retries'] += 1
        print(f'  retry {attempt} {url}: {code}; sleep {delay}s', flush=True)
        time.sleep(delay); delay = min(delay * 2, 60)
    STATS['failed'] += 1
    return None


def txt(s):
    return re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', '', s)).strip()


t0 = time.time()
recs = []
pages = 0
for p in range(1, 400):
    url = BASE + COL + ('index.html' if p == 1 else f'17081-{p}.html')
    h = get(url)
    if h is None:
        print('STOP unreachable page', p); break
    found = PAT.findall(h)
    if not found:
        print('STOP no items page', p, len(h)); break
    pages += 1
    for href, xid, inner, d in found:
        recs.append(dict(id=xid, href=href, title=txt(inner), date=d, page=p))
    oldest = min(x[3] for x in found)
    if p % 20 == 0 or p == 1:
        print(f'page {p}: {len(found)} items, oldest {oldest}, total {len(recs)}, {time.time()-t0:.0f}s', flush=True)
    if oldest < STOP_BEFORE:
        print('reached', oldest, 'at page', p, flush=True); break
    time.sleep(0.3)

seen = set(); uniq = []
for r in recs:
    if r['id'] not in seen:
        seen.add(r['id']); uniq.append(r)
json.dump(dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), column=BASE + COL + 'index.html',
               stop_before=STOP_BEFORE, pages=pages, stats=STATS, items=uniq),
          open(os.path.join(WORK, 'omo_list.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('DONE pages', pages, 'items', len(uniq), 'range', min(r['date'] for r in uniq), '..', max(r['date'] for r in uniq), STATS, f'{time.time()-t0:.0f}s')
