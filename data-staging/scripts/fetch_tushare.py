# -*- coding: utf-8 -*-
"""Read-only Tushare pulls for the MacroFactors data-staging deliverable.
Saves raw API responses (fields + items) as JSON under <work>/; never touches the project.
Usage: python fetch_tushare.py <work_dir>
"""
import sys, os, json, time, datetime as dt
import requests

WORK = sys.argv[1]
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
if not TOKEN:
    print('TUSHARE_TOKEN missing'); sys.exit(2)

URL = 'https://api.tushare.pro'   # A5 says: use HTTPS
CALLS = [
    ('sf_month', dict(start_m='200001', end_m='202612')),
    ('cn_gdp', dict(start_q='1990Q1', end_q='2026Q4')),
    ('cn_schedule', {}),
]


def call(api, params):
    delay = 2
    for attempt in range(1, 6):
        try:
            r = requests.post(URL, json={'api_name': api, 'token': TOKEN, 'params': params, 'fields': ''}, timeout=60)
            j = r.json()
        except Exception as e:  # network error
            print(f'{api}: network error {repr(e)[:120]}; retry in {delay}s'); j = None
        if j is not None:
            if j.get('code') == 0:
                return j
            msg = str(j.get('msg'))
            print(f'{api}: code {j.get("code")} msg {msg!r}; retry in {delay}s (attempt {attempt})')
            if '积分' in msg or '权限' in msg or '接口' in msg and '不存在' in msg:
                return j  # not recoverable
        time.sleep(delay); delay = min(delay * 2, 60)
    return j


for api, params in CALLS:
    t0 = dt.datetime.now().isoformat(timespec='seconds')
    j = call(api, params)
    n = len(j['data']['items']) if j and j.get('code') == 0 else None
    out = dict(api=api, params=params, fetched_at=t0, endpoint=URL, code=(j or {}).get('code'), msg=(j or {}).get('msg'), data=(j or {}).get('data'))
    with open(os.path.join(WORK, f'tushare_{api}.json'), 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False)
    print(f'{api}: code={out["code"]} msg={out["msg"]} rows={n}')
    time.sleep(1.5)
