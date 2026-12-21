# -*- coding: utf-8 -*-
"""Build the release-calendar files.
Usage: python build_calendar.py <work_dir> <out_dir>
Sources: PBoC news-list article extracts (work/pbc_articles.json), Tushare cn_schedule (work/tushare_cn_schedule.json),
macro.db (read-only + immutable: SSE trade calendar, industrial-profit publish dates already stored).
"""
import sys, os, json, collections, datetime as dt
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common, pbc_parse, rules

WORK, OUT = sys.argv[1], sys.argv[2]
TODAY = dt.date.today().isoformat()
GENERATED = dt.datetime.now().isoformat(timespec='seconds')


def iso(d8):
    d8 = str(d8)
    return f'{d8[:4]}-{d8[4:6]}-{d8[6:8]}'


def month_list(p0, p1):
    out, p = [], p0
    while p <= p1:
        out.append(p); p = rules.add_months(p, 1)
    return out


def quarter_list(q0, q1):
    out, q = [], q0
    while q <= q1:
        out.append(q); q = rules.add_quarters(q, 1)
    return out


# ---------------------------------------------------------------- 1. PBoC reports (one row per report)
arts = json.load(open(os.path.join(WORK, 'pbc_articles.json'), encoding='utf-8'))['articles']
sched = common.load_tushare(WORK, 'cn_schedule')
con = common.open_db()
open_days = common.trade_calendar(con)


def nth_trading_day_after(iso_date, n):
    d8 = iso_date.replace('-', '')
    if d8 < open_days[0] or not d8:
        return ''                                      # before the SSE calendar in the database: unknown, leave blank
    i = open_days.index(d8) if d8 in open_days else None
    if i is None:                                   # not a trading day: first trading day after it
        i = next((k for k, d in enumerate(open_days) if d > d8), len(open_days))
        n -= 1
    j = i + n
    return f'{open_days[j][:4]}-{open_days[j][4:6]}-{open_days[j][6:]}' if j < len(open_days) else ''


pbc_rows = []
for r in sorted(arts, key=lambda r: (r['list_date'], r['title'])):
    info = pbc_parse.period_of(r['title'])
    if info is None:
        continue
    group, kind, period, scope = info
    p = pbc_parse.parse_report(r)
    pub = r.get('pubdate_meta') or r['list_date']
    ts = r.get('url_timestamp')
    pbc_rows.append(collections.OrderedDict(
        period=period, report_group=group, report_kind=kind, report_scope=scope, report_title=r['title'],
        publish_date=pub, publish_time=ts[11:] if (ts and ts[:10] == pub) else '', list_date=r['list_date'],
        list_date_equals_article_date=1 if r.get('pubdate_meta') == r['list_date'] else 0,
        contains_afre_sections=1 if (kind == 'money' and p.get('stock_wanyi') is not None) else 0,
        url=r['url'], list_page=r['list_page'], fetched_at=r['fetched_at']))
cols_pbc = list(pbc_rows[0].keys())
n1 = common.write_csv(os.path.join(OUT, 'release_calendar_pbc.csv'), cols_pbc, pbc_rows)

money_rep, stock_rep, flow_rep = {}, {}, {}
for x in pbc_rows:
    if x['report_kind'] == 'money':
        money_rep[x['period']] = x
        if x['contains_afre_sections']:
            stock_rep.setdefault(x['period'], x); flow_rep.setdefault(x['period'], x)
    elif x['report_kind'] == 'stock':
        stock_rep.setdefault(x['period'], x)
    else:
        flow_rep.setdefault(x['period'], x)

# ---------------------------------------------------------------- 2. NBS schedule for the current year (Tushare cn_schedule, raw + mapping)
def nbs_map(month, publish_date, title):
    """-> list of (series, data_period, note); data_period uses the labels macro_raw.period uses."""
    y, m = int(month[:4]), int(month[4:])
    py, pm = (y, m - 1) if m > 1 else (y - 1, 12)
    prev = f'{py:04d}-{pm:02d}'
    day = int(publish_date[6:8])
    if title == '居民消费价格指数月度报告':
        return [('cpi', prev, '')]
    if title.startswith('工业生产者') and '价格指数' in title:          # Tushare writes 工业生产者价格指数月度报告
        return [('ppi', prev, '')]
    if title == '采购经理指数月度报告':
        if day >= 25:
            return [('pmi', f'{y:04d}-{m:02d}', '月末发布：当月数据')]
        return [('pmi', prev, '月初发布：上月数据（2 月数据在 3 月初发布）')]
    if title in ('规模以上工业生产月度报告', '工业经济效益月度报告'):
        s = 'industrial_va' if title.startswith('规模') else 'industrial_profit'
        if m == 3:
            return [(s, f'{y:04d}-02', '1—2 月合并发布，库内 period 标签为 YYYY-02')]
        return [(s, prev, '')]
    if title == '国民经济运行情况':
        q = {1: (y - 1, 4), 4: (y, 1), 7: (y, 2), 10: (y, 3)}.get(m)
        if q:
            return [('gdp', f'{q[0]:04d}Q{q[1]}', '季度 GDP（同时发布当月工业增加值等）')]
        return [('other', '', '月度数据（无 GDP）')]
    return [('other', '', '')]


srows = [dict(zip(sched['data']['fields'], it)) for it in sched['data']['items']]
nbs_rows = []
for r in sorted(srows, key=lambda r: (r['publish_date'], r['title'])):
    maps = nbs_map(r['month'], r['publish_date'], r['title'])
    for series, period, note in maps:
        nbs_rows.append(collections.OrderedDict(
            schedule_month=r['month'], publish_date=iso(r['publish_date']), title=r['title'], issuing_org=r['issuing_org'],
            data_api=(r['data_api'] or ''), series=series, data_period=period, period_note=note,
            date_type=('official_schedule_future' if iso(r['publish_date']) > TODAY else 'official_schedule_past'),
            fetched_at=sched['fetched_at']))
n2 = common.write_csv(os.path.join(OUT, 'release_calendar_nbs_2026.csv'), list(nbs_rows[0].keys()), nbs_rows)

# ---------------------------------------------------------------- 3. unified calendar: one row per series x period
profit_db = {r[0]: r[1] for r in con.execute("select period, publish_date from raw_nbs_industrial_profit").fetchall()}
actual_2026 = collections.defaultdict(dict)           # series -> period -> nbs row
for r in nbs_rows:
    if r['series'] != 'other' and r['data_period']:
        actual_2026[r['series']][r['data_period']] = r


def va_periods():
    out = []
    for y in range(2008, 2027):
        for m in range(2, 13):
            p = f'{y}-{m:02d}'
            if p <= '2026-11':
                out.append(p)
    return out


def profit_periods():
    out = ['2021-12']
    for y in range(2022, 2027):
        for m in range(2, 13):
            p = f'{y}-{m:02d}'
            if p <= '2026-11':
                out.append(p)
    return out


def pbc_row(series, p):
    rep = {'pbc_money': money_rep, 'pbc_afre_flow': flow_rep, 'pbc_afre_stock': stock_rep}[series].get(p)
    nom, code = rules.nominal_publish(series, p)
    row = collections.OrderedDict(series=series, period=p, publish_date=nom, nominal_publish_date=nom, rule_code=code,
                                  date_source='nominal_rule', date_type='nominal_rule', is_actual=0, source_title='', source_url='', note='')
    if rep:
        merged = rep['report_kind'] == 'money' and rep['contains_afre_sections'] and series != 'pbc_money'
        row['publish_date'] = rep['publish_date']
        row['date_source'] = 'pbc_money_report_merged' if merged else f"pbc_{rep['report_kind']}_report"
        row['date_type'] = 'observed_article_date'
        row['is_actual'] = 1
        row['source_title'] = rep['report_title']; row['source_url'] = rep['url']
        if merged:
            row['note'] = '社融并入金融统计数据报告（2025 年三季度报告起），同日发布'
        elif series == 'pbc_money' and rep['report_scope'] != 'month':
            row['note'] = {'q1': '一季度报告（3 月数据）', 'h1': '上半年报告（6 月数据）', '9m': '前三季度报告（9 月数据）', 'year': '年度报告（12 月数据）'}[rep['report_scope']]
        elif series.startswith('pbc_afre') and rep['report_scope'] != 'month':
            row['note'] = '季度/年度口径报告'
    else:
        if series == 'pbc_money':
            row['note'] = '2009-11 之前的报告不在央行新闻栏目内；按保守规则取名义日'
        elif series == 'pbc_afre_stock':
            row['note'] = '2014-12 之前央行未发布社融存量；名义日仅作占位'
        else:
            row['note'] = '2011-12 之前社融月度数据为事后回溯公布，当时没有月度发布；名义日仅作占位' if p < '2011-12' else '新闻栏目内缺该期报告；按保守规则取名义日'
    return row


def nbs_row(series, p):
    nom, code = rules.nominal_publish(series, p)
    row = collections.OrderedDict(series=series, period=p, publish_date=nom, nominal_publish_date=nom, rule_code=code,
                                  date_source='nominal_rule', date_type='nominal_rule', is_actual=0, source_title='', source_url='', note='')
    a = actual_2026.get(series, {}).get(p)
    if a:
        row.update(publish_date=a['publish_date'], date_source='tushare_cn_schedule', date_type=a['date_type'], is_actual=1,
                   source_title=a['title'], note=a['period_note'] or '统计局当年日程（Tushare cn_schedule）')
    elif series == 'industrial_profit' and p in profit_db and p >= '2023-02':
        row.update(publish_date=profit_db[p], date_source='macro.db_raw_nbs_industrial_profit.publish_date', date_type='db_url_date', is_actual=1,
                   note='库内 URL 日期；2026 年 10 期与官方日程核对一致，其余建议抽样核对')
    elif series == 'industrial_profit' and p < '2023-02':
        # the twelve periods 2021-12 .. 2022-12 carry the site-migration date 2023-02-03 in the database: keep the
        # conservative placeholder as the date and mark it as not actual
        row.update(date_source='placeholder_rule', date_type='placeholder', is_actual=0)
        row['note'] = '占位：库内该期日期是迁移日 2023-02-03，不可用；真实发布在每月 27 日前后（策略师核实 2022-12 期为 2023-01-31），待解析文章页发布时间后替换'
    return row


uni = []
for p in month_list('2000-01', '2026-11'):
    uni.append(pbc_row('pbc_money', p))
for p in month_list('2002-01', '2026-11'):
    uni.append(pbc_row('pbc_afre_flow', p))
for p in month_list('2014-12', '2026-11'):
    uni.append(pbc_row('pbc_afre_stock', p))
for series in ('cpi', 'ppi'):
    for p in month_list('2000-01', '2026-11'):
        uni.append(nbs_row(series, p))
for p in month_list('2005-01', '2026-11'):
    uni.append(nbs_row('pmi', p))
for p in va_periods():
    uni.append(nbs_row('industrial_va', p))
for p in profit_periods():
    uni.append(nbs_row('industrial_profit', p))
for q in quarter_list('2000Q1', '2026Q3'):
    uni.append(nbs_row('gdp', q))

# scheduled-but-not-yet-released periods that the current-year schedule already dates (e.g. PMI of the current month)
have = {(r['series'], r['period']) for r in uni}
for series, per_row in actual_2026.items():
    for p, a in per_row.items():
        if series != 'other' and (series, p) not in have:
            uni.append(nbs_row(series, p)); have.add((series, p))

for row in uni:
    # PIT availability (A1): the first trading day strictly after the publish date; +3 / +5 for the buffer sensitivity
    row['pit_t1'] = nth_trading_day_after(row['publish_date'], 1)
    row['pit_t3'] = nth_trading_day_after(row['publish_date'], 3)
    row['pit_t5'] = nth_trading_day_after(row['publish_date'], 5)
    if row['period'][5:] == '12' and row['publish_date'][5:7] == '01' and row['series'] in ('pbc_afre_flow', 'pbc_afre_stock', 'pbc_money'):
        row['note'] = (row['note'] + '；' if row['note'] else '') + '12 月期：首次发布在次年 1 月（A1 特判），不要用年度表附件时间戳'
cols_u = ['series', 'period', 'publish_date', 'date_source', 'date_type', 'is_actual', 'nominal_publish_date', 'rule_code',
          'pit_t1', 'pit_t3', 'pit_t5', 'source_title', 'source_url', 'note']
uni = [collections.OrderedDict((c, r.get(c, '')) for c in cols_u) for r in uni]
n3 = common.write_csv(os.path.join(OUT, 'release_calendar_unified.csv'), cols_u, uni)

# historical months without an observed date: the A1 conservative nominal dates (what to use until a real date exists)
nom = [collections.OrderedDict(series=r['series'], period=r['period'], nominal_publish_date=r['nominal_publish_date'], rule_code=r['rule_code'],
                               rule_description=rules.RULES.get(r['rule_code'], ''), actual_publish_date='', date_source=r['date_source'],
                               date_type=r['date_type'], pit_t1=r['pit_t1'], note=r['note'])
       for r in uni if r['is_actual'] == 0]
n4 = common.write_csv(os.path.join(OUT, 'release_calendar_nominal.csv'), list(nom[0].keys()), nom)

meta = dict(generated_at=GENERATED, today=TODAY, nbs_fetched_at=sched['fetched_at'], pbc_fetched_at=arts[0]['fetched_at'] if arts else None,
            counts=dict(pbc_reports=n1, nbs_2026=n2, unified=n3, nominal=n4),
            by_source={f'{s}|{d}': n for (s, d), n in sorted(collections.Counter((r['series'], r['date_source']) for r in uni).items())},
            trade_cal_range=(open_days[0], open_days[-1]))
json.dump(meta, open(os.path.join(WORK, 'cal_meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(json.dumps(meta['counts']), 'trade_cal', meta['trade_cal_range'])
for k, n in meta['by_source'].items():
    s, d = k.split('|')
    print(f'  {s:18s} {d:52s} {n}')
