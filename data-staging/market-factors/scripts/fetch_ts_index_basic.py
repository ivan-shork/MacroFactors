# -*- coding: utf-8 -*-
"""Fetch Tushare index_basic metadata (name, base_date, base_point, list_date, publisher) for the codes used.
Usage: python fetch_ts_index_basic.py <work_dir>
"""
import os, sys, json, time, datetime as dt, requests
WORK = sys.argv[1]
TOKEN = os.environ.get('TUSHARE_TOKEN') or ''
CODES = ['000001.SH', '000300.SH', '000905.SH', '000906.SH', '000985.CSI', '399006.SZ', '000016.SH', '000852.SH', '399001.SZ', '399300.SZ', '000688.SH', '399673.SZ']
out = {}
for c in CODES:
    r = requests.post('https://api.tushare.pro', json={'api_name': 'index_basic', 'token': TOKEN, 'params': {'ts_code': c}, 'fields': ''}, timeout=60)
    j = r.json()
    if j.get('code') != 0:
        print('FAIL', c, j.get('code'), str(j.get('msg'))[:80]); continue
    d = j['data']; items = d['items']
    if items:
        out[c] = dict(zip(d['fields'], items[0]))
    time.sleep(0.35)
json.dump(out, open(os.path.join(WORK, 'ts_index_basic.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('saved', len(out), 'index_basic rows')
