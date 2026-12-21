# -*- coding: utf-8 -*-
"""Crawl the PBoC news list (read-only, gentle rate) and store parsed items as JSON.
Usage: python pbc_crawl_list.py <work_dir> [max_pages]
Items: id, href, title, date, page. No HTML is written to disk.
"""
import sys, os, re, json, time, datetime as dt
import requests

WORK = sys.argv[1]
MAX_PAGES = int(sys.argv[2]) if len(sys.argv) > 2 else 415
BASE = 'https://www.pbc.gov.cn'
COL = '/goutongjiaoliu/113456/113469/'
H = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
     'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9'}
PAT = re.compile(r'<a[^>]+href="(' + re.escape(COL) + r'([^/"]+)/index\.html)"[^>]*?(?:title="([^"]*)")?[^>]*>(.*?)</a>\s*</font>\s*<span class="hui12">([^<]*)</span>', re.S)
S = requests.Session(); S.headers.update(H)
STATS = dict(requests=0, retries=0, failed=0)


def get(url):
    delay = 3
    for attempt in range(1, 7):
        STATS['requests'] += 1
        try:
            r = S.get(url, timeout=30, allow_redirects=True)
            if r.status_code == 200:
                h = r.content.decode('utf-8', errors='replace')   # the site has no charset header; .text guesses Latin-1
                if 'hui12' in h:
                    return h
            code = r.status_code
        except Exception as e:
            code = repr(e)[:80]
        STATS['retries'] += 1
        print(f'  retry {attempt} for {url}: {code}; sleep {delay}s', flush=True)
        time.sleep(delay); delay = min(delay * 2, 60)
    STATS['failed'] += 1
    return None


t0 = time.time()
items = {}
total_pages = None
oldest = None
for p in range(1, MAX_PAGES + 1):
    url = BASE + COL + ('index.html' if p == 1 else f'11040-{p}.html')
    h = get(url)
    if h is None:
        print(f'STOP: page {p} unreachable after retries'); break
    if p == 1:
        m = re.search(r"queryArticleByCondition\(this,'" + re.escape(COL) + r"11040-(\d+)\.html'\)\"[^>]*class=\"pagingNormal\">尾页", h)
        total_pages = int(m.group(1)) if m else None
        n_rec = re.search(r'总记录数:(\d+)', h)
        print('total pages', total_pages, 'records', n_rec.group(1) if n_rec else None)
    found = PAT.findall(h)
    if not found:
        print(f'page {p}: no items parsed (len {len(h)})'); break
    for href, xid, title, inner, d in found:
        d = d.strip()
        if re.match(r'\d{4}-\d\d-\d\d', d):
            title = (title or re.sub(r'<[^>]+>', '', inner)).strip()
            items[xid] = dict(id=xid, href=href, title=title, date=d, page=p)
    oldest = min(x[4].strip() for x in found)
    if p % 40 == 0 or p == 1:
        print(f'page {p}: {len(found)} items, oldest {oldest}, total {len(items)}, {time.time()-t0:.0f}s', flush=True)
    time.sleep(0.35)

out = dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), column=BASE + COL + 'index.html',
           total_pages=total_pages, pages_crawled=p, stats=STATS, items=list(items.values()))
json.dump(out, open(os.path.join(WORK, 'pbc_news.json'), 'w', encoding='utf-8'), ensure_ascii=False)
dates = [v['date'] for v in items.values()]
print(f'DONE pages={p} items={len(items)} range {min(dates)}..{max(dates)} stats={STATS} {time.time()-t0:.0f}s')
