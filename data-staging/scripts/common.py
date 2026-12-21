# -*- coding: utf-8 -*-
"""Shared helpers for the MacroFactors data-staging build (read-only on every source)."""
import csv, json, os, sqlite3

DB_URI = 'file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'


def load_tushare(work, api):
    d = json.load(open(os.path.join(work, f'tushare_{api}.json'), encoding='utf-8'))
    if d.get('code') != 0:
        raise RuntimeError(f'tushare {api} failed: {d.get("code")} {d.get("msg")}')
    return d


def tushare_rows(work, api):
    d = load_tushare(work, api)['data']
    return [dict(zip(d['fields'], row)) for row in d['items']]


def open_db():
    # immutable=1: never creates -shm/-wal sidecar files next to the database
    con = sqlite3.connect(DB_URI, uri=True)
    return con


def trade_calendar(con):
    rows = con.execute("select cal_date, is_open from raw_trade_cal where exchange='SSE' order by cal_date").fetchall()
    return [str(r[0]) for r in rows if r[1] == 1]


def fmt(v, nd=None):
    if v is None or v == '':
        return ''
    if isinstance(v, str):
        return v
    if nd is not None:
        return f'{v:.{nd}f}'
    return ('%g' % v) if isinstance(v, float) else str(v)


def write_csv(path, cols, rows):
    n = 0
    with open(path, 'w', encoding='utf-8', newline='') as f:   # UTF-8 without BOM, LF line endings
        w = csv.writer(f, lineterminator='\n')
        w.writerow(cols)
        for r in rows:
            w.writerow([fmt(r.get(c)) for c in cols])
            n += 1
    return n
