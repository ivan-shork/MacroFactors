# -*- coding: utf-8 -*-
"""Tushare Pro pulls for the v3 candidate-factor staging (read-only; token from env TUSHARE_TOKEN).
Usage: python ts_fetch.py <work_dir> <part>
  part = meta   : shibor, fx_midrate, fx_daily (USDCNH), repo_daily (exchange repo), index_weight 000300
  part = daily  : daily_basic for every SSE trading day 2024-01 .. 2026-12, filtered to the CSI300 universe seen in index_weight
Saves raw JSON under <work>/ts_*.json (or <work>/daily_basic/<date>.json).
"""
import sys, os, json, time, sqlite3, datetime as dt
import requests

WORK, PART = sys.argv[1], sys.argv[2]
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
URL = 'https://api.tushare.pro'
DB_URI = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'
STATS = dict(requests=0, retries=0, rate_waits=0)
S = requests.Session()


def call(api, params, fields=''):
    delay = 3
    for attempt in range(1, 8):
        STATS['requests'] += 1
        try:
            r = S.post(URL, json={'api_name': api, 'token': TOKEN, 'params': params, 'fields': fields}, timeout=90)
            j = r.json()
        except Exception as e:
            print('  net err', api, repr(e)[:120], flush=True)
            j = None
        if j is not None:
            if j.get('code') == 0:
                d = j['data']
                return [dict(zip(d['fields'], it)) for it in d['items']], d['fields']
            msg = str(j.get('msg'))
            if any(k in msg for k in ('频率', '超限', '最多访问', 'too many')):
                STATS['rate_waits'] += 1
                w = 65
                print(f'  RATE LIMIT {api}: {msg}; sleep {w}s', flush=True)
                time.sleep(w); continue
            raise RuntimeError(f'{api} code={j.get("code")} msg={msg}')
        STATS['retries'] += 1
        time.sleep(delay); delay = min(delay * 2, 60)
    raise RuntimeError(f'{api} failed after retries')


def save(name, obj):
    json.dump(obj, open(os.path.join(WORK, name), 'w', encoding='utf-8'), ensure_ascii=False)


def part_meta():
    out = {}
    # 1. shibor (daily, from 2006-10-08)
    rows, f = call('shibor', dict(start_date='20060101', end_date='20261231'))
    out['shibor'] = dict(api='shibor', params=dict(start_date='20060101', end_date='20261231'), fields=f, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), rows=rows)
    print('shibor rows', len(rows), 'range', min(r['date'] for r in rows), max(r['date'] for r in rows), flush=True)
    save('ts_shibor.json', out['shibor']); time.sleep(0.4)

    # 2. fx_midrate CNYUSD (SAFE/CFETS central parity, raw value = RMB yuan per 100 USD)
    rows = []; f0 = None
    for sd, ed in [('19940101', '20051231'), ('20060101', '20151231'), ('20160101', '20261231')]:
        r2, f = call('fx_midrate', dict(ts_code='CNYUSD', start_date=sd, end_date=ed)); f0 = f; rows += r2
        print('fx_midrate', sd, len(r2), flush=True); time.sleep(0.4)
    rows.sort(key=lambda r: r['trade_date'])
    out['fx_midrate'] = dict(api='fx_midrate', ts_code='CNYUSD', fields=f0, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), rows=rows)
    print('fx_midrate rows', len(rows), rows[0], rows[-1], flush=True)
    save('ts_fx_midrate.json', out['fx_midrate'])

    # 3. fx_daily USDCNH.FXCM by year
    rows = []; f0 = None; by_year = {}
    for y in range(2010, 2027):
        r2, f = call('fx_daily', dict(ts_code='USDCNH.FXCM', start_date=f'{y}0101', end_date=f'{y}1231')); f0 = f
        by_year[y] = len(r2); rows += r2
        time.sleep(0.35)
    rows.sort(key=lambda r: r['trade_date'])
    out['fx_daily_usdcnh'] = dict(api='fx_daily', ts_code='USDCNH.FXCM', fields=f0, by_year=by_year, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), rows=rows)
    print('fx_daily USDCNH rows', len(rows), 'by_year', {k: v for k, v in by_year.items() if v}, 'first', rows[0] if rows else None, flush=True)
    save('ts_fx_daily_usdcnh.json', out['fx_daily_usdcnh'])

    # 4. repo_daily: exchange pledged repo (context only; not interbank DR007/R007)
    rr = {}
    for code in ['204001.SH', '204007.SH', '131810.SZ', '131801.SZ']:
        rows = []; f0 = None
        for y in range(2010, 2027):
            r2, f = call('repo_daily', dict(ts_code=code, start_date=f'{y}0101', end_date=f'{y}1231')); f0 = f
            rows += r2
        rows.sort(key=lambda r: r['trade_date'])
        rr[code] = dict(api='repo_daily', ts_code=code, fields=f0, rows=rows)
        print('repo_daily', code, len(rows), (rows[0]['trade_date'] if rows else None), (rows[-1]['trade_date'] if rows else None), flush=True)
        time.sleep(0.3)
    save('ts_repo_daily.json', dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), codes=rr))

    # 5. index_weight 000300.SH (monthly weights)
    rows = []; f0 = None
    for sd, ed in [('20231201', '20231231'), ('20240101', '20241231'), ('20250101', '20251231'), ('20260101', '20261231')]:
        r2, f = call('index_weight', dict(index_code='000300.SH', start_date=sd, end_date=ed)); f0 = f
        rows += r2
        print('index_weight', sd[:6], len(r2), flush=True); time.sleep(0.4)
    rows.sort(key=lambda r: (r['trade_date'], r['con_code']))
    out['index_weight'] = dict(api='index_weight', index_code='000300.SH', fields=f0, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), rows=rows)
    dates = sorted({r['trade_date'] for r in rows})
    print('index_weight rows', len(rows), 'dates', dates[:3], '...', dates[-3:], 'n dates', len(dates), flush=True)
    save('ts_index_weight.json', out['index_weight'])
    save('ts_meta.json', dict(stats=STATS, done_at=dt.datetime.now().isoformat(timespec='seconds')))


def trading_days():
    con = sqlite3.connect(DB_URI, uri=True)
    rows = con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 order by cal_date").fetchall()
    return [str(r[0]) for r in rows if '20240101' <= str(r[0]) <= '20261222']


def part_daily():
    w = json.load(open(os.path.join(WORK, 'ts_index_weight.json'), encoding='utf-8'))
    universe = sorted({r['con_code'] for r in w['rows']})
    print('universe', len(universe), flush=True)
    save('ts_universe.json', dict(universe=universe, note='union of 000300.SH index_weight constituents 2023-12..2026-12'))
    os.makedirs(os.path.join(WORK, 'daily_basic'), exist_ok=True)
    days = trading_days()
    t0 = time.time()
    nrow = 0
    have = set(os.listdir(os.path.join(WORK, 'daily_basic')))
    for i, d in enumerate(days, 1):
        fn = f'daily_basic/{d}.json'
        if f'{d}.json' in have:
            nrow += len(json.load(open(os.path.join(WORK, fn), encoding='utf-8'))['rows'])
            continue
        rows, f = call('daily_basic', dict(trade_date=d), 'ts_code,trade_date,dv_ratio,dv_ttm,total_mv,circ_mv,pe_ttm')
        rows_f = [r for r in rows if r['ts_code'] in set(universe)]
        save(fn, dict(trade_date=d, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), total=len(rows), rows=rows_f))
        nrow += len(rows_f)
        if i % 50 == 0 or i <= 2:
            print(f'{i}/{len(days)} {d} all={len(rows)} kept={len(rows_f)} total_kept={nrow} {time.time()-t0:.0f}s stats={STATS}', flush=True)
        time.sleep(0.25)
    save('ts_daily_meta.json', dict(days=len(days), rows=nrow, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), stats=STATS))
    print('DAILY DONE', len(days), nrow, STATS, f'{time.time()-t0:.0f}s', flush=True)


if __name__ == '__main__':
    if PART == 'meta':
        part_meta()
    else:
        part_daily()
