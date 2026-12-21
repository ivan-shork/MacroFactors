# -*- coding: utf-8 -*-
"""Build the social-financing history files.
Usage: python build_afre.py <work_dir> <out_dir>
Reads: Tushare JSON pulls, PBoC article extracts, macro.db (read-only + immutable). Writes CSVs to <out_dir>.
"""
import sys, os, json, collections, datetime as dt
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common, pbc_parse, rules

WORK, OUT = sys.argv[1], sys.argv[2]
TUSHARE_AT = common.load_tushare(WORK, 'sf_month')['fetched_at']
GDP_AT = common.load_tushare(WORK, 'cn_gdp')['fetched_at']
PBC_AT = json.load(open(os.path.join(WORK, 'pbc_articles.json'), encoding='utf-8'))['fetched_at']
GENERATED = dt.datetime.now().isoformat(timespec='seconds')


def month_list(p0, p1):
    out, p = [], p0
    while p <= p1:
        out.append(p); p = rules.add_months(p, 1)
    return out


def diff2(a, b):
    return round(a - b, 2) if (a is not None and b is not None) else None


# ---------------------------------------------------------------- PBoC reports
arts = json.load(open(os.path.join(WORK, 'pbc_articles.json'), encoding='utf-8'))['articles']
reports = []
for r in arts:
    info = pbc_parse.period_of(r['title'])
    if info is None:
        continue
    p = pbc_parse.parse_report(r)
    group, kind, period, scope = info
    pub = r.get('pubdate_meta') or r['list_date']
    ts = r.get('url_timestamp')
    ptime = ts[11:] if (ts and ts[:10] == pub) else ''
    rk = ('money_merged' if p.get('stock_wanyi') is not None else 'money') if kind == 'money' else kind
    reports.append(dict(period=period, report_kind=rk, scope=scope, report_title=r['title'], publish_date=pub,
                        publish_time=ptime, list_date=r['list_date'], url=r['url'], list_page=r['list_page'],
                        first_para=(r.get('paragraphs') or [''])[0], fetched_at=r['fetched_at'], **p))
reports.sort(key=lambda x: (x['period'], x['publish_date']))

stock_rep, flow_rep = {}, {}
for x in reports:
    k = x['report_kind']
    if k in ('stock', 'money_merged') and x['stock_wanyi'] is not None:
        stock_rep.setdefault(x['period'], x)
    if k in ('flow', 'generic', 'money_merged') and (x['flow_month_yi'] is not None or x['flow_cum_yi'] is not None):
        flow_rep.setdefault(x['period'], x)

# ---------------------------------------------------------------- Tushare + DB
sf_rows = sorted(common.tushare_rows(WORK, 'sf_month'), key=lambda r: r['month'])
sf = {f"{r['month'][:4]}-{r['month'][4:6]}": r for r in sf_rows}
con = common.open_db()
db_stock = {r[0]: r for r in con.execute("select period, stock, growth_rate, publish_date from raw_pbc_afre_stock where item='社会融资规模存量'").fetchall()}
db_flow = {r[0]: r[1] for r in con.execute("select period, value from raw_pbc_afre_flow where item='社会融资规模增量'").fetchall()}
db_macro = {}
for ind, per, val in con.execute("select indicator, period, value from macro_raw where indicator like 'afre%'").fetchall():
    db_macro.setdefault(ind, {})[per] = val

# ---------------------------------------------------------------- first-release monthly flow
# Reports give either the single month ("N月份社会融资规模增量为…"), a year-to-date figure ("前N个月…累计为…" / "一季度…"),
# or both. Rebuild the year-to-date chain per calendar year and difference it when the single month is not stated.
mon_fr, mon_how, cum_fr = {}, {}, {}
months_all = month_list('2002-01', '2026-11')
ytd = ytd_period = None
for p in months_all:
    x = flow_rep.get(p)
    if p[5:] == '01':
        ytd = ytd_period = None                   # new year: nothing carried over
    if x is None:
        continue
    m, c = x['flow_month_yi'], x['flow_cum_yi']
    if m is not None:
        mon_fr[p] = m; mon_how[p] = 'parsed'
    contiguous = (ytd is not None and ytd_period == rules.add_months(p, -1))
    if c is not None:
        cum_fr[p] = c
        if m is None and (p[5:] == '01' or contiguous):      # difference only across one month, never across a quarter gap
            mon_fr[p] = c if p[5:] == '01' else round(c - ytd, 4); mon_how[p] = 'derived_ytd'
        ytd, ytd_period = c, p
    elif m is not None:
        ytd, ytd_period = (round(ytd + m, 4) if contiguous else m), p
    else:
        ytd = ytd_period = None

# ---------------------------------------------------------------- GDP (cn_gdp, cumulated within the year) and an as-of view
gdp_rows = common.tushare_rows(WORK, 'cn_gdp')
gdp_cum = {r['quarter']: r['gdp'] for r in gdp_rows}


def gdp_single(q):
    if q not in gdp_cum:
        return None
    y, n = int(q[:4]), int(q[5])
    return gdp_cum[q] - (gdp_cum.get(f'{y}Q{n - 1}', 0.0) if n > 1 else 0.0)


def gdp_pub(q):
    y, n = int(q[:4]), int(q[5])
    m, yy = n * 3 + 1, y
    if m == 13:
        m, yy = 1, y + 1
    return f'{yy:04d}-{m:02d}-20'          # nominal rule: 20th of the month after the quarter (see README)


def gdp_asof(publish_iso):
    best = None
    for q in gdp_cum:
        if gdp_pub(q) <= publish_iso and (best is None or gdp_pub(q) > gdp_pub(best)):
            best = q
    if best is None:
        return None, None, None
    vals = [gdp_single(rules.add_quarters(best, -i)) for i in range(4)]
    ttm = round(sum(vals), 1) if all(v is not None for v in vals) else None
    y, n = int(best[:4]), int(best[5])
    annual = gdp_cum.get(f'{y}Q4') if n == 4 else gdp_cum.get(f'{y - 1}Q4')     # latest full year already published
    return best, ttm, annual


# ---------------------------------------------------------------- afre publish dates (flow and stock are separate reports before 2025-09)
def flow_publish(p):
    """-> (date, source, is_actual) for the monthly increment."""
    f = flow_rep.get(p)
    if f and f['report_kind'] in ('flow', 'generic'):
        return f['publish_date'], 'pbc_flow_report', 1
    if f and f['report_kind'] == 'money_merged':
        return f['publish_date'], 'pbc_money_report_merged', 1
    nom, code = rules.nominal_publish('pbc_afre_flow', p)
    return nom, code, 0


def stock_publish(p):
    """-> (date, source, is_actual) for the outstanding stock."""
    s = stock_rep.get(p)
    if s and s['report_kind'] == 'stock':
        return s['publish_date'], 'pbc_stock_report', 1
    if s and s['report_kind'] == 'money_merged':
        return s['publish_date'], 'pbc_money_report_merged', 1
    nom, code = rules.nominal_publish('pbc_afre_stock', p)
    return nom, code, 0


# ---------------------------------------------------------------- caliber switch of the first-release reports (derived from the data)
def first_release_switch(kind):
    """First month from which the first-release figure is on the revised (current) caliber:
    the month after the last one (from 2017-01) whose first-release figure is more than 5 percent away from the revised one."""
    last_old = None
    for p in month_list('2017-01', '2021-12'):
        if kind == 'stock':
            s = stock_rep.get(p)
            a, b = (s['stock_wanyi'], sf.get(p, {}).get('stk_endval')) if s else (None, None)
        else:
            a, b = mon_fr.get(p), sf.get(p, {}).get('inc_month')
        if a is not None and b and abs(a - b) / abs(b) > 0.05:
            last_old = p
    return rules.add_months(last_old, 1) if last_old else None


STOCK_SWITCH = first_release_switch('stock')
FLOW_SWITCH = first_release_switch('flow')

# ---------------------------------------------------------------- history rows
months = month_list('2002-01', '2026-11')
hist = []
for p in months:
    t = sf.get(p, {})
    s, f = stock_rep.get(p), flow_rep.get(p)
    row = collections.OrderedDict()
    row['month'] = p
    row['inc_month_yi'] = t.get('inc_month')
    row['inc_cum_yi'] = t.get('inc_cumval')
    row['stock_wanyi_tushare'] = t.get('stk_endval')
    row['stock_wanyi_at_release'] = s['stock_wanyi'] if s else None
    row['stock_yoy_at_release_pct'] = s['stock_yoy_pct'] if s else None
    row['rmb_loans_yoy_at_release_pct'] = s['rmb_loans_yoy_pct'] if s else None
    row['gov_bonds_yoy_at_release_pct'] = s['gov_bonds_yoy_pct'] if s else None
    d = db_stock.get(p)
    row['stock_wanyi_db'] = d[1] if d else None
    row['stock_yoy_db_pct'] = d[2] if d else None
    row['stock_yoy_tushare_levels_pct'] = None
    prev12 = rules.add_months(p, -12)
    if t.get('stk_endval') is not None and sf.get(prev12, {}).get('stk_endval') and p >= '2018-01':
        row['stock_yoy_tushare_levels_pct'] = round(t['stk_endval'] / sf[prev12]['stk_endval'] * 100 - 100, 2)
    if d and d[2] is not None:
        row['stock_yoy_revised_pct'] = d[2]; row['stock_yoy_revised_source'] = 'db_official'
    elif row['stock_yoy_tushare_levels_pct'] is not None:
        row['stock_yoy_revised_pct'] = row['stock_yoy_tushare_levels_pct']; row['stock_yoy_revised_source'] = 'tushare_levels'
    else:
        row['stock_yoy_revised_pct'] = None; row['stock_yoy_revised_source'] = ''
    row['flow_month_at_release_yi'] = mon_fr.get(p)
    row['flow_at_release_how'] = mon_how.get(p, '')
    row['flow_cum_at_release_yi'] = f['flow_cum_yi'] if f else None
    row['stock_report_caliber'] = ('NEW' if p >= (STOCK_SWITCH or '9999') else 'OLD') if s else ''
    row['flow_report_caliber'] = ('NEW' if p >= (FLOW_SWITCH or '9999') else 'OLD') if (p in mon_fr) else ''
    row['flow_caliber'] = 'OLD_PRE2017' if p < '2017-01' else 'NEW_FROM_2017'
    row['stock_caliber_tushare'] = ('' if row['stock_wanyi_tushare'] is None else ('OLD_PRE2017' if p < '2017-01' else 'NEW_FROM_2017'))
    row['flow_publish_date'], row['flow_publish_date_source'], row['flow_publish_date_is_actual'] = flow_publish(p)
    row['stock_publish_date'], row['stock_publish_date_source'], row['stock_publish_date_is_actual'] = stock_publish(p)
    hist.append(row)

for i, row in enumerate(hist):
    p = row['month']
    win = [hist[j]['inc_month_yi'] for j in range(max(0, i - 11), i + 1)]
    row['flow12m_yi'] = round(sum(win), 2) if len(win) == 12 and all(v is not None for v in win) else None
    a12 = hist[i - 12] if i >= 12 else None
    row['afre_impulse_at_release_pp'] = diff2(row['stock_yoy_at_release_pct'], a12['stock_yoy_at_release_pct']) if a12 else None
    # the at-release impulse mixes calibers when the report caliber changed inside its 12-month window
    row['impulse_at_release_caliber_mix'] = 1 if (row['stock_report_caliber'] == 'NEW' and a12 is not None and a12['stock_report_caliber'] == 'OLD') else 0
    row['afre_impulse_revised_pp'] = diff2(row['stock_yoy_revised_pct'], a12['stock_yoy_revised_pct']) if a12 else None
    # recommended: keep one caliber inside every impulse. Official at-release growth rates as long as both ends share a
    # caliber (through 2019-11); the revised series where they do not (2019-12 .. 2020-11; the 2018 base comes from the
    # revised levels). From 2021-01 both definitions coincide.
    if row['afre_impulse_at_release_pp'] is not None and row['impulse_at_release_caliber_mix'] == 0:
        row['afre_impulse_recommended_pp'] = row['afre_impulse_at_release_pp']; row['afre_impulse_recommended_basis'] = 'at_release'
    elif row['afre_impulse_revised_pp'] is not None:
        row['afre_impulse_recommended_pp'] = row['afre_impulse_revised_pp']; row['afre_impulse_recommended_basis'] = 'revised'
    else:
        row['afre_impulse_recommended_pp'] = None; row['afre_impulse_recommended_basis'] = ''
    q, ttm, ann = gdp_asof(row['flow_publish_date'])
    row['gdp_asof_quarter'] = q
    row['gdp_ttm_asof_yi'] = ttm
    row['gdp_annual_asof_yi'] = ann
    r_t = round(row['flow12m_yi'] / ttm * 100, 3) if (row['flow12m_yi'] is not None and ttm) else None
    r_a = round(row['flow12m_yi'] / ann * 100, 3) if (row['flow12m_yi'] is not None and ann) else None
    row['flow12m_to_gdp_ttm_pct'] = r_t
    row['flow12m_to_gdp_annual_pct'] = r_a
    row['proxy_impulse_ttm_pp'] = round(r_t - a12['flow12m_to_gdp_ttm_pct'], 3) if (r_t is not None and a12 is not None and a12['flow12m_to_gdp_ttm_pct'] is not None) else None
    row['proxy_impulse_annual_pp'] = round(r_a - a12['flow12m_to_gdp_annual_pct'], 3) if (r_a is not None and a12 is not None and a12['flow12m_to_gdp_annual_pct'] is not None) else None
    # the flow proxy compares two rolling windows; both must sit on one side of the 2017-01 flow-caliber break
    row['proxy_caliber_valid'] = 1 if (row['proxy_impulse_ttm_pp'] is not None and (p < '2017-01' or p >= '2018-01')) else 0

# order columns
HC = ['month', 'inc_month_yi', 'inc_cum_yi', 'stock_wanyi_tushare',
      'stock_wanyi_at_release', 'stock_yoy_at_release_pct', 'rmb_loans_yoy_at_release_pct', 'gov_bonds_yoy_at_release_pct',
      'stock_wanyi_db', 'stock_yoy_db_pct', 'stock_yoy_tushare_levels_pct', 'stock_yoy_revised_pct', 'stock_yoy_revised_source',
      'afre_impulse_at_release_pp', 'impulse_at_release_caliber_mix', 'afre_impulse_revised_pp', 'afre_impulse_recommended_pp', 'afre_impulse_recommended_basis',
      'flow_month_at_release_yi', 'flow_at_release_how', 'flow_cum_at_release_yi',
      'flow12m_yi', 'gdp_asof_quarter', 'gdp_ttm_asof_yi', 'gdp_annual_asof_yi', 'flow12m_to_gdp_ttm_pct', 'flow12m_to_gdp_annual_pct',
      'proxy_impulse_ttm_pp', 'proxy_impulse_annual_pp', 'proxy_caliber_valid',
      'flow_caliber', 'stock_caliber_tushare', 'stock_report_caliber', 'flow_report_caliber',
      'flow_publish_date', 'flow_publish_date_source', 'flow_publish_date_is_actual',
      'stock_publish_date', 'stock_publish_date_source', 'stock_publish_date_is_actual']
hist = [collections.OrderedDict((c, r.get(c)) for c in HC) for r in hist]

# ---------------------------------------------------------------- verification vs DB (overlap 2019-01 .. 2026-11)
verify = []
for row in hist:
    p = row['month']
    if p < '2019-01':
        continue
    dbv = db_stock.get(p)
    items = [
        ('stock_wanyi', row['stock_wanyi_tushare'], dbv[1] if dbv else None, 'Tushare sf_month.stk_endval', 'raw_pbc_afre_stock.stock', 'level'),
        ('stock_wanyi', row['stock_wanyi_at_release'], dbv[1] if dbv else None, 'PBoC 报告首段（首次发布）', 'raw_pbc_afre_stock.stock', 'level'),
        ('stock_yoy_pct', row['stock_yoy_at_release_pct'], dbv[2] if dbv else None, 'PBoC 报告首段（首次发布）', 'raw_pbc_afre_stock.growth_rate', 'yoy'),
        ('inc_month_yi', row['inc_month_yi'], db_flow.get(p), 'Tushare sf_month.inc_month', 'raw_pbc_afre_flow.value', 'flow_tushare'),
        ('inc_month_yi', row['flow_month_at_release_yi'], db_flow.get(p), 'PBoC 报告首段（首次发布）', 'raw_pbc_afre_flow.value', 'flow_release'),
        ('rmb_loans_yoy_pct', row['rmb_loans_yoy_at_release_pct'], db_macro.get('afre_rmb_loans_yoy', {}).get(p), 'PBoC 报告首段（首次发布）', 'macro_raw.afre_rmb_loans_yoy', 'yoy'),
        ('gov_bonds_yoy_pct', row['gov_bonds_yoy_at_release_pct'], db_macro.get('afre_government_bonds_yoy', {}).get(p), 'PBoC 报告首段（首次发布）', 'macro_raw.afre_government_bonds_yoy', 'yoy'),
    ]
    for metric, sv, dv, src, tbl, kind in items:
        if sv is None or dv is None:
            status = 'missing_in_staging' if sv is None else 'missing_in_db'
            diff = None
        else:
            diff = round(sv - dv, 4)
            ad = abs(diff)
            if kind == 'level':
                status = 'equal' if ad <= 0.0051 else ('rounding' if ad <= 0.011 else 'differs')
            elif kind == 'yoy':
                status = 'equal' if ad <= 0.051 else ('rounding' if ad <= 0.51 else 'differs')
            elif kind == 'flow_tushare':
                status = 'equal' if ad <= 0.51 else ('rounding' if ad <= 1.01 else 'differs')
            else:   # first-release figure is rounded to 100 亿元 and may have been revised afterwards
                status = 'equal_rounded_100yi' if ad <= 60.5 else ('small_revision' if ad <= 300 else 'large_revision')
        verify.append(collections.OrderedDict(month=p, metric=metric, staging_value=sv, db_value=dv, diff=diff, status=status,
                                              staging_source=src, db_table=tbl))

# ---------------------------------------------------------------- write
os.makedirs(OUT, exist_ok=True)
n1 = common.write_csv(os.path.join(OUT, 'afre_sf_month_raw.csv'), ['month', 'inc_month', 'inc_cumval', 'stk_endval'], sf_rows)
rc = ['period', 'report_kind', 'scope', 'report_title', 'publish_date', 'publish_time', 'list_date', 'url', 'list_page',
      'stock_wanyi', 'stock_yoy_pct', 'rmb_loans_stock_wanyi', 'rmb_loans_yoy_pct', 'gov_bonds_stock_wanyi', 'gov_bonds_yoy_pct',
      'flow_month_yi', 'flow_month_yoy_change_yi', 'flow_cum_yi', 'flow_cum_yoy_change_yi', 'm2_wanyi', 'm2_yoy_pct', 'm1_wanyi', 'm1_yoy_pct',
      'parse_status', 'notes', 'first_para', 'fetched_at']
n2 = common.write_csv(os.path.join(OUT, 'afre_pbc_reports.csv'), rc, [x for x in reports if x['report_kind'] != 'money'])
mc = ['period', 'scope', 'report_title', 'publish_date', 'publish_time', 'url', 'm2_wanyi', 'm2_yoy_pct', 'm1_wanyi', 'm1_yoy_pct', 'parse_status', 'notes', 'fetched_at']
n3 = common.write_csv(os.path.join(OUT, 'pbc_money_reports.csv'), mc, [x for x in reports if x['report_kind'] in ('money', 'money_merged')])
n4 = common.write_csv(os.path.join(OUT, 'afre_history.csv'), HC, hist)
pc = ['month', 'inc_month_yi', 'flow12m_yi', 'gdp_asof_quarter', 'gdp_ttm_asof_yi', 'gdp_annual_asof_yi', 'flow12m_to_gdp_ttm_pct', 'flow12m_to_gdp_annual_pct',
      'proxy_impulse_ttm_pp', 'proxy_impulse_annual_pp', 'proxy_caliber_valid', 'flow_caliber',
      'flow_publish_date', 'flow_publish_date_source', 'flow_publish_date_is_actual']
n5 = common.write_csv(os.path.join(OUT, 'afre_flow_gdp_proxy.csv'), pc, [r for r in hist if '2010-01' <= r['month'] <= '2014-12'])
n6 = common.write_csv(os.path.join(OUT, 'verify_afre_vs_db.csv'), list(verify[0].keys()), verify)
gq = []
for r in sorted(gdp_rows, key=lambda r: r['quarter']):
    gq.append(collections.OrderedDict(quarter=r['quarter'], gdp_cum_yi=r['gdp'], gdp_single_yi=round(gdp_single(r['quarter']), 1),
                                      pi_cum_yi=r['pi'], si_cum_yi=r['si'], ti_cum_yi=r['ti'], gdp_yoy_pct=r['gdp_yoy'], nominal_publish_date=gdp_pub(r['quarter'])))
n7 = common.write_csv(os.path.join(OUT, 'gdp_nominal_quarterly_tushare.csv'), list(gq[0].keys()), gq)
meta = dict(generated_at=GENERATED, tushare_fetched_at=TUSHARE_AT, pbc_fetched_at=PBC_AT, gdp_fetched_at=GDP_AT,
            counts=dict(sf_month_raw=n1, pbc_reports=n2, money_reports=n3, history=n4, proxy=n5, verify=n6, gdp=n7),
            stock_release_switch=STOCK_SWITCH, flow_release_switch=FLOW_SWITCH)
json.dump(meta, open(os.path.join(WORK, 'afre_meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(json.dumps(meta, ensure_ascii=False))
