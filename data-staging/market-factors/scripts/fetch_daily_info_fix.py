# -*- coding: utf-8 -*-
"""Fetch the single Tushare daily_info row set for 2025-07-31 (the one DB day missing SH_A) and save raw JSON.
Usage: python fetch_daily_info_fix.py <work_dir>
"""
import os, sys, json, time, datetime as dt, requests
WORK = sys.argv[1]
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
r = requests.post('https://api.tushare.pro', json={'api_name': 'daily_info', 'token': TOKEN, 'params': {'trade_date': '20250731'}, 'fields': ''}, timeout=60)
j = r.json()
if j.get('code') != 0:
    raise SystemExit(f'daily_info failed: {j.get("code")} {j.get("msg")}')
d = j['data']
json.dump(dict(api='daily_info', params=dict(trade_date='20250731'), fetched_at=dt.datetime.now().isoformat(timespec='seconds'),
               fields=d['fields'], rows=[dict(zip(d['fields'], it)) for it in d['items']]),
          open(os.path.join(WORK, 'ts_daily_info_20250731.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('saved', len(d['items']), 'rows')
