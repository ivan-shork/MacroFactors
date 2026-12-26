# -*- coding: utf-8 -*-
"""Build data-staging/market-factors/ files: index long history, valuations, derived CSI800, all-A turnover, MA feasibility, coverage.
Usage: python build_market_factors.py <work_dir> <out_dir>
"""
import os, sys, json, csv, sqlite3, collections, datetime as dt, warnings
warnings.filterwarnings('ignore')
import pandas as pd

WORK, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
DB = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'
TODAY = '20261226'


def clean(v):
    if v is None:
        return None
    try:
        if isinstance(v, float) and (v != v or v in (float('inf'), float('-inf'))):
            return None
    except Exception:
        pass
    return v


def num(v, nd=None):
    v = clean(v)
    if v is None:
        return None
    if nd is None:
        return v
    return round(float(v), nd)


def write_csv(path, cols, rows):
    with open(path, 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n'); w.writerow(cols)
        for r in rows:
            w.writerow(['' if clean(r.get(c)) is None else r.get(c) for c in cols])
    return len(rows)


def iso(d8):
    return f'{d8[:4]}-{d8[4:6]}-{d8[6:]}'


def add_years(d8, n):
    y, m, d = int(d8[:4]), int(d8[4:6]), int(d8[6:])
    try:
        x = dt.date(y + n, m, d)
    except ValueError:
        x = dt.date(y + n, m, 28)
    return x.strftime('%Y%m%d')


conv = sqlite3.connect(DB, uri=True)
cal_all = [str(r[0]) for r in conv.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 order by cal_date").fetchall()]

ts = json.load(open(os.path.join(WORK, 'ts_index_all.json'), encoding='utf-8'))
info = json.load(open(os.path.join(WORK, 'ts_index_basic.json'), encoding='utf-8'))
NAME = {k: v['name'] for k, v in info.items()}

# ---------------- A. index_daily long history + sample
DAILY_CODES = ['000001.SH', '000300.SH', '000905.SH', '000906.SH', '000985.CSI', '399006.SZ']
cols_daily = ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount']
long_rows = []; samp_rows = []
for c in DAILY_CODES:
    for r in ts['daily'][c]['rows']:
        row = {k: r.get(k) for k in cols_daily}; row['trade_date'] = iso(r['trade_date'])
        long_rows.append(row)
        if r['trade_date'] >= '20240101':
            samp_rows.append(row)
long_rows.sort(key=lambda r: (r['ts_code'], r['trade_date']))
samp_rows.sort(key=lambda r: (r['ts_code'], r['trade_date']))
n1 = write_csv(os.path.join(OUT, 'index_daily_long_history.csv'), cols_daily, long_rows)
n1s = write_csv(os.path.join(OUT, 'index_daily_sample_2024_2026.csv'), cols_daily, samp_rows)
print('index_daily long', n1, 'sample', n1s, 'range', long_rows[0]['trade_date'], long_rows[-1]['trade_date'])

# ---------------- B. index_dailybasic long history + sample
BASIC_CODES = ['000001.SH', '000016.SH', '000300.SH', '000852.SH', '000905.SH', '000985.CSI', '399006.SZ', '399001.SZ', '000688.SH', '399673.SZ']
cols_basic = ['ts_code', 'trade_date', 'total_mv', 'float_mv', 'total_share', 'float_share', 'free_share', 'turnover_rate', 'turnover_rate_f', 'pe', 'pe_ttm', 'pb']
brows = []; bsamp = []
for c in BASIC_CODES:
    for r in ts['basic'][c]['rows']:
        row = {k: r.get(k) for k in cols_basic}; row['trade_date'] = iso(r['trade_date'])
        brows.append(row)
        if r['trade_date'] >= '20240101':
            bsamp.append(row)
brows.sort(key=lambda r: (r['ts_code'], r['trade_date'])); bsamp.sort(key=lambda r: (r['ts_code'], r['trade_date']))
n2 = write_csv(os.path.join(OUT, 'index_valuation_dailybasic_long.csv'), cols_basic, brows)
n2s = write_csv(os.path.join(OUT, 'index_valuation_dailybasic_sample_2024_2026.csv'), cols_basic, bsamp)
print('index_dailybasic long', n2, 'sample', n2s)

# ---------------- C. official csindex 000906 latest 20 days + derived CSI800 valuation
off = pd.read_csv(os.path.join(WORK, 'ak_csindex_000906.csv'))
off_rows = []
for _, r in off.iterrows():
    d8 = str(r['日期']).replace('-', '')
    off_rows.append(dict(date=iso(d8), index_code=r['指数代码'], index_name=r['指数中文简称'], pe1=r['市盈率1'], pe2=r['市盈率2'],
                          dividend_yield1_pct=r['股息率1'], dividend_yield2_pct=r['股息率2']))
off_rows.sort(key=lambda x: x['date'])
n3 = write_csv(os.path.join(OUT, 'csi800_official_valuation_latest20.csv'),
               ['date', 'index_code', 'index_name', 'pe1', 'pe2', 'dividend_yield1_pct', 'dividend_yield2_pct'], off_rows)
offmap = {r['date'].replace('-', ''): r for r in off_rows}
b300 = {r['trade_date']: r for r in ts['basic']['000300.SH']['rows']}
b500 = {r['trade_date']: r for r in ts['basic']['000905.SH']['rows']}
der_rows = []
for d in sorted(set(b300) & set(b500)):
    a, b = b300[d], b500[d]
    def union(k):
        if not (a.get(k) and b.get(k) and a.get('total_mv') and b.get('total_mv')):
            return None
        return (a['total_mv'] + b['total_mv']) / (a['total_mv'] / a[k] + b['total_mv'] / b[k])
    o = offmap.get(d, {})
    der_rows.append(dict(trade_date=iso(d), pe_derived=num(union('pe'), 4), pe_ttm_derived=num(union('pe_ttm'), 4), pb_derived=num(union('pb'), 4),
                         total_mv_yi=num((a['total_mv'] + b['total_mv']) / 1e8, 2),
                         official_pe1=o.get('pe1'), official_pe2=o.get('pe2'), official_dy1_pct=o.get('dividend_yield1_pct'), official_dy2_pct=o.get('dividend_yield2_pct')))
n4 = write_csv(os.path.join(OUT, 'csi800_valuation_derived_from_000300_000905.csv'),
               ['trade_date', 'pe_derived', 'pe_ttm_derived', 'pb_derived', 'total_mv_yi', 'official_pe1', 'official_pe2', 'official_dy1_pct', 'official_dy2_pct'], der_rows)
errs = [(r['pe_derived'] - r['official_pe1']) for r in der_rows if r['official_pe1'] is not None]
errs_t = [(r['pe_ttm_derived'] - r['official_pe2']) for r in der_rows if r['official_pe2'] is not None]
print('derived csi800', n4, 'range', der_rows[0]['trade_date'], der_rows[-1]['trade_date'], 'of which official', len(errs),
      'pe_derived - official_pe1: mean %.3f meanabs %.3f max %.3f' % (sum(errs)/len(errs), sum(map(abs, errs))/len(errs), max(map(abs, errs))))
print('   pe_ttm_derived - official_pe2: mean %.3f meanabs %.3f max %.3f' % (sum(errs_t)/len(errs_t), sum(map(abs, errs_t))/len(errs_t), max(map(abs, errs_t))))

# ---------------- D. moving-average feasibility (6 indices)
def first_full_bar(rows, min_date=None):
    for r in rows:
        if min_date is not None and r['trade_date'] < min_date:
            continue
        if r.get('open') is not None and r.get('high') is not None and r.get('low') is not None and r.get('amount') is not None:
            return r['trade_date']
    return None

feas = []
for c in DAILY_CODES:
    rows = ts['daily'][c]['rows']
    dates = [r['trade_date'] for r in rows if r.get('close') is not None]
    s0 = dates[0]; e0 = dates[-1]
    meta = info.get(c, {})
    list_date = meta.get('list_date'); base_date = meta.get('base_date')
    n_pre = sum(1 for d in dates if d < list_date)
    for scen, start in (('tushare_full_data', s0), ('post_launch_only', list_date)):
        sd = [d for d in dates if d >= start]
        first_full = first_full_bar(rows, start)
        row = dict(ts_code=c, name=NAME.get(c, ''), scenario=scen, start_date=iso(start), first_obs=iso(sd[0]) if sd else '', last_obs=iso(e0),
                   official_base_date=iso(base_date) if base_date else '', official_list_date=iso(list_date) if list_date else '',
                   first_full_ohlc_bar=iso(first_full) if first_full else '',
                   rows_in_scenario=len(sd), rows_pre_launch_backfilled=n_pre if scen == 'tushare_full_data' else '')
        for h in (5, 10, 20):
            tgt = add_years(start, h)
            hit = next((d for d in dates if d >= tgt and d >= start), None)
            row[f'ma{h}y_first_trade_date'] = iso(hit) if hit else ''
            row[f'ma{h}y_status'] = 'available' if hit else f'not_yet (target {tgt[:4]}-{tgt[4:6]}-{tgt[6:]})'
            row[f'ma{h}y_target_date'] = f'{tgt[:4]}-{tgt[4:6]}-{tgt[6:]}'
            if hit:
                row[f'obs_since_ma{h}y_first'] = sum(1 for d in sd if d >= hit)
            else:
                row[f'obs_since_ma{h}y_first'] = ''
        for yrs, nd in ((5, 1250), (10, 2500), (20, 5000)):
            row[f'ma{yrs}y_{nd}d_first_trade_date'] = iso(sd[nd - 1]) if len(sd) >= nd else ''
        if scen == 'post_launch_only' and n_pre == 0:
            row['note'] = 'list_date 前无回溯数据' + ('（仅基期一行）' if base_date == s0 and c in ('000905.SH', '000906.SH', '000985.CSI', '399006.SZ') else '')
        elif scen == 'tushare_full_data' and n_pre > 0:
            row['note'] = f'含 {n_pre} 个 list_date 前回溯交易日（Tushare index_daily 回填，非当时实时可得）'
        else:
            row['note'] = ''
        feas.append(row)
feas.sort(key=lambda r: (r['ts_code'], r['scenario']))
fcols = ['ts_code', 'name', 'scenario', 'start_date', 'first_obs', 'last_obs', 'official_base_date', 'official_list_date', 'first_full_ohlc_bar', 'rows_in_scenario', 'rows_pre_launch_backfilled',
         'ma5y_target_date', 'ma5y_first_trade_date', 'ma5y_status', 'ma10y_target_date', 'ma10y_first_trade_date', 'ma10y_status',
         'ma20y_target_date', 'ma20y_first_trade_date', 'ma20y_status',
         'ma5y_1250d_first_trade_date', 'ma10y_2500d_first_trade_date', 'ma20y_5000d_first_trade_date',
         'obs_since_ma5y_first', 'obs_since_ma10y_first', 'obs_since_ma20y_first', 'note']
n5 = write_csv(os.path.join(OUT, 'index_moving_average_feasibility.csv'), fcols, feas)
print('feasibility rows', n5)
for r in feas:
    print(' ', r['ts_code'], r['scenario'], 'start', r['start_date'], 'MA20', r['ma20y_first_trade_date'] or r['ma20y_status'], '| MA10', r['ma10y_first_trade_date'] or r['ma10y_status'])

# ---------------- E. all-A turnover from raw_daily_info (DB) + 2025-07-31 live backfill
START, END = '20100104', '20261221'
cal = [d for d in cal_all if START <= d <= END]
di = collections.defaultdict(dict)
for r in conv.execute("select trade_date, ts_code, com_count, total_mv, float_mv, amount, tr, exchange from raw_daily_info where trade_date between ? and ?", (START, END)).fetchall():
    di[str(r[0])][r[1]] = dict(com_count=r[2], total_mv=r[3], float_mv=r[4], amount=r[5], tr=r[6], exchange=r[7])
fix = json.load(open(os.path.join(WORK, 'ts_daily_info_20250731.json'), encoding='utf-8'))['rows']
fixmap = {r['ts_code']: r for r in fix}
turn_rows = []
missing_days = []
for d in cal:
    m = di.get(d, {})
    sh_a = m.get('SH_A'); sh_star = m.get('SH_STAR'); sz = m.get('SZ_MARKET')
    sh_a_src = 'raw_daily_info'
    if sh_a is None and d == '20250731' and 'SH_A' in fixmap:
        f = fixmap['SH_A']; sh_a = dict(com_count=f['com_count'], total_mv=f['total_mv'], float_mv=f['float_mv'], amount=f['amount'], tr=f.get('tr')); sh_a_src = 'live_tushare_daily_info_backfill'
    if not sh_a or not sz or (d >= '20190722' and not sh_star):
        missing_days.append(dict(trade_date=iso(d), missing=','.join(k for k, v in (('SH_A', sh_a), ('SZ_MARKET', sz), ('SH_STAR', sh_star)) if not v)))
        continue
    star_amt = sh_star['amount'] if sh_star else None
    star_fmv = sh_star['float_mv'] if sh_star else None
    star_tmv = sh_star['total_mv'] if sh_star else None
    amt = (sh_a['amount'] or 0) + (star_amt or 0) + (sz['amount'] or 0)
    fmv = (sh_a['float_mv'] or 0) + (star_fmv or 0) + (sz['float_mv'] or 0)
    tmv = (sh_a['total_mv'] or 0) + (star_tmv or 0) + (sz['total_mv'] or 0)
    cnt = (sh_a['com_count'] or 0) + ((sh_star['com_count'] or 0) if sh_star else 0) + (sz['com_count'] or 0)
    turn_rows.append(dict(trade_date=iso(d), sh_a_amount_yi=num(sh_a['amount'], 2), sh_star_amount_yi=num(star_amt, 2), sz_market_amount_yi=num(sz['amount'], 2), total_amount_yi=num(amt, 2),
                          sh_a_float_mv_yi=num(sh_a['float_mv'], 2), sh_star_float_mv_yi=num(star_fmv, 2), sz_market_float_mv_yi=num(sz['float_mv'], 2), total_float_mv_yi=num(fmv, 2),
                          total_mv_yi=num(tmv, 2), com_count_total=cnt,
                          turnover_float_pct=num(amt / fmv * 100, 4), turnover_total_mv_pct=num(amt / tmv * 100, 4),
                          star_included=1 if sh_star else 0, sh_a_source=sh_a_src,
                          sz_tr_vendor=num(sz.get('tr'), 2), sh_a_tr_vendor=num(sh_a.get('tr'), 2)))
tcols = ['trade_date', 'sh_a_amount_yi', 'sh_star_amount_yi', 'sz_market_amount_yi', 'total_amount_yi',
         'sh_a_float_mv_yi', 'sh_star_float_mv_yi', 'sz_market_float_mv_yi', 'total_float_mv_yi', 'total_mv_yi', 'com_count_total',
         'turnover_float_pct', 'turnover_total_mv_pct', 'star_included', 'sh_a_source', 'sz_tr_vendor', 'sh_a_tr_vendor']
n6 = write_csv(os.path.join(OUT, 'all_a_turnover_daily_2010_2026.csv'), tcols, turn_rows)
tv = [r['turnover_float_pct'] for r in turn_rows]
print('all-A turnover rows', n6, 'cal', len(cal), 'missing', len(missing_days), missing_days[:5])
print('  turnover_float_pct min %.3f (%s) max %.3f (%s)' % (min(tv), turn_rows[tv.index(min(tv))]['trade_date'], max(tv), turn_rows[tv.index(max(tv))]['trade_date']))
if missing_days:
    write_csv(os.path.join(OUT, 'all_a_turnover_missing_days.csv'), ['trade_date', 'missing'], [dict(trade_date=x['trade_date'], missing=x['missing']) for x in missing_days])

# ---------------- F. coverage summary
cov = []
# daily_info series
db_info = conv.execute("select ts_code, count(*), min(trade_date), max(trade_date) from raw_daily_info group by ts_code").fetchall()
for code, n, lo, hi in db_info:
    exp = [d for d in cal_all if str(lo) <= d <= str(hi)]
    miss = len(set(exp) - {d for (d,) in conv.execute("select trade_date from raw_daily_info where ts_code=?", (code,))})
    cov.append(dict(dataset='raw_daily_info', series=code, first=iso(str(lo)), last=iso(str(hi)), rows=n, expected_cal_days=len(exp), missing_days=miss, note=''))
# index_daily DB & Tushare
for c in DAILY_CODES:
    dbc = conv.execute("select count(*), min(trade_date), max(trade_date) from raw_index_daily where ts_code=?", (c,)).fetchone()
    tr = ts['daily'][c]
    exp = [d for d in cal_all if tr['first'] <= d <= tr['last']]
    ds = {r['trade_date'] for r in tr['rows']}
    cov.append(dict(dataset='index_daily_tushare_supplement', series=c, first=iso(tr['first']), last=iso(tr['last']), rows=tr['n'],
                    expected_cal_days=len(exp), missing_days=len(set(exp) - ds), note='latest 2026-12-25; DB has: ' + (f'{dbc[0]} rows {iso(str(dbc[1]))}..{iso(str(dbc[2]))}' if dbc and dbc[0] else 'absent')))
    if dbc and dbc[0]:
        exp_db = [d for d in cal_all if str(dbc[1]) <= d <= str(dbc[2])]
        cov.append(dict(dataset='raw_index_daily_db', series=c, first=iso(str(dbc[1])), last=iso(str(dbc[2])), rows=dbc[0], expected_cal_days=len(exp_db), missing_days=len(set(exp_db) - {d for (d,) in conv.execute("select trade_date from raw_index_daily where ts_code=?", (c,))}), note=''))
for c in BASIC_CODES:
    dbc = conv.execute("select count(*), min(trade_date), max(trade_date) from raw_index_dailybasic where ts_code=?", (c,)).fetchone()
    tr = ts['basic'][c]
    exp = [d for d in cal_all if tr['first'] <= d <= tr['last']]
    ds = {r['trade_date'] for r in tr['rows']}
    cov.append(dict(dataset='index_dailybasic_tushare_supplement', series=c, first=iso(tr['first']), last=iso(tr['last']), rows=tr['n'],
                    expected_cal_days=len(exp), missing_days=len(set(exp) - ds), note='DB has: ' + (f'{dbc[0]} rows {iso(str(dbc[1]))}..{iso(str(dbc[2]))}' if dbc and dbc[0] else 'absent')))
    if dbc and dbc[0]:
        exp_db = [d for d in cal_all if str(dbc[1]) <= d <= str(dbc[2])]
        cov.append(dict(dataset='raw_index_dailybasic_db', series=c, first=iso(str(dbc[1])), last=iso(str(dbc[2])), rows=dbc[0], expected_cal_days=len(exp_db), missing_days=len(set(exp_db) - {d for (d,) in conv.execute("select trade_date from raw_index_dailybasic where ts_code=?", (c,))}), note='no dividend yield field'))
cov.append(dict(dataset='all_a_turnover_constructed', series='SH_A+SH_STAR+SZ_MARKET', first=iso(START), last=iso(END), rows=len(turn_rows), expected_cal_days=len(cal), missing_days=len(missing_days), note='2025-07-31 SH_A from live Tushare daily_info backfill; excludes BJ'))
cov.append(dict(dataset='index_valuation_csi800', series='000906.SH', first='', last='', rows=0, expected_cal_days='', missing_days='', note='index_dailybasic returns 0 rows for 000906.SH / 000906.CSI; use derived_from_000300_000905 or official csindex latest 20 days'))
n7 = write_csv(os.path.join(OUT, 'coverage_summary.csv'), ['dataset', 'series', 'first', 'last', 'rows', 'expected_cal_days', 'missing_days', 'note'], cov)
print('coverage rows', n7)

# ---------------- G. quality / gap notes CSV
notes = [
    dict(item='all_a_turnover', detail='2010-01-04..2026-12-21 SSE 交易日 4120 天全部有构造值；其中 2025-07-31 的 SH_A 在 data/macro.db 缺失，用 Tushare 实时接口 daily_info 取到（com_count 1693, amount 6647.07 亿, float_mv 474211.95 亿），sh_a_source=live_tushare_daily_info_backfill；其余 4119 天来自库内 raw_daily_info。'),
    dict(item='all_a_turnover', detail='口径：全A = 上交所 A 股（SH_A + 2019-07-22 起 SH_STAR）+ 深交所 A 股（SZ_MARKET，含主板/创业板/原中小板），不含 B 股、不含北交所（daily_info 无北交所板块；raw_daily 最近 61 日中北交所成交额约占沪深 A 股的 0.1%–0.7%，2026-12-18 为 99.0 亿 vs 13480.5 亿 = 0.73%）。'),
    dict(item='all_a_turnover', detail='SH_A 在 2019-07-22 之前为科创板推出前全部沪市 A 股；2019-07-22 起 SH_A 不含科创板，需加 SH_STAR（已验证 SH_MARKET = SH_A + SH_B + SH_STAR 全部日期成立，2025-07-31 补入后亦成立）。'),
    dict(item='all_a_turnover', detail='turnover_float_pct = total_amount_yi / total_float_mv_yi × 100（成交额 ÷ 流通市值）；参考 turnover_total_mv_pct = 成交额 ÷ 总市值 × 100。daily_info 自带 tr 字段口径不一致（见 README §5），不采用。'),
    dict(item='raw_daily_info', detail='SZ 子板块（SZ_MAIN/SZ_GEM/SZ_SME）的 total_mv/float_mv/amount 字段在 2010–2020-05 期间错乱（如 SZ_GEM 2019-12-02 total_mv 0.000562）；仅 com_count 加总与 SZ_MARKET 一致。2020-06-01 起子板块字段与 SZ_MARKET 一致。全A构造只用 SZ_MARKET，不受影响。'),
    dict(item='raw_daily_info', detail='SH_A 缺 2025-07-31（库内），SH_FUND/SH_FUND_ETF/SH_FUND_LOF 同日同缺（已由实时接口补 SH_A）；SH_FUND_CEF 止于 2022-03-21、SH_FUND_METF 止于 2022-09-02、SH_FUND_REP 止于 2026-10-27、SH_REP 止于 2026-12-17；SZ_A/SZ_B/SZ_BOND/SZ_FUND 等止于 2021-06-18，SZ_SME 止于 2021-04-02（合并进主板）。'),
    dict(item='index_daily', detail='000300.SH 的 Tushare index_daily 含 2002-01-04..2004-12-31 共 721 个交易日（close 与 amount 有值，但 open/high/low 为空，为回溯数据）；完整 OHLC 自 2005-01-04 起。000905.SH/000906.SH/000985.CSI 含 2004-12-31 基期一行（close=1000，无成交量/成交额），完整 bar 自 2005-01-04。399006.SZ 含 2010-05-31 基期一行，完整 bar 自 2010-06-01。'),
    dict(item='index_daily', detail='库内 raw_index_daily 缺 000001.SH（上证指数）与 000906.SH（中证800）日线；本目录已用 Tushare index_daily 补齐并延长到 2026-12-25（库内大部分到 2026-12-21）。与库内重叠日期逐日一致（000300/000905/000985/399006 共 20027 行 close/vol/amount 0 差异）。'),
    dict(item='index_dailybasic', detail='Tushare index_dailybasic 对 000906.SH / 000906.CSI 均返回 0 行；000300/000905/000985/399006/000016/000852 与库内重叠值一致（仅 2026-12-21 个别 pe_ttm 差 1e-4 级）。其数据来源为「Tushare 社区统计计算」，非中证官方口径。无股息率字段；中证官方股息率只能从 csindex xls 取近 20 日。'),
    dict(item='index_dailybasic', detail='上证综指 000001.SH 估值 Tushare 可取自 2004-01-02（库内原本没有）；已补入；无官方股息率。000906 中证800 估值为 000300+000905 推导（非观测，标注 derived），对照中证官方近 20 日市盈率1（总股本）平均绝对差见 README §4。'),
]
n8 = write_csv(os.path.join(OUT, 'data_quality_notes.csv'), ['item', 'detail'], notes)
print('notes rows', n8)
json.dump(dict(files=dict(index_daily_long=n1, index_daily_sample=n1s, basic_long=n2, basic_sample=n2s, csi800_official=n3, csi800_derived=n4, feasibility=n5, turnover=n6, coverage=n7, notes=n8), turnover_missing=len(missing_days)), open(os.path.join(WORK, 'mf_summary.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('DONE')
