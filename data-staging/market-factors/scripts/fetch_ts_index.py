# -*- coding: utf-8 -*-
"""Fetch Tushare index_daily / index_dailybasic long histories for market-factor staging (read-only).
Usage: python fetch_ts_index.py <work_dir>
"""
import os, sys, json, time, datetime as dt, requests

WORK = sys.argv[1]
os.makedirs(WORK, exist_ok=True)
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
URL = 'https://api.tushare.pro'
STATS = dict(requests=0, retries=0, rate_waits=0)

DAILY_CODES = ['000001.SH', '000300.SH', '000905.SH', '000906.SH', '000985.CSI', '399006.SZ']
BASIC_CODES = ['000001.SH', '000016.SH', '000300.SH', '000852.SH', '000905.SH', '000985.CSI', '399006.SZ', '399001.SZ', '000688.SH', '399673.SZ', '399300.SZ']


def call(api, params, fields='', max_tries=8):
    delay = 3
    for attempt in range(1, max_tries + 1):
        STATS['requests'] += 1
        try:
            r = requests.post(URL, json={'api_name': api, 'token': TOKEN, 'params': params, 'fields': fields}, timeout=90)
            j = r.json()
        except Exception as e:
            print('  net err', api, repr(e)[:100], flush=True); j = None
        if j is not None:
            if j.get('code') == 0:
                d = j['data']
                return [dict(zip(d['fields'], it)) for it in d['items']], d['fields']
            msg = str(j.get('msg'))
            if any(k in msg for k in ('频率', '超限', '最多访问', 'too many')):
                STATS['rate_waits'] += 1
                print(f'  RATE LIMIT {api}: {msg}; sleep 65s', flush=True); time.sleep(65); continue
            raise RuntimeError(f'{api} code={j.get("code")} msg={msg}')
        STATS['retries'] += 1
        time.sleep(delay); delay = min(delay * 2, 60)
    raise RuntimeError(f'{api} failed after retries')


def prev_day(d8):
    return (dt.datetime.strptime(d8, '%Y%m%d') - dt.timedelta(days=1)).strftime('%Y%m%d')


def fetch_daily(code):
    rows, f = call('index_daily', dict(ts_code=code, start_date='19800101', end_date='20261231'))
    return rows, f


def fetch_basic(code):
    """index_dailybasic caps at 3000 rows per call: fetch newest window then walk backwards."""
    allr = {}; f0 = None; end = '20261231'
    for i in range(1, 30):
        rows, f = call('index_dailybasic', dict(ts_code=code, start_date='19800101', end_date=end))
        f0 = f
        if not rows:
            break
        for r in rows:
            allr[r['trade_date']] = r
        mn = min(r['trade_date'] for r in rows)
        print(f'  {code} page {i}: n={len(rows)} {mn}..{max(r["trade_date"] for r in rows)} total={len(allr)}', flush=True)
        if len(rows) < 3000:
            break
        end = prev_day(mn)
        time.sleep(0.4)
    return [allr[k] for k in sorted(allr)], f0


out = dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), daily={}, basic={})
for c in DAILY_CODES:
    rows, f = fetch_daily(c)
    rows.sort(key=lambda r: r['trade_date'])
    out['daily'][c] = dict(fields=f, n=len(rows), first=(rows[0]['trade_date'] if rows else None), last=(rows[-1]['trade_date'] if rows else None), rows=rows)
    print('index_daily', c, len(rows), (rows[0]['trade_date'] if rows else None), (rows[-1]['trade_date'] if rows else None), flush=True)
    time.sleep(0.45)
json.dump(out, open(os.path.join(WORK, 'ts_index_daily.json'), 'w', encoding='utf-8'), ensure_ascii=False)

for c in BASIC_CODES:
    rows, f = fetch_basic(c)
    out['basic'][c] = dict(fields=f, n=len(rows), first=(rows[0]['trade_date'] if rows else None), last=(rows[-1]['trade_date'] if rows else None), rows=rows)
    print('index_dailybasic', c, len(rows), (rows[0]['trade_date'] if rows else None), (rows[-1]['trade_date'] if rows else None), flush=True)
    time.sleep(0.45)
json.dump(out, open(os.path.join(WORK, 'ts_index_all.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('DONE', STATS, flush=True)
