# -*- coding: utf-8 -*-
"""Fetch PBoC report article pages listed in <work>/pbc_news.json and store extracted text (no HTML on disk).
Usage: python pbc_crawl_articles.py <work_dir>
Selection: money-statistics reports (monthly + 4 quarterly titles) and social-financing statistical reports
(excluding regional ones). Output: <work>/pbc_articles.json
"""
import sys, os, re, json, time, html, datetime as dt
import requests

WORK = sys.argv[1]
BASE = 'https://www.pbc.gov.cn'
H = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
     'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9'}
MONEY = [r'^20\d\d年\d{1,2}月份?金融统计数据报告$', r'^20\d\d年(?:一|第一)季度金融统计数据报告$', r'^20\d\d年上半年金融统计数据报告$',
         r'^20\d\d年前?三季度金融统计数据报告$', r'^20\d\d年金融统计数据报告$']
SF = [r'^20\d\d年\d{1,2}月份?(?:末)?社会融资规模(存量|增量)?统计数据报告$',
      r'^20\d\d年(一季度|上半年|前三季度)?社会融资规模(存量|增量)?统计数据报告$']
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
                if 'id="zoom"' in h:
                    return h
            code = r.status_code
        except Exception as e:
            code = repr(e)[:80]
        STATS['retries'] += 1
        print(f'  retry {attempt} {url}: {code}; sleep {delay}s', flush=True)
        time.sleep(delay); delay = min(delay * 2, 60)
    STATS['failed'] += 1
    return None


def meta(h, name):
    m = re.search(r'<meta\s+name="' + name + r'"\s+content="([^"]*)"', h, flags=re.I)
    return m.group(1).strip() if m else None


def body_text(h):
    i = h.find('id="zoom"')
    if i < 0:
        return []
    j = h.find('</div>', i)
    seg = h[i:j if j > 0 else None]
    paras = []
    for p in re.findall(r'<p[^>]*>(.*?)</p>', seg, flags=re.S | re.I):
        t = html.unescape(re.sub(r'<[^>]+>', '', p))
        t = re.sub(r'[\s\u3000\xa0]+', '', t)      # drop all whitespace inside paragraphs (Chinese text)
        if t:
            paras.append(t)
    return paras


news = json.load(open(os.path.join(WORK, 'pbc_news.json'), encoding='utf-8'))
sel = []
for x in news['items']:
    t = x['title'].strip()
    if any(re.match(p, t) for p in MONEY):
        sel.append(('money', x))
    elif '地区' not in t and any(re.match(p, t) for p in SF):
        sel.append(('sf', x))
print('selected articles:', len(sel), {k: sum(1 for s, _ in sel if s == k) for k in ('money', 'sf')}, flush=True)

out = []
t0 = time.time()
for n, (grp, x) in enumerate(sel, 1):
    url = BASE + x['href']
    h = get(url)
    rec = dict(group=grp, id=x['id'], href=x['href'], url=url, title=x['title'], list_date=x['date'], list_page=x['page'],
               ok=bool(h), fetched_at=dt.datetime.now().isoformat(timespec='seconds'))
    if h:
        rec['pubdate_meta'] = meta(h, 'PubDate')
        rec['createdate_meta'] = meta(h, 'createDate')
        rec['title_meta'] = meta(h, 'ArticleTitle')
        ts = re.match(r'^(\d{17})\d*$', x['id'])
        if ts:
            try:
                rec['url_timestamp'] = dt.datetime.strptime(ts.group(1)[:14], '%Y%m%d%H%M%S').isoformat(sep=' ')
            except ValueError:
                rec['url_timestamp'] = None
        else:
            rec['url_timestamp'] = None
        rec['paragraphs'] = body_text(h)
    out.append(rec)
    if n % 50 == 0 or h is None:
        print(f'{n}/{len(sel)} {x["date"]} {x["title"][:28]} ok={bool(h)} paras={len(rec.get("paragraphs", []))} stats={STATS} {time.time()-t0:.0f}s', flush=True)
    json.dump(dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), stats=STATS, articles=out),
              open(os.path.join(WORK, 'pbc_articles.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    time.sleep(0.35)
print(f'DONE {len(out)} articles, failed={sum(1 for r in out if not r["ok"])}, stats={STATS}, {time.time()-t0:.0f}s')
