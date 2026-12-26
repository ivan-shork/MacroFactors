# -*- coding: utf-8 -*-
"""Fetch the official CSI index valuation files (csindex.com.cn, latest ~20 trading days) for 000906 via akshare.
Usage: python fetch_akshare_csindex.py <work_dir>
Writes <work>/ak_csindex_000906.csv (official 市盈率1/2, 股息率1/2; only recent ~20 sessions are served free).
"""
import os, sys, json, time, datetime as dt, warnings
warnings.filterwarnings('ignore')
import akshare as ak
WORK = sys.argv[1]
meta = dict(fetched_at=dt.datetime.now().isoformat(timespec='seconds'), akshare_version=getattr(ak, '__version__', ''), files={})
for sym in ['000906']:
    df = ak.stock_zh_index_value_csindex(symbol=sym)
    p = os.path.join(WORK, f'ak_csindex_{sym}.csv')
    df.to_csv(p, index=False, encoding='utf-8')
    meta['files'][sym] = dict(rows=len(df), cols=list(df.columns), first=str(df.iloc[-1, 0]), last=str(df.iloc[0, 0]))
    print(sym, len(df), meta['files'][sym]['first'], meta['files'][sym]['last'], flush=True)
    time.sleep(0.5)
json.dump(meta, open(os.path.join(WORK, 'ak_csindex_meta.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
