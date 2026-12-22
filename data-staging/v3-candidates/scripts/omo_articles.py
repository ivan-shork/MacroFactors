# -*- coding: utf-8 -*-
"""Fetch PBoC open-market-operation announcement pages and parse reverse-repo rows (read-only, gentle).
Usage: python omo_articles.py <work_dir> [--test] [--from YYYY-MM-DD]
Reads <work>/omo_list.json; writes <work>/omo_articles.json
"""
import sys, os, re, json, time, html, datetime as dt
import requests

WORK = sys.argv[1]
TEST = '--test' in sys.argv
FROM = '2012-11-01'
if '--from' in sys.argv:
    FROM = sys.argv[sys.argv.index('--from') + 1]
BASE = 'https://www.pbc.gov.cn'
H = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
     'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9'}
S = requests.Session(); S.headers.update(H)
STATS = dict(requests=0, retries=0, failed=0)
TERM = re.compile(r'(隔夜|\d{1,2}天|\d{1,2}个月)')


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


def body_text(h):
    """Text inside the zoom div, using balanced <div> matching (the div can hold nested clear-floats divs)."""
    i = h.find('id="zoom"')
    if i < 0:
        return ''
    k = h.find('>', i)
    depth = 1
    end = len(h)
    for m in re.finditer(r'<(/?)div\b[^>]*>', h[k + 1:], flags=re.I):
        depth += -1 if m.group(1) else 1
        if depth == 0:
            end = k + 1 + m.start()
            break
    seg = h[k + 1:end]
    # tables: cells are separated by tags; keep a space at tag boundaries so "1. 25 %" stays readable, then drop all whitespace
    seg = re.sub(r'<[^>]+>', ' ', seg)
    return re.sub(r'\s+', '', html.unescape(seg))


def meta(h, name):
    m = re.search(r'<meta\s+name="' + name + r'"\s+content="([^"]*)"', h, flags=re.I)
    return m.group(1).strip() if m else ''


def parse_reverse_repo(text):
    """-> list of {term, rate_pct, amount_yi} for reverse repo operations stated in the announcement."""
    if not text or ('逆回购' not in text):
        return []
    m = re.search(r'(?:\d{1,2}天期|隔夜)?逆回购操作情况', text)
    if not m:
        if re.search(r'不开展.{0,4}逆回购|未开展.{0,4}逆回购|暂停.{0,4}逆回购|操作量为零', text):
            return []
        return []
    seg = text[m.end():]
    for stop in ['中期借贷便利', 'MLF', '央行票据', '国库现金', '正回购', '中央国库现金', '买断式', '公开市场业务操作室', '同时']:
        k = seg.find(stop)
        if k >= 0:
            seg = seg[:k]
    rows = []
    ms = list(TERM.finditer(seg))
    for idx, mm in enumerate(ms):
        # term must be a table row start: followed closely by numbers and 亿元 (or rate+amounts)
        end = ms[idx + 1].start() if idx + 1 < len(ms) else len(seg)
        window = seg[mm.end(): min(end, mm.end() + 60)]
        rate = re.search(r'(\d+(?:\.\d+)?)%', window)
        amts = re.findall(r'(\d+(?:\.\d+)?)亿元', window)
        if not amts:
            continue
        row = dict(term=mm.group(1), rate_pct=float(rate.group(1)) if rate else None,
                   amount_yi=float(amts[-1]), bid_yi=(float(amts[0]) if len(amts) > 1 else None))
        if row['rate_pct'] is None and row['amount_yi'] == 0:
            continue                                    # zero-amount table (no rate column)
        rows.append(row)
    # overnight operations announced in a sentence (e.g. "同时，开展了3980亿元隔夜逆回购操作")
    if not any(r['term'] == '隔夜' for r in rows):
        mo = re.search(r'(?:同时|另)[，,]?(?:开展了|开展)?(\d+(?:\.\d+)?)亿元隔夜逆回购', text)
        if mo:
            rows.append(dict(term='隔夜', rate_pct=None, amount_yi=float(mo.group(1)), bid_yi=None))
    return rows


def main():
    lst = json.load(open(os.path.join(WORK, 'omo_list.json'), encoding='utf-8'))['items']
    todo = sorted([x for x in lst if x['date'] >= FROM], key=lambda x: (x['date'], x['href']))
    if TEST:
        pick = []
        seen = set()
        for x in todo:
            ym = x['date'][:7]
            if ym not in seen:
                seen.add(ym); pick.append(x)
        todo = pick
        print('TEST sample', len(todo), flush=True)
    out = []
    t0 = time.time()
    path = os.path.join(WORK, 'omo_articles.json')
    for n, x in enumerate(todo, 1):
        h = get(BASE + x['href'])
        rec = dict(id=x['id'], href=x['href'], title=x['title'], list_date=x['date'], ok=bool(h))
        if h:
            rec['pubdate_meta'] = meta(h, 'PubDate')
            rec['title_meta'] = meta(h, 'ArticleTitle')
            rec['text'] = body_text(h)
            rec['rows'] = parse_reverse_repo(rec['text'])
        out.append(rec)
        if TEST:
            print('---', x['date'], x['title'], 'pub=', rec.get('pubdate_meta'), 'rows=', rec.get('rows'), flush=True)
            print('   ', rec.get('text', '')[:260], flush=True)
        if n % 100 == 0:
            print(f'{n}/{len(todo)} {x["date"]} {x["title"][:26]} ok={rec["ok"]} rows={len(rec.get("rows", []))} stats={STATS} {time.time()-t0:.0f}s', flush=True)
        if not TEST:
            # checkpoint every 100
            if n % 100 == 0:
                json.dump(dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), from_=FROM, stats=STATS, articles=out),
                          open(path + '.partial', 'w', encoding='utf-8'), ensure_ascii=False)
        time.sleep(0.35)
    if not TEST:
        json.dump(dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), from_=FROM, stats=STATS, articles=out),
                  open(path, 'w', encoding='utf-8'), ensure_ascii=False)
    print('DONE n', len(out), 'failed', sum(1 for r in out if not r['ok']), 'with rows', sum(1 for r in out if r.get('rows')), STATS, f'{time.time()-t0:.0f}s', flush=True)


if __name__ == '__main__':
    main()
