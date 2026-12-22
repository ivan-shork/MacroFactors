# -*- coding: utf-8 -*-
"""Write manifest.json for data-staging/v3-candidates: every file with rows, bytes, sha256; plus source pull metadata.
Usage: python build_manifest.py <work_dir> <out_dir>
"""
import os, sys, json, hashlib, datetime as dt

WORK, OUT = sys.argv[1], sys.argv[2]
SKIP = {'manifest.json'}


def jload(name):
    p = os.path.join(WORK, name)
    return json.load(open(p, encoding='utf-8')) if os.path.exists(p) else None


files = []
for root, dirs, names in os.walk(OUT):
    dirs[:] = [d for d in sorted(dirs) if d != '__pycache__']
    for name in sorted(names):
        p = os.path.join(root, name)
        rel = os.path.relpath(p, OUT).replace(os.sep, '/')
        if rel in SKIP or name.endswith('.pyc'):
            continue
        raw = open(p, 'rb').read()
        rows = ''
        if name.endswith('.csv'):
            rows = max(0, len([l for l in raw.decode('utf-8').split('\n') if l != '']) - 1)
        files.append(dict(file=rel, rows=rows, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest()))

t = {k: jload(f'ts_{k}.json') for k in ('shibor', 'fx_midrate', 'fx_daily_usdcnh', 'index_weight', 'index_weight_early')}
ts_meta = jload('ts_meta.json'); ts_daily = jload('ts_daily_meta.json'); ts_early = jload('ts_early_meta.json')
ak = jload('ak_fetch_notes.json'); omo_list = jload('omo_list.json'); omo_art = jload('omo_articles.json')
cm_frr = jload('cm_frrhist.json'); cm_rmb = jload('cm_rmbidx.json')

sources = dict(
    tushare=dict(
        endpoint='https://api.tushare.pro', token='env TUSHARE_TOKEN (not stored)',
        calls=dict(
            shibor=dict(period='2006-10-08..2026-12-22', rows=len(t['shibor']['rows']) if t['shibor'] else 0, fetched_at=(t['shibor'] or {}).get('fetched_at'), pagination='single call caps at 2000 rows -> fetched in 4-year chunks'),
            fx_midrate=dict(ts_code='CNYUSD', rows=len(t['fx_midrate']['rows']) if t['fx_midrate'] else 0, fetched_at=(t['fx_midrate'] or {}).get('fetched_at'), pagination='3000 rows per call -> 3 windows'),
            fx_daily=dict(ts_code='USDCNH.FXCM', rows=len(t['fx_daily_usdcnh']['rows']) if t['fx_daily_usdcnh'] else 0, fetched_at=(t['fx_daily_usdcnh'] or {}).get('fetched_at'), by_year=(t['fx_daily_usdcnh'] or {}).get('by_year')),
            index_weight=dict(index_code='000300.SH', rows=len(t['index_weight']['rows']) if t['index_weight'] else 0, fetched_at=(t['index_weight'] or {}).get('fetched_at')),
            index_weight_early=dict(index_code='000300.SH', years='2010..2023', rows=len(t['index_weight_early']['rows']) if t['index_weight_early'] else 0, fetched_at=(t['index_weight_early'] or {}).get('fetched_at')),
            daily_basic_2024_2026=ts_daily,
            daily_basic_month_ends_2010_2023=ts_early,
        ),
        meta_stats=ts_meta,
    ),
    chinamoney=dict(
        repo_fixing_url='https://www.chinamoney.com.cn/ags/ms/cm-u-bk-currency/FrrHis',
        repo_fixing=dict(dates=len(cm_frr['chunks'][0]['records']) if False else None, fetched_at=(cm_frr or {}).get('fetched_at'), years=[c['year'] for c in (cm_frr or {}).get('chunks', [])]),
        rmb_index_url='https://www.chinamoney.com.cn/ags/ms/cm-u-bk-fx/RmbIdxHis',
        rmb_index_fetched_at=(cm_rmb or {}).get('fetched_at'),
        static_csv=dict(files=['frr-chrt.csv', 'fdr-chrt.csv', 'prr-chrt.csv', 'orr-chrt.csv', 'iblr-chrt.csv'], url='https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/currency/<name>'),
    ),
    pbc_omo=dict(list_url=omo_list.get('column') if omo_list else None, list_pages=(omo_list or {}).get('pages'), list_items=len((omo_list or {}).get('items', [])),
                 list_fetched_at=(omo_list or {}).get('fetched_at'), list_stats=(omo_list or {}).get('stats'),
                 articles=len((omo_art or {}).get('articles', [])), articles_fetched_at=(omo_art or {}).get('fetched_at'),
                 articles_refetched_at=(omo_art or {}).get('refetched_at'), articles_stats=(omo_art or {}).get('stats'),
                 notes='articles for 2012-11-01..2026-12-22 parsed; 35 combined MLF+reverse-repo announcements re-fetched with balanced-div extraction (omo_refetch.py)'),
    akshare=(ak or {}).get('probes'),
    macro_db=dict(path='data/macro.db', mode='sqlite3 URI mode=ro&immutable=1 (no sidecar files created)', used_for='SSE trade calendar only'),
)
man = dict(
    title='MacroFactors data-staging/v3-candidates: feasibility samples for the candidate 7th factor (DR007/R007, RMB FX, CSI 300 dividend yield)',
    generated_at=dt.datetime.now().isoformat(timespec='seconds'),
    builder='数据分析师 (Orca bot); scripts in scripts/',
    conventions=dict(encoding='UTF-8 without BOM; LF line endings', date='YYYY-MM-DD', month='YYYY-MM', quarter='YYYYQn', percent='% (e.g. 1.75 means 1.75%)', units='见 README 每个文件的字段说明'),
    sources=sources,
    files=files,
)
json.dump(man, open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(json.dumps(dict(files=len(files), rows={f['file']: f['rows'] for f in files}), ensure_ascii=False))
