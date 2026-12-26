# -*- coding: utf-8 -*-
"""Fetch free akshare/Legulegu/SSE data for data-staging/authoritative-indicators (item 2/4/5/6):
  - legulegu below-net-asset daily history 2005+ (same endpoint as ak.stock_a_below_net_asset_statistics)
  - ak.stock_a_all_pb (monthly aggregate PB, context), ak.stock_a_gxl_lg (market-wide dividend yield, context)
  - ak.index_option_*_qvix daily implied-vol indices (50ETF/300ETF/500ETF/1000index)
  - ak.stock_repurchase_em (EastMoney repurchase list, 2005+)
  - ak.fund_new_found_em (EastMoney new-fund issuance, only ~last 3 years 2023+)
  - ak.option_daily_stats_sse(date=) PCR sample at 160 dates (launch 2015-02-09..2026-12-21)
  - ak.option_risk_indicator_sse(date=) contract-level IV at 4 episode dates
Usage: python fetch_akshare.py <work_dir>
"""
import os, time, csv, sqlite3, json, requests, pandas as pd
WORK=sys.argv[1]; os.makedirs(WORK,exist_ok=True)
import akshare as ak
DB='file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'
con=sqlite3.connect(DB,uri=True)
cal=[str(r[0]) for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 and cal_date between '20050101' and '20261231' order by cal_date")]
cal30=[d for d in cal if d<='20261225']
t0=time.time()
# 0 Legulegu below-net-asset full daily history (same public endpoint akshare uses)
try:
    r = requests.get('https://legulegu.com/stockdata/below-net-asset-statistics-data',
                     params={'marketId': '1', 'token': os.environ.get('LEGULEGU_TOKEN', '')},
                     headers={'User-Agent': 'Mozilla/5.0'}, timeout=30)
    data = r.json()
    json.dump(data, open(os.path.join(WORK, 'legu_below_net_asset.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    print('legu below net asset rows', len(data), flush=True)
except Exception as e:
    print('legu below fail', e, flush=True)
try:
    ak.stock_a_all_pb().to_csv(os.path.join(WORK, 'ak_all_pb.csv'), index=False, encoding='utf-8')
    print('all_pb ok', flush=True)
except Exception as e: print('all_pb fail', e, flush=True)
try:
    ak.stock_a_gxl_lg().to_csv(os.path.join(WORK, 'ak_gxl_sh.csv'), index=False, encoding='utf-8')
    print('gxl ok', flush=True)
except Exception as e: print('gxl fail', e, flush=True)
# 1 QVIX
q={}
for key,fn in [('50etf','index_option_50etf_qvix'),('300etf','index_option_300etf_qvix'),('500etf','index_option_500etf_qvix'),('1000index','index_option_1000index_qvix')]:
    try:
        df=getattr(ak,fn)()
        df=df[df['close'].notna()][['date','close']].rename(columns={'close':f'qvix_{key}'})
        q[key]=df
        print('QVIX',key,len(df),df['date'].min(),df['date'].max(),flush=True)
    except Exception as e: print('QVIX fail',key,e,flush=True)
if q:
    m=None
    for k,df in q.items():
        m=df if m is None else m.merge(df,on='date',how='outer')
    m=m.sort_values('date')
    m.to_csv(os.path.join(WORK,'option_qvix_daily.csv'),index=False,encoding='utf-8')
    print('QVIX merged',len(m),flush=True)
# 2 repurchase EM full
try:
    rep=ak.stock_repurchase_em()
    rep.to_csv(os.path.join(WORK,'repurchase_em_raw.csv'),index=False,encoding='utf-8-sig')
    print('repurchase em rows',len(rep),list(rep.columns),flush=True)
except Exception as e: print('repurchase EM fail',e,flush=True)
# 3 fund_new_found_em
try:
    nf=ak.fund_new_found_em()
    nf.to_csv(os.path.join(WORK,'new_fund_em_raw.csv'),index=False,encoding='utf-8')
    print('new fund rows',len(nf),flush=True)
except Exception as e: print('new fund fail',e,flush=True)
# 4 SSE option daily stats PCR sample dates
month_last={}
for d in cal30: month_last[d[:6]]=d
sse_dates=set(month_last[m] for m in sorted(month_last) if m>='201502')
sse_dates|=set(d for d in cal30 if d in ('20150209','20150612','20150615','20150626','20150629','20150708','20150826','20160127','20181018','20200203','20220426','20240205','20240923','20250205','20250407','20251009','20261221'))
sse_dates=sorted(d for d in sse_dates if d>='20150209')
recs=[]; fails=0
for i,d in enumerate(sse_dates,1):
    iso=f'{d[:4]}-{d[4:6]}-{d[6:]}'
    for att in range(3):
        try:
            df=ak.option_daily_stats_sse(date=d)
            if df is not None and len(df):
                for r in df.to_dict('records'):
                    recs.append({'trade_date':iso,**{k:(None if pd.isna(v) else v) for k,v in r.items()}})
            break
        except Exception as e:
            if att==2: fails+=1
            time.sleep(0.5*(att+1))
    if i%20==0: print('option stats',i,'/',len(sse_dates),f'{time.time()-t0:.0f}s',flush=True)
    time.sleep(0.15)
pd.DataFrame(recs).to_csv(os.path.join(WORK,'sse_option_daily_stats_sample.csv'),index=False,encoding='utf-8')
print('option stats rows',len(recs),'dates',len(sse_dates),'fails',fails,flush=True)
# 5 SSE option risk indicator sample dates
ris=[]
for d in ['20150615','20181018','20240205','20261221']:
    try:
        df=ak.option_risk_indicator_sse(date=d)
        df.insert(0,'query_date',d); ris.append(df)
        print('risk',d,df.shape,flush=True)
    except Exception as e: print('risk fail',d,e,flush=True)
    time.sleep(0.3)
if ris:
    pd.concat(ris,ignore_index=True).to_csv(os.path.join(WORK,'sse_option_risk_indicator_sample.csv'),index=False,encoding='utf-8')
print('AK_ALL_DONE',f'{time.time()-t0:.0f}s',flush=True)
