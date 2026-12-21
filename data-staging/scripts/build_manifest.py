# -*- coding: utf-8 -*-
"""Write manifest.json next to the staged files: every file with its row count, size and SHA-256, plus the source pulls.
Usage: python build_manifest.py <work_dir> <out_dir>
"""
import sys, os, json, hashlib, datetime as dt

WORK, OUT = sys.argv[1], sys.argv[2]
SKIP = {'manifest.json'}
files = []
names = sorted(os.listdir(OUT))
if os.path.isdir(os.path.join(OUT, 'scripts')):
    names += [os.path.join('scripts', n) for n in sorted(os.listdir(os.path.join(OUT, 'scripts')))]
for name in names:
    path = os.path.join(OUT, name)
    base = os.path.basename(name)
    if base in SKIP or base.startswith('.') or not os.path.isfile(path):
        continue
    raw = open(path, 'rb').read()
    rows = ''
    if name.endswith('.csv'):
        rows = max(0, len([l for l in raw.decode('utf-8').split('\n') if l != '']) - 1)
    files.append(dict(file=name.replace(os.sep, '/'), rows=rows, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest()))


def pull(api):
    d = json.load(open(os.path.join(WORK, f'tushare_{api}.json'), encoding='utf-8'))
    return dict(api=api, endpoint=d['endpoint'], params=d['params'], fetched_at=d['fetched_at'], rows=len(d['data']['items']))


news = json.load(open(os.path.join(WORK, 'pbc_news.json'), encoding='utf-8'))
arts = json.load(open(os.path.join(WORK, 'pbc_articles.json'), encoding='utf-8'))
man = dict(
    title='MacroFactors data-staging: social-financing history and release calendar',
    generated_at=dt.datetime.now().isoformat(timespec='seconds'),
    builder='数据分析师 (Orca bot); collection scripts in scripts/',
    sources=dict(
        tushare=[pull('sf_month'), pull('cn_gdp'), pull('cn_schedule')],
        pbc_news_list=dict(url=news['column'], pages_crawled=news['pages_crawled'], items=len(news['items']),
                           fetched_at=news['fetched_at'], request_interval_seconds=0.35, stats=news['stats']),
        pbc_articles=dict(count=len(arts['articles']), fetched_at=arts['fetched_at'], stats=arts['stats']),
        macro_db=dict(path='data/macro.db', mode='read-only, immutable=1', used_for='与库内 2019 年后社融数据核对、交易所交易日历、工业企业利润发布日期'),
    ),
    conventions=dict(encoding='UTF-8 without BOM, LF', dates='YYYY-MM-DD', month_period='YYYY-MM', quarter_period='YYYYQn',
                     units=dict(inc_month_yi='亿元', stock_wanyi='万亿元', pct='%', pp='个百分点')),
    files=files,
)
with open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8') as f:
    json.dump(man, f, ensure_ascii=False, indent=1)
print(json.dumps(dict(files=len(files), rows={x['file']: x['rows'] for x in files}), ensure_ascii=False))
