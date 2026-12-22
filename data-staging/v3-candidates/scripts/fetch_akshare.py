# -*- coding: utf-8 -*-
"""Fetch the akshare-served free sources used by the v3 candidate staging (read-only).
Usage: python fetch_akshare.py <work_dir>
Writes: ak_currency_boc_safe.csv (SAFE central parity), ak_csindex_000300.csv (CSIndex official valuation, latest ~20d),
        ak_gxl_<market>.csv (legulegu A-share market dividend yield), ak_fetch_notes.json
Also probes EastMoney forex_hist_em (expected to fail from some hosts; recorded, not used).
"""
import os, sys, json, time, datetime as dt
import warnings
warnings.filterwarnings('ignore')
import akshare as ak

WORK = sys.argv[1]
os.makedirs(WORK, exist_ok=True)
notes = dict(akshare_version=getattr(ak, '__version__', ''), fetched_at=dt.datetime.now().isoformat(timespec='seconds'), probes={})


def probe(name, fn, save_csv):
    t0 = time.time()
    try:
        df = fn()
        df.to_csv(os.path.join(WORK, save_csv), index=False, encoding='utf-8')
        notes['probes'][name] = dict(ok=True, rows=len(df), cols=list(df.columns), seconds=round(time.time() - t0, 1), file=save_csv)
        print(name, 'OK rows', len(df), time.time() - t0, flush=True)
    except Exception as e:
        notes['probes'][name] = dict(ok=False, error=f'{type(e).__name__}: {str(e)[:200]}', seconds=round(time.time() - t0, 1))
        print(name, 'FAIL', type(e).__name__, str(e)[:160], flush=True)


probe('currency_boc_safe', lambda: ak.currency_boc_safe(), 'ak_currency_boc_safe.csv')
time.sleep(0.5)
probe('stock_zh_index_value_csindex_000300', lambda: ak.stock_zh_index_value_csindex(symbol='000300'), 'ak_csindex_000300.csv')
time.sleep(0.5)
for sym in ['上证A股', '深证A股', '创业板']:
    probe('stock_a_gxl_lg_' + sym, lambda s=sym: ak.stock_a_gxl_lg(symbol=s), f'ak_gxl_{sym}.csv')
    time.sleep(0.5)
# optional probes: EastMoney FX history (needs no auth; often aborted by the remote end), FXCFETS swap curve
probe('forex_hist_em_USDCNH', lambda: ak.forex_hist_em(symbol='USDCNH'), 'ak_forex_hist_em_USDCNH.csv')
probe('repo_rate_query_FR', lambda: ak.repo_rate_query(symbol='回购定盘利率'), 'ak_repo_rate_query_FR.csv')
probe('repo_rate_query_FDR', lambda: ak.repo_rate_query(symbol='银银间回购定盘利率'), 'ak_repo_rate_query_FDR.csv')
json.dump(notes, open(os.path.join(WORK, 'ak_fetch_notes.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('DONE', flush=True)
