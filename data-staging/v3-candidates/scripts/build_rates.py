# -*- coding: utf-8 -*-
"""Build repo-rate / Shibor / OMO files for data-staging/v3-candidates.
Usage: python build_rates.py <work_dir> <out_dir>
"""
import os, sys, json, csv, sqlite3, collections

WORK, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
DB_URI = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'


def iso(d):
    if '-' in d:
        return d
    return f'{d[:4]}-{d[4:6]}-{d[6:8]}'


def d8(d):
    return d.replace('-', '')


def num(v):
    if v is None:
        return None
    s = str(v).strip()
    if s in ('', '---', '--', '-'):
        return None
    try:
        return float(s)
    except Exception:
        return None


def write_csv(path, cols, rows):
    with open(path, 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n'); w.writerow(cols)
        for r in rows: w.writerow(['' if r.get(c) is None else r.get(c) for c in cols])
    return len(rows)


# ---------------- 1. CFETS repo fixings (FR001/7/14, FDR001/7/14 = DR fixing) 2000-01-04..2026-12-22
frr = json.load(open(os.path.join(WORK, 'cm_frrhist.json'), encoding='utf-8'))
recs = {}
for c in frr['chunks']:
    for r in c['records']:
        recs[r['date']] = r
fix_rows = []
for d in sorted(recs):
    r = recs[d]
    fix_rows.append(dict(date=d, fr001=num(r.get('FR001')), fr007=num(r.get('FR007')), fr014=num(r.get('FR014')),
                         dr_fix001=num(r.get('FDR001')), dr_fix007=num(r.get('FDR007')), dr_fix014=num(r.get('FDR014')),
                         fr007_missing=1 if num(r.get('FR007')) is None else 0))
n1 = write_csv(os.path.join(OUT, 'repo_fixing_long_history.csv'), ['date', 'fr001', 'fr007', 'fr014', 'dr_fix001', 'dr_fix007', 'dr_fix014', 'fr007_missing'], fix_rows)
print('repo_fixing_long', n1, fix_rows[0]['date'], fix_rows[-1]['date'])

# ---------------- 2. Shibor (Tushare shibor)
sh = json.load(open(os.path.join(WORK, 'ts_shibor.json'), encoding='utf-8'))['rows']
sh_rows = []
for r in sorted(sh, key=lambda r: r['date']):
    sh_rows.append(dict(date=iso(r['date']), shibor_on=r.get('on'), shibor_1w=r.get('1w'), shibor_2w=r.get('2w'), shibor_1m=r.get('1m'),
                         shibor_3m=r.get('3m'), shibor_6m=r.get('6m'), shibor_9m=r.get('9m'), shibor_1y=r.get('1y')))
n2 = write_csv(os.path.join(OUT, 'shibor_long_history.csv'), ['date', 'shibor_on', 'shibor_1w', 'shibor_2w', 'shibor_1m', 'shibor_3m', 'shibor_6m', 'shibor_9m', 'shibor_1y'], sh_rows)
print('shibor_long', n2, sh_rows[0]['date'], sh_rows[-1]['date'])

# ---------------- 3. OMO announcements parsed (2012-11 .. 2026-12)
oa = json.load(open(os.path.join(WORK, 'omo_articles.json'), encoding='utf-8'))
arts = oa['articles']
print('omo articles', len(arts), 'failed', sum(1 for a in arts if not a['ok']), 'with rows', sum(1 for a in arts if a.get('rows')))
ops = []
by_date = collections.defaultdict(list)
for a in arts:
    d = a.get('pubdate_meta') or a['list_date']
    if a.get('pubdate_meta') and a['pubdate_meta'] != a['list_date']:
        print('  date mismatch', a['id'], a['list_date'], a.get('pubdate_meta'))
    for row in a.get('rows') or []:
        term = row['term']
        ops.append(dict(date=d, doc_no=a.get('title_meta') or a['title'], term=term, term_days=None if term == '隔夜' else int(term.replace('天', '').replace('个月', '')) * (30 if '个月' in term else 1),
                        rate_pct=row.get('rate_pct'), amount_yi=row.get('amount_yi'), bid_yi=row.get('bid_yi'), url='https://www.pbc.gov.cn' + a['href']))
        by_date[d].append(row)
ops.sort(key=lambda r: (r['date'], str(r['term'])))
n3 = write_csv(os.path.join(OUT, 'omo_operations_parsed_2012_2026.csv'), ['date', 'doc_no', 'term', 'term_days', 'rate_pct', 'amount_yi', 'bid_yi', 'url'], ops)
print('omo operations rows', n3)

# ---------------- 4. daily policy-rate series (forward-filled from announcements)
con = sqlite3.connect(DB_URI, uri=True)
sse = [str(r[0]) for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 order by cal_date").fetchall()]
fix_dates = set(recs)                                   # interbank (CFETS) trading dates
all_dates = sorted(set(fix_dates) | {d8(a.get('pubdate_meta') or a['list_date']) for a in arts if a['ok']})
start_d = '20121101'
dates = [d for d in all_dates if start_d <= d <= '20261222']
# observations by date
obs7, obson = {}, {}
for op in ops:
    d = d8(op['date'])
    if op['term'] == '7天' and op['rate_pct'] is not None:
        obs7.setdefault(d, []).append(op)
    if op['term'] == '隔夜':
        obson.setdefault(d, []).append(op)
# rate change events
changes = []
last7 = None; laston = None
for d in sorted(set(list(obs7) + list(obson))):
    for op in obs7.get(d, []):
        if last7 is None or abs(op['rate_pct'] - last7) > 1e-9:
            changes.append(dict(date=op['date'], term=op['term'], rate_pct=op['rate_pct'], prev_rate_pct=last7, doc_no=op['doc_no'], url=op['url']))
            last7 = op['rate_pct']
    for op in obson.get(d, []):
        if op['rate_pct'] is not None and (laston is None or abs(op['rate_pct'] - laston) > 1e-9):
            changes.append(dict(date=op['date'], term=op['term'], rate_pct=op['rate_pct'], prev_rate_pct=laston, doc_no=op['doc_no'], url=op['url']))
            laston = op['rate_pct']
changes.sort(key=lambda r: (r['date'], r['term']))
n4 = write_csv(os.path.join(OUT, 'omo_policy_rate_changes_2012_2026.csv'), ['date', 'term', 'rate_pct', 'prev_rate_pct', 'doc_no', 'url'], changes)
print('omo rate changes', n4)
for c in changes:
    if c['term'] == '7天':
        print('  ', c['date'], c['term'], c['prev_rate_pct'], '->', c['rate_pct'])
print('   overnight events:', [(c['date'], c['rate_pct'], c['prev_rate_pct']) for c in changes if c['term'] == '隔夜'])

# QA: announcements whose text mentions 逆回购 but produced no parsed row and aren't "no operation" statements
susp = []
for a in arts:
    if not a['ok']:
        continue
    t = a.get('text', '')
    if '逆回购' in t and not a.get('rows'):
        if not any(k in t for k in ('不开展', '未开展', '暂停', '操作量为零')):
            susp.append((a['list_date'], a['title'], t[:160]))
print('QA suspicious announcements (逆回购 text, no rows):', len(susp))
for s in susp[:20]:
    print('  SUSP', s)

# daily forward-filled series on interbank dates (plus any OMO dates)
rows = []; cur7 = None; curon = None
# seed current rates from before start_d (latest obs before)
for d in sorted(set(list(obs7))):
    if d < start_d:
        for op in obs7[d]: cur7 = op['rate_pct']
start7 = cur7
for d in dates:
    chg = 0
    if d in obs7:
        r = obs7[d][0]['rate_pct']
        if cur7 is not None and abs(r - cur7) > 1e-9:
            chg = 1
        cur7 = r
    if d in obson:
        r = obson[d][0]['rate_pct']
        if r is not None: curon = r
    amt7 = round(sum(o['amount_yi'] or 0 for o in obs7.get(d, [])), 2) if d in obs7 else None
    amton = round(sum(o['amount_yi'] or 0 for o in obson.get(d, [])), 2) if d in obson else None
    rows.append(dict(date=iso(d), omo_7d_rate_pct=cur7, omo_7d_rate_changed=chg if d in obs7 else 0,
                     omo_7d_ops_amount_yi=amt7, omo_7d_zero_op=1 if (d in obs7 and amt7 == 0) else 0,
                     omo_overnight_rate_pct=curon, omo_overnight_ops_amount_yi=amton))
n5 = write_csv(os.path.join(OUT, 'omo_7d_policy_rate_long.csv'), ['date', 'omo_7d_rate_pct', 'omo_7d_rate_changed', 'omo_7d_ops_amount_yi', 'omo_7d_zero_op', 'omo_overnight_rate_pct', 'omo_overnight_ops_amount_yi'], rows)
print('omo daily long', n5, rows[0]['date'], rows[-1]['date'], 'first 7d rate', rows[0]['omo_7d_rate_pct'])

# ---------------- 5. sample 2024-01-01 .. 2026-12-22 (interbank dates from FR007 fixing calendar)
sdates = [d for d in sorted(recs) if '2024-01-01' <= d <= '2026-12-22']
prr = {}
for r in csv.reader(open(os.path.join(WORK, 'cm_static', 'prr-chrt.csv'), encoding='utf-8')):
    if r and r[0]:
        prr[r[0]] = (num(r[6]), num(r[7]), num(r[8]))
sh_by = {r['date']: r for r in sh_rows}
omo_by = {r['date']: r for r in rows}
samp = []
for d in sdates:
    f = recs[d]; s = sh_by.get(d, {}); o = omo_by.get(d, {})
    w = prr.get(d, (None, None, None))
    samp.append(dict(date=d, fr001=num(f.get('FR001')), fr007=num(f.get('FR007')), fr014=num(f.get('FR014')),
                     dr_fix001=num(f.get('FDR001')), dr_fix007=num(f.get('FDR007')), dr_fix014=num(f.get('FDR014')),
                     dr_wavg001=w[0], dr_wavg007=w[1], dr_wavg014=w[2],
                     shibor_on=s.get('shibor_on'), shibor_1w=s.get('shibor_1w'),
                     omo_7d_rate_pct=o.get('omo_7d_rate_pct'), omo_7d_rate_changed=o.get('omo_7d_rate_changed'),
                     omo_7d_ops_amount_yi=o.get('omo_7d_ops_amount_yi'), omo_overnight_ops_amount_yi=o.get('omo_overnight_ops_amount_yi'),
                     omo_overnight_rate_pct=o.get('omo_overnight_rate_pct')))
cols_s = ['date', 'fr001', 'fr007', 'fr014', 'dr_fix001', 'dr_fix007', 'dr_fix014', 'dr_wavg001', 'dr_wavg007', 'dr_wavg014',
          'shibor_on', 'shibor_1w', 'omo_7d_rate_pct', 'omo_7d_rate_changed', 'omo_7d_ops_amount_yi', 'omo_overnight_ops_amount_yi', 'omo_overnight_rate_pct']
n6 = write_csv(os.path.join(OUT, 'dr007_r007_sample.csv'), cols_s, samp)
print('sample rows', n6, samp[0]['date'], samp[-1]['date'])
# coverage stats for sample
for c in cols_s[1:]:
    vals = [r[c] for r in samp if r[c] is not None]
    print('  sample col %-28s nonnull %4d %s' % (c, len(vals), (vals[0], vals[-1]) if vals else ''))
print('dr_wavg dates', (min(prr) if prr else None), (max(prr) if prr else None), len(prr))

# ---------------- 6. exchange repo (context only, NOT interbank) 2024-2026
ex = json.load(open(os.path.join(WORK, 'ts_repo_daily.json'), encoding='utf-8'))['codes']
def series(code):
    return {iso(r['trade_date']): (r.get('weight'), r.get('close'), r.get('amount')) for r in ex[code]['rows'] if '20240101' <= r['trade_date'] <= '20261222'}
g1, g7, s1, s7 = series('204001.SH'), series('204007.SH'), series('131810.SZ'), series('131801.SZ')
exdates = sorted(set(g1) | set(g7) | set(s1) | set(s7))
ex_rows = [dict(date=d, gc001_weight=g1.get(d, (None,))[0], gc001_close=g1.get(d, (None, None))[1], gc007_weight=g7.get(d, (None,))[0], gc007_close=g7.get(d, (None, None))[1],
                r001_sz_weight=s1.get(d, (None,))[0], r001_sz_close=s1.get(d, (None, None))[1], r007_sz_weight=s7.get(d, (None,))[0], r007_sz_close=s7.get(d, (None, None))[1]) for d in exdates]
n7 = write_csv(os.path.join(OUT, 'exchange_repo_sample.csv'), ['date', 'gc001_weight', 'gc001_close', 'gc007_weight', 'gc007_close', 'r001_sz_weight', 'r001_sz_close', 'r007_sz_weight', 'r007_sz_close'], ex_rows)
print('exchange repo sample', n7)

json.dump(dict(files=dict(repo_fixing_long_history=n1, shibor_long_history=n2, omo_operations_parsed=n3, omo_policy_rate_changes=n4, omo_7d_policy_rate_long=n5, dr007_r007_sample=n6, exchange_repo_sample=n7),
               n_articles=len(arts), n_changes=len(changes), start7_nov2012=start7), open(os.path.join(WORK, 'rates_summary.json'), 'w', encoding='utf-8'))
