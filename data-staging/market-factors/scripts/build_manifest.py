# -*- coding: utf-8 -*-
"""Write manifest.json for data-staging/market-factors (files rows/bytes/sha256 + sources & fetch metadata).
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

allj = jload('ts_index_all.json') or {}
basic_meta = jload('ak_csindex_meta.json') or {}
ts_basic = jload('ts_index_basic.json') or {}
daily_fix = jload('ts_daily_info_20250731.json') or {}
mf = jload('mf_summary.json') or {}
man = dict(
    title='MacroFactors data-staging/market-factors: market-factor data audit and supplements (all-A turnover, broad-index long history & valuation, moving-average feasibility)',
    generated_at=dt.datetime.now().isoformat(timespec='seconds'),
    builder='数据分析师 (Orca bot); scripts in scripts/',
    conventions=dict(encoding='UTF-8 without BOM; LF', date='YYYY-MM-DD', unit='see README: index_daily.amount in 千元; daily_info fields in 亿元; index_dailybasic total_mv/float_mv in 元; ratio/percent in %'),
    coverage_window=dict(db_last_date='2026-12-21', tushare_last_date='2026-12-25', readiness_date='2026-12-26'),
    sources=dict(
        tushare_index_daily=dict(api='index_daily', endpoint='https://api.tushare.pro', fetched_at=allj.get('fetched_at'),
                                 codes={c: dict(n=v.get('n'), first=v.get('first'), last=v.get('last')) for c, v in (allj.get('daily') or {}).items()},
                                 note='index_daily single call returned full history per code (up to 8793 rows for 000001.SH); no pagination needed in this run.'),
        tushare_index_dailybasic=dict(api='index_dailybasic', fetched_at=allj.get('fetched_at'),
                                      codes={c: dict(n=v.get('n'), first=v.get('first'), last=v.get('last')) for c, v in (allj.get('basic') or {}).items()},
                                      note='3000 rows per call -> fetched newest window then walked backwards by end_date; 000906.SH/000906.CSI returns 0 rows (unsupported).'),
        tushare_index_basic=dict(api='index_basic', n=len(ts_basic), note='name, base_date, base_point, list_date, publisher'),
        tushare_daily_info_20250731=dict(api='daily_info', params=daily_fix.get('params'), fetched_at=daily_fix.get('fetched_at'), rows=len(daily_fix.get('rows', [])),
                                         note='live backfill for the single SH_A row missing in data/macro.db on 2025-07-31'),
        akshare_csindex=basic_meta,
        macro_db=dict(path='data/macro.db', mode='sqlite3 URI mode=ro&immutable=1', used_for='raw_daily_info (constructed turnover), raw_index_daily / raw_index_dailybasic (coverage comparison), raw_daily (unit cross-check), raw_trade_cal (SSE calendar)'),
    ),
    summary=mf,
    notes=['全部产出在 data-staging/market-factors/；只读 DB (immutable=1)，未改项目代码库/docs/规格，未写 macro.db，未 commit。',
           'index_daily / index_dailybasic 的 Tushare 抓取为 2026-12-26 实测，最新到 2026-12-25；库内数据到 2026-12-21。',
           'Tushare index_dailybasic 数据来源为「Tushare 社区统计计算」；000906 中证800 估值为 000300+000905 推导值，非官方观测。'],
    files=files,
)
json.dump(man, open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(json.dumps(dict(files=len(files), rows={f['file']: f['rows'] for f in files}), ensure_ascii=False))
