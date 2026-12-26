# -*- coding: utf-8 -*-
"""Build series available directly from macro.db (read-only, immutable=1):
  term_credit_spread_daily.csv, term_credit_spread_key_dates.csv  (item: 期限/信用利差)
  buffett_indicator_monthly.csv, buffett_indicator_key_dates.csv (item: 巴菲特指标/证券化率)
  csi300_dividend_yield_erp_monthly_2010_2026.csv               (item: 股息率EPS/ERP, joins v3 reconstructed dv)
  limit_stats_db_61d.csv                                         (item: 广度极值, DB retained window sample)
Usage: python build_db_series.py <out_dir> [v3_csi300_monthly_csv]
"""
import os, sys, csv, sqlite3

OUT = sys.argv[1]
V3_DV = sys.argv[2] if len(sys.argv) > 2 else 'D:/workspace/avensProject/MacroFactors/data-staging/v3-candidates/csi300_dividend_yield_monthly_2010_2026.csv'
os.makedirs(OUT, exist_ok=True)
DB = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'


def write_csv(name, cols, rows):
    with open(os.path.join(OUT, name), 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n'); w.writerow(cols)
        for r in rows:
            w.writerow(['' if r.get(c) is None else r.get(c) for c in cols])
    return len(rows)


def iso(d):
    return f'{d[:4]}-{d[4:6]}-{d[6:]}' if d else None


def r(v, nd):
    return None if v is None else round(float(v), nd)


con = sqlite3.connect(DB, uri=True)

# ---------------- 1. term spread / credit spread (raw_bond_china_yield)
curves = {'gov': '中债国债收益率曲线', 'mtn': '中债中短期票据收益率曲线(AAA)', 'bank': '中债商业银行普通债收益率曲线(AAA)'}
data = {}
for d, cn, y3m, y1, y3, y5, y10 in con.execute(
        "select date, curve_name, y_3m, y_1y, y_3y, y_5y, y_10y from raw_bond_china_yield order by date"):
    key = next((k for k, v in curves.items() if v == cn), None)
    if key:
        data.setdefault(d, {})[key] = dict(y3m=y3m, y1=y1, y3=y3, y5=y5, y10=y10)

rows = []
for d in sorted(data):
    g = data[d].get('gov', {}); m = data[d].get('mtn', {}); b = data[d].get('bank', {})
    if g.get('y10') is None:
        continue
    sp = lambda a, c: (round(a - c, 4) if a is not None and c is not None else None)
    rows.append(dict(trade_date=iso(d),
                     y_gov_3m=g.get('y3m'), y_gov_1y=g.get('y1'), y_gov_3y=g.get('y3'), y_gov_5y=g.get('y5'), y_gov_10y=g.get('y10'),
                     y_aaa_mtn_3m=m.get('y3m'), y_aaa_mtn_1y=m.get('y1'), y_aaa_mtn_3y=m.get('y3'), y_aaa_mtn_5y=m.get('y5'),
                     y_aaa_bank_1y=b.get('y1'),
                     term_spread_10y_1y=sp(g.get('y10'), g.get('y1')),
                     term_spread_10y_3m=sp(g.get('y10'), g.get('y3m')),
                     term_spread_5y_1y=sp(g.get('y5'), g.get('y1')),
                     credit_spread_1y=sp(m.get('y1'), g.get('y1')),
                     credit_spread_3y=sp(m.get('y3'), g.get('y3')),
                     credit_spread_5y=sp(m.get('y5'), g.get('y5')),
                     credit_spread_bank_aaa_1y=sp(b.get('y1'), g.get('y1'))))
cols = ['trade_date', 'y_gov_3m', 'y_gov_1y', 'y_gov_3y', 'y_gov_5y', 'y_gov_10y',
        'y_aaa_mtn_3m', 'y_aaa_mtn_1y', 'y_aaa_mtn_3y', 'y_aaa_mtn_5y', 'y_aaa_bank_1y',
        'term_spread_10y_1y', 'term_spread_10y_3m', 'term_spread_5y_1y',
        'credit_spread_1y', 'credit_spread_3y', 'credit_spread_5y', 'credit_spread_bank_aaa_1y']
n1 = write_csv('term_credit_spread_daily.csv', cols, rows)
print('term_credit_spread_daily', n1, rows[0]['trade_date'], rows[-1]['trade_date'])

episodes = [
    ('2008-10-28', '2008 金融危机底部区域'), ('2013-06-24', '2013 钱荒'), ('2014-01-02', '2014 年初'),
    ('2015-06-12', '2015 股灾前'), ('2015-08-26', '2015 二次探底'), ('2016-01-27', '2016 熔断后'),
    ('2018-10-18', '2018 底部'), ('2020-02-03', '2020 疫情后首日'), ('2022-04-26', '2022 年 4 月低点'),
    ('2024-02-05', '2024-02 小微盘/雪球冲击'), ('2024-09-23', '2024-09 政策拐底前'), ('2025-04-07', '2025-04 关税冲击'),
    ('2026-12-21', '最新'),
]
idx = {r['trade_date']: r for r in rows}
ep_out = []
for d, name in episodes:
    if d in idx:
        rr = dict(idx[d]); rr['event'] = name; ep_out.append(rr)
    else:
        print('  episode date missing in bond data:', d)
n1b = write_csv('term_credit_spread_key_dates.csv', ['trade_date', 'event'] + cols[1:], ep_out)
print('term_credit_spread_key_dates', n1b)

# ---------------- 2. Buffett indicator / securities-ization ratio
# total A-share market cap (亿元): same scope as data-staging/market-factors all-A turnover:
#   SH_A + SH_STAR + SZ_MARKET (no Beijing Stock Exchange). From 2019-01-02 SH_MARKET = SH_A + SH_B + SH_STAR,
#   so use (SH_MARKET - SH_B) for SH A-shares on days where SH_A is missing/for all dates >=2019-01-02.
info = {}
for d, code, mv in con.execute("select trade_date, ts_code, total_mv from raw_daily_info where trade_date between '20100101' and '20261231'"):
    info.setdefault(str(d), {})[code] = mv
cal = [str(x[0]) for x in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 and cal_date between '20100101' and '20261231' order by cal_date")]


def a_share_mv(d):
    x = info.get(d, {})
    if d >= '20190102' and x.get('SH_MARKET') is not None and x.get('SH_B') is not None:
        # SH_MARKET = SH_A + SH_B + SH_STAR (all Shanghai A-shares already included)
        total = (x['SH_MARKET'] - x['SH_B']) + (x.get('SZ_MARKET') or 0.0)
        note = 'SH_A row absent in raw_daily_info; derived from SH_MARKET-SH_B' if x.get('SH_A') is None else ''
    elif x.get('SH_A') is not None:
        total = x['SH_A'] + (x.get('SH_STAR') or 0.0) + (x.get('SZ_MARKET') or 0.0); note = ''
    else:
        return None, 'missing'
    return total, note


# GDP: raw_cn_gdp gdp is cumulative nominal GDP (亿元) within the year; derive single-quarter and TTM
cum = {}
for q, gdp in con.execute("select quarter, gdp from raw_cn_gdp where quarter >= '2000Q1' order by quarter"):
    cum[q] = gdp
single = {}
for q, g in cum.items():
    y, qn = q[:4], int(q[-1])
    if qn == 1:
        single[q] = g
    else:
        prev = cum.get(f'{y}Q{qn-1}')
        if prev is not None:
            single[q] = g - prev
qs = sorted(single)
qend = {f'{y}Q{n}': f'{y}-{["03-31","06-30","09-30","12-31"][n-1]}' for y in range(2000, 2027) for n in (1, 2, 3, 4)}
ttm = {}
for i, q in enumerate(qs):
    if i >= 3:
        ttm[q] = sum(single[qs[j]] for j in range(i - 3, i + 1))
annual = {str(y): cum.get(f'{y}Q4') for y in range(2000, 2026) if cum.get(f'{y}Q4') is not None}


def gdp_asof(d):
    # latest quarter whose period end <= date (no release-lag adjustment; NOT PIT-safe, see README)
    q_use = None
    for q in qs:
        if qend.get(q, '9999') <= d:
            q_use = q
    y_use = str(int(d[:4]) - 1)
    return q_use, ttm.get(q_use), y_use, annual.get(y_use)


month_last = {}
for d in cal:
    if d <= '20261221':
        month_last[d[:6]] = d
brows = []
for m in sorted(month_last):
    d = month_last[m]
    mv, note = a_share_mv(d)
    q, gttm, y, gann = gdp_asof(iso(d))
    brut = dict(month=f'{m[:4]}-{m[4:]}', trade_date=iso(d), total_mv_yi=r(mv, 2),
                gdp_quarter_used=q, gdp_ttm_yi=r(gttm, 2),
                buffett_ttm_pct=r(mv / gttm * 100, 2) if mv and gttm else None,
                gdp_year_used=y, gdp_annual_yi=r(gann, 2),
                buffett_annual_pct=r(mv / gann * 100, 2) if mv and gann else None,
                total_mv_note=note)
    brows.append(brut)
cols_b = ['month', 'trade_date', 'total_mv_yi', 'gdp_quarter_used', 'gdp_ttm_yi', 'buffett_ttm_pct',
          'gdp_year_used', 'gdp_annual_yi', 'buffett_annual_pct', 'total_mv_note']
n2 = write_csv('buffett_indicator_monthly.csv', cols_b, brows)
print('buffett monthly', n2, brows[0]['month'], brows[-1]['month'], 'latest', brows[-1])

kdates = [('2010-12-31', '2010 年末'), ('2015-06-12', '2015 股灾前'), ('2018-10-18', '2018 底部'),
          ('2024-02-05', '2024-02 底部'), ('2024-09-23', '2024-09 政策底前'), ('2026-12-21', '最新')]
krows = []
for d, name in kdates:
    mv, note = a_share_mv(d.replace('-', ''))
    q, gttm, y, gann = gdp_asof(d)
    krows.append(dict(trade_date=iso(d.replace('-', '')), event=name, total_mv_yi=r(mv, 2),
                      gdp_quarter_used=q, gdp_ttm_yi=r(gttm, 2),
                      buffett_ttm_pct=r(mv / gttm * 100, 2) if mv and gttm else None,
                      gdp_year_used=y, gdp_annual_yi=r(gann, 2),
                      buffett_annual_pct=r(mv / gann * 100, 2) if mv and gann else None))
n2b = write_csv('buffett_indicator_key_dates.csv', ['trade_date', 'event', 'total_mv_yi', 'gdp_quarter_used', 'gdp_ttm_yi',
                                                     'buffett_ttm_pct', 'gdp_year_used', 'gdp_annual_yi', 'buffett_annual_pct'], krows)
print('buffett key dates', n2b, krows[-1])

# ---------------- 3. CSI300 dividend-yield ERP monthly (v3 reconstruction + 10Y govt)
y10 = {}
for d, y in con.execute("select date, y_10y from raw_bond_china_yield where curve_name='中债国债收益率曲线'"):
    y10[str(d)] = y

if os.path.exists(V3_DV):
    dv = list(csv.DictReader(open(V3_DV, encoding='utf-8')))
    out = []
    for r0 in dv:
        td = r0['trade_date']
        tdc = td.replace('-', '')
        y = y10.get(tdc)
        if y is None:  # nearest earlier trading day
            prev = [d for d in y10 if d <= tdc]
            y = y10[max(prev)] if prev else None
        dw = float(r0['dv_w']) if r0.get('dv_w') not in (None, '') else None
        dm = float(r0['dv_mv']) if r0.get('dv_mv') not in (None, '') else None
        iso2 = lambda x: x if '-' in x else iso(x)
        out.append(dict(month=r0['month'], trade_date=iso2(td), weight_date=iso2(r0['weight_date']),
                        dv_w=dw, dv_w_skipnull=r(r0.get('dv_w_skipnull'), 4) if r0.get('dv_w_skipnull') else None,
                        dv_mv=dm, w_nonnull=r(r0.get('w_nonnull'), 2) if r0.get('w_nonnull') else None,
                        y_gov_10y_yi=r(y, 4) if y is not None else None,
                        erp_dv_w_pct=r(dw - y, 4) if dw is not None and y is not None else None,
                        erp_dv_mv_pct=r(dm - y, 4) if dm is not None and y is not None else None))
    cols_d = ['month', 'trade_date', 'weight_date', 'dv_w', 'dv_w_skipnull', 'dv_mv', 'w_nonnull',
              'y_gov_10y', 'erp_dv_w_pct', 'erp_dv_mv_pct']
    # fix column naming alignment
    for x in out:
        x['y_gov_10y'] = x.pop('y_gov_10y_yi')
        x['y_gov_10y'] = x['y_gov_10y']
    # rename y_gov_10y values already in % (bond yield), no extra scaling
    n3 = write_csv('csi300_dividend_yield_erp_monthly_2010_2026.csv', cols_d, out)
    print('csi300 dv erp monthly', n3, out[0]['month'], out[-1]['month'], 'latest', out[-1])
else:
    print('WARN v3 dv file missing:', V3_DV)

# ---------------- 4. breadth: DB limit_stats retained 61-day window
ls = []
for r0 in con.execute("select trade_date,total_stocks,up_limit_count,down_limit_count,up_limit_ratio,down_limit_ratio,source,computed_at from limit_stats order by trade_date"):
    ls.append(dict(trade_date=iso(str(r0[0])), total_stocks=r0[1], up_limit_count=r0[2], down_limit_count=r0[3],
                   up_limit_ratio=r(r0[4], 4), down_limit_ratio=r(r0[5], 4), source=r0[6], computed_at=r0[7]))
n4 = write_csv('limit_stats_db_61d.csv', ['trade_date', 'total_stocks', 'up_limit_count', 'down_limit_count', 'up_limit_ratio', 'down_limit_ratio', 'source', 'computed_at'], ls)
print('limit_stats db rows', n4, ls[0]['trade_date'], ls[-1]['trade_date'])

# coverage facts for README
print('bond rows', len(rows), 'gov start', rows[0]['trade_date'], 'credit1y nonnull', sum(1 for x in rows if x['credit_spread_1y'] is not None))
print('gdp quarters', qs[0], qs[-1], 'annual years', min(annual), max(annual))
