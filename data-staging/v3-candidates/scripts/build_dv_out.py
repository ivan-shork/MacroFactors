# -*- coding: utf-8 -*-
"""Build CSI 300 dividend-yield reconstruction files for data-staging/v3-candidates.
Usage: python build_dv_out.py <work_dir> <out_dir>
"""
import os, sys, json, csv, sqlite3, statistics as st

WORK, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
DB_URI = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'


def write_csv(path, cols, rows):
    with open(path, 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n'); w.writerow(cols)
        for r in rows: w.writerow(['' if r.get(c) is None else r.get(c) for c in cols])
    return len(rows)


def load_weights():
    w = {}
    for fn in ('ts_index_weight.json', 'ts_index_weight_early.json'):
        p = os.path.join(WORK, fn)
        if os.path.exists(p):
            for r in json.load(open(p, encoding='utf-8'))['rows']:
                w.setdefault(r['trade_date'], {})[r['con_code']] = r['weight']
    return w


def recon(weight_map, db_rows):
    m = {r['ts_code']: r for r in db_rows}
    sw = sv = sw2 = sv2 = wmatch = wnn = tot = smv = 0.0; nm = 0
    for code, wt in weight_map.items():
        r = m.get(code)
        if r is None: continue
        nm += 1; wmatch += wt
        dv = r.get('dv_ttm'); mv = r.get('total_mv')
        if dv is not None:
            sw2 += wt; sv2 += wt * dv; wnn += wt
        sv += wt * (dv or 0.0); sw += wt
        if mv: tot += mv; smv += mv * (dv or 0.0)
    return dict(dv_w=round(sv / sw, 4) if sw else None, dv_w_skipnull=round(sv2 / sw2, 4) if sw2 else None,
                dv_mv=round(smv / tot, 4) if tot else None, n_matched=nm, w_matched=round(wmatch, 2), w_nonnull=round(wnn, 2))


def latest(wdates, t):
    best = None
    for d in wdates:
        if d <= t and (best is None or d > best): best = d
    return best


w = load_weights(); wdates = sorted(w)
con = sqlite3.connect(DB_URI, uri=True)
sse = [str(r[0]) for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 and cal_date between '20050101' and '20261231' order by cal_date").fetchall()]

# official CSIndex file (20 recent days)
off = {}
for r in csv.DictReader(open(os.path.join(WORK, 'ak_csindex_000300.csv'), encoding='utf-8')):
    d = r['日期'].replace('-', '')
    off[d] = dict(official_pe1=float(r['市盈率1']), official_pe2=float(r['市盈率2']), official_dv1_pct=float(r['股息率1']), official_dv2_pct=float(r['股息率2']))

# --- daily sample 2024-2026
daily = []
for t in [d for d in sse if '20240101' <= d <= '20261222']:
    p = os.path.join(WORK, 'daily_basic', t + '.json')
    if not os.path.exists(p): continue
    rows = json.load(open(p, encoding='utf-8'))['rows']
    wd = latest(wdates, t)
    r = recon(w[wd], rows)
    o = off.get(t, {})
    daily.append(dict(date=f'{t[:4]}-{t[4:6]}-{t[6:]}', weight_date=f'{wd[:4]}-{wd[4:6]}-{wd[6:]}', **r, **o))
cols = ['date', 'weight_date', 'dv_w', 'dv_w_skipnull', 'dv_mv', 'n_matched', 'w_matched', 'w_nonnull', 'official_dv1_pct', 'official_dv2_pct', 'official_pe1', 'official_pe2']
n1 = write_csv(os.path.join(OUT, 'csi300_dividend_yield_sample.csv'), cols, daily)
print('daily sample', n1)
# check errors
e = [(r['dv_w'] - r['official_dv2_pct']) for r in daily if 'official_dv2_pct' in r]
e2 = [(r['dv_mv'] - r['official_dv1_pct']) for r in daily if 'official_dv1_pct' in r]
print('dv_w - official_dv2: n %d mean %.3f meanabs %.3f maxabs %.3f' % (len(e), st.mean(e), st.mean(map(abs, e)), max(map(abs, e))))
print('dv_mv - official_dv1: n %d mean %.3f meanabs %.3f maxabs %.3f' % (len(e2), st.mean(e2), st.mean(map(abs, e2)), max(map(abs, e2))))

# --- monthly series 2010-01 .. 2026-11 (complete months)
month_last = {}
for d in sse:
    if '20100101' <= d <= '20261130':
        month_last[d[:6]] = d
monthly = []
for m in sorted(month_last):
    t = month_last[m]
    if t < '20240101':
        p = os.path.join(WORK, 'daily_basic_monthly', t + '.json')
        if not os.path.exists(p): print('missing monthly', t); continue
        rows = json.load(open(p, encoding='utf-8'))['rows']
    else:
        p = os.path.join(WORK, 'daily_basic', t + '.json')
        if not os.path.exists(p): print('missing monthly (daily)', t); continue
        rows = json.load(open(p, encoding='utf-8'))['rows']
    wd = latest(wdates, t)
    r = recon(w[wd], rows)
    o = off.get(t, {})
    monthly.append(dict(month=f'{m[:4]}-{m[4:]}', trade_date=f'{t[:4]}-{t[4:6]}-{t[6:]}', weight_date=f'{wd[:4]}-{wd[4:6]}-{wd[6:]}', **r, **o))
cols_m = ['month', 'trade_date', 'weight_date', 'dv_w', 'dv_w_skipnull', 'dv_mv', 'n_matched', 'w_matched', 'w_nonnull', 'official_dv1_pct', 'official_dv2_pct']
n2 = write_csv(os.path.join(OUT, 'csi300_dividend_yield_monthly_2010_2026.csv'), cols_m, monthly)
print('monthly', n2, monthly[0]['month'], monthly[-1]['month'])
# yearly summary printed for README
import collections
by = collections.defaultdict(list)
for r in monthly: by[r['month'][:4]].append(r)
for y in sorted(by):
    v = by[y]
    print(y, 'n', len(v), 'dv_w avg %.2f min %.2f max %.2f | dv_mv avg %.2f | w_nonnull avg %.1f min %.1f' % (
        st.mean(x['dv_w'] for x in v), min(x['dv_w'] for x in v), max(x['dv_w'] for x in v), st.mean(x['dv_mv'] for x in v), st.mean(x['w_nonnull'] for x in v), min(x['w_nonnull'] for x in v)))

# --- official latest-20 table
off_rows = [dict(date=f'{d[:4]}-{d[4:6]}-{d[6:]}', **v) for d, v in sorted(off.items())]
n3 = write_csv(os.path.join(OUT, 'csi300_official_valuation_latest20.csv'), ['date', 'official_pe1', 'official_pe2', 'official_dv1_pct', 'official_dv2_pct'], off_rows)
print('official rows', n3)

# --- legulegu market-wide dividend yield (proxy context, not CSI300)
lg = {}
for name, key in [('上证A股', 'sh_a'), ('深证A股', 'sz_a'), ('创业板', 'chinext')]:
    for r in csv.DictReader(open(os.path.join(WORK, f'ak_gxl_{name}.csv'), encoding='utf-8')):
        d = str(r['日期'])
        if d >= '2024-01-01':
            lg.setdefault(d, {})['date'] = d
            lg[d][f'{key}_dv_lg_pct'] = r['股息率']
lg_rows = [lg[d] for d in sorted(lg)]
cols_l = ['date', 'sh_a_dv_lg_pct', 'sz_a_dv_lg_pct', 'chinext_dv_lg_pct']
n4 = write_csv(os.path.join(OUT, 'market_dividend_yield_lg_sample.csv'), cols_l, lg_rows)
print('legu gxl sample', n4, lg_rows[0]['date'] if lg_rows else None, lg_rows[-1]['date'] if lg_rows else None)
json.dump(dict(files=dict(csi300_dividend_yield_sample=n1, csi300_dividend_yield_monthly=n2, csi300_official_latest20=n3, market_dv_lg_sample=n4),
               err_w=dict(mean=round(st.mean(e), 4), meanabs=round(st.mean(map(abs, e)), 4), maxabs=round(max(map(abs, e)), 4)),
               err_mv=dict(mean=round(st.mean(e2), 4), meanabs=round(st.mean(map(abs, e2)), 4), maxabs=round(max(map(abs, e2)), 4))),
          open(os.path.join(WORK, 'dv_summary.json'), 'w', encoding='utf-8'))
