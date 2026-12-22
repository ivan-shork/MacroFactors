# -*- coding: utf-8 -*-
"""Build the RMB exchange-rate sample files for data-staging/v3-candidates.
Usage: python build_fx.py <work_dir> <out_dir>
"""
import os, sys, json, csv, datetime as dt

WORK, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)


def iso(d8):
    return f'{d8[:4]}-{d8[4:6]}-{d8[6:8]}'


def write_csv(path, cols, rows):
    with open(path, 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n')
        w.writerow(cols)
        for r in rows:
            w.writerow(['' if r.get(c) is None else r.get(c) for c in cols])
    return len(rows)


# SAFE central parity (akshare currency_boc_safe) vs Tushare fx_midrate CNYUSD
safe = {}
for r in csv.DictReader(open(os.path.join(WORK, 'ak_currency_boc_safe.csv'), encoding='utf-8')):
    v = r['美元'].strip()
    if v:
        safe[r['日期']] = float(v)
ts = {r['trade_date']: r['mid_rate'] for r in json.load(open(os.path.join(WORK, 'ts_fx_midrate.json'), encoding='utf-8'))['rows']}
assert set(safe) == {f'{k[:4]}-{k[4:6]}-{k[6:]}' for k in ts}, 'date sets differ'
mismatch = [d for d in safe if abs(safe[d] - ts[d.replace('-', '')]) > 1e-9]
print('safe rows', len(safe), 'tushare rows', len(ts), 'value mismatches', len(mismatch))

# SSE calendar (read-only immutable) to flag whether a parity date is an SSE trading day
import sqlite3
con = sqlite3.connect('file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1', uri=True)
sse = {f'{str(r[0])[:4]}-{str(r[0])[4:6]}-{str(r[0])[6:]}' for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1").fetchall()}

dates = sorted(safe)
# long history
long_rows = []
prev = None
for d in dates:
    chg = round((safe[d] / prev - 1) * 100, 4) if prev else None
    long_rows.append(dict(date=d, usdcny_mid_rmb_per_usd=round(safe[d] / 100.0, 4), tushare_mid_rmb_per_usd=round(ts[d.replace('-', '')] / 100.0, 4), daily_change_pct=chg))
    prev = safe[d]
n1 = write_csv(os.path.join(OUT, 'usdcny_mid_long_history.csv'), ['date', 'usdcny_mid_rmb_per_usd', 'tushare_mid_rmb_per_usd', 'daily_change_pct'], long_rows)
# sample 2024-01-02 .. 2026-12-22
samp = [r for r in long_rows if '2024-01-01' <= r['date'] <= '2026-12-22']
for r in samp:
    r['sse_trading_day'] = 1 if r['date'] in sse else 0
n2 = write_csv(os.path.join(OUT, 'usdcny_sample.csv'), ['date', 'usdcny_mid_rmb_per_usd', 'tushare_mid_rmb_per_usd', 'daily_change_pct', 'sse_trading_day'], samp)
extra = [r['date'] for r in samp if not r['sse_trading_day']]
print('long', n1, 'sample', n2, 'non-SSE dates in sample', extra)
print('sample first', samp[0], 'last', samp[-1])

# CFETS RMB exchange-rate index (weekly, last year only)
rmb = json.load(open(os.path.join(WORK, 'cm_rmbidx.json'), encoding='utf-8'))
recs = rmb['response'].get('records') or []
idx_rows = sorted([dict(date=r['showDate'], cfets_rmb_index=r.get('cfetsIndexRate'), bis_rmb_index=r.get('bisIndexRate'), sdr_rmb_index=r.get('sdrIndexRate')) for r in recs], key=lambda x: x['date'])
n3 = write_csv(os.path.join(OUT, 'cfets_rmb_index_sample.csv'), ['date', 'cfets_rmb_index', 'bis_rmb_index', 'sdr_rmb_index'], idx_rows)
print('rmb index', n3, idx_rows[0]['date'] if idx_rows else None, idx_rows[-1]['date'] if idx_rows else None)

# Tushare FXCM USDCNH raw (GMT-dated, includes weekends/holidays)
fx = json.load(open(os.path.join(WORK, 'ts_fx_daily_usdcnh.json'), encoding='utf-8'))['rows']
fx_rows = [dict(trade_date=iso(r['trade_date']), bid_open=r.get('bid_open'), bid_high=r.get('bid_high'), bid_low=r.get('bid_low'), bid_close=r.get('bid_close'),
                ask_open=r.get('ask_open'), ask_high=r.get('ask_high'), ask_low=r.get('ask_low'), ask_close=r.get('ask_close'), tick_qty=r.get('tick_qty')) for r in fx]
fx_rows.sort(key=lambda r: r['trade_date'])
n4 = write_csv(os.path.join(OUT, 'usdcnh_fxcm_raw.csv'), ['trade_date', 'bid_open', 'bid_high', 'bid_low', 'bid_close', 'ask_open', 'ask_high', 'ask_low', 'ask_close', 'tick_qty'], fx_rows)
print('usdcnh fxcm', n4, fx_rows[0]['trade_date'], fx_rows[-1]['trade_date'])
json.dump(dict(files=dict(usdcny_mid_long_history=n1, usdcny_sample=n2, cfets_rmb_index_sample=n3, usdcnh_fxcm_raw=n4), mismatch=mismatch), open(os.path.join(WORK, 'fx_summary.json'), 'w', encoding='utf-8'))
