# -*- coding: utf-8 -*-
"""Monthly CSI300 reconstruction inputs for 2010-2023: index weights by year + daily_basic on month-end days.
Usage: python ts_early_monthly.py <work_dir>
"""
import os, sys, json, time, sqlite3, datetime as dt
import requests

WORK = sys.argv[1]
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
DB_URI = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'
STATS = dict(requests=0, retries=0, rate_waits=0)


def call(api, params, fields=''):
    delay = 3
    for attempt in range(1, 8):
        STATS['requests'] += 1
        try:
            r = requests.post('https://api.tushare.pro', json={'api_name': api, 'token': TOKEN, 'params': params, 'fields': fields}, timeout=90)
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
    raise RuntimeError(f'{api} failed')


con = sqlite3.connect(DB_URI, uri=True)
days = [str(r[0]) for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 and cal_date between '20100101' and '20231231' order by cal_date").fetchall()]
month_last = {}
for d in days:
    month_last[d[:6]] = d
print('months', len(month_last), list(month_last.items())[:2], list(month_last.items())[-2:], flush=True)

# 1) index weights 2010..2023 (one call per year; 12 x 300 rows)
wrows = []; wfields = None
for y in range(2010, 2024):
    rows, f = call('index_weight', dict(index_code='000300.SH', start_date=f'{y}0101', end_date=f'{y}1231')); wfields = f
    wrows += rows
    print('weight', y, len(rows), flush=True); time.sleep(0.35)
wrows.sort(key=lambda r: (r['trade_date'], r['con_code']))
json.dump(dict(api='index_weight', index_code='000300.SH', fields=wfields, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), rows=wrows),
          open(os.path.join(WORK, 'ts_index_weight_early.json'), 'w', encoding='utf-8'), ensure_ascii=False)
wdates = sorted({r['trade_date'] for r in wrows})
print('weight dates', len(wdates), wdates[:3], wdates[-3:], flush=True)
# months whose month-end has no weight date -> fall back to latest weight before the month-end
missing_w = [m for m, d in month_last.items() if d not in set(wdates)]
print('month-ends without a weight date:', len(missing_w), missing_w[:15], flush=True)

# 2) daily_basic on month-end dates (universe = all stocks in the early weights)
uni = sorted({r['con_code'] for r in wrows})
os.makedirs(os.path.join(WORK, 'daily_basic_monthly'), exist_ok=True)
nrow = 0; t0 = time.time()
for i, (m, d) in enumerate(sorted(month_last.items()), 1):
    fn = os.path.join(WORK, 'daily_basic_monthly', d + '.json')
    rows, f = call('daily_basic', dict(trade_date=d), 'ts_code,dv_ratio,dv_ttm,total_mv,circ_mv')
    rows_f = [r for r in rows if r['ts_code'] in set(uni)]
    json.dump(dict(trade_date=d, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), total=len(rows), rows=rows_f), open(fn, 'w', encoding='utf-8'), ensure_ascii=False)
    nrow += len(rows_f)
    if i % 24 == 0:
        print(f'{i}/{len(month_last)} {d} all={len(rows)} kept={len(rows_f)} total={nrow} {time.time()-t0:.0f}s {STATS}', flush=True)
    time.sleep(0.25)
json.dump(dict(months=len(month_last), rows=nrow, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), stats=STATS), open(os.path.join(WORK, 'ts_early_meta.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('EARLY DONE', len(month_last), nrow, STATS, f'{time.time()-t0:.0f}s', flush=True)
