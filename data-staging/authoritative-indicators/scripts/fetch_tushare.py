# -*- coding: utf-8 -*-
"""Fetch Tushare raw inputs for data-staging/authoritative-indicators (item 2/5/7):
  - stock_basic (L/D/P) -> finance industry map for ex-financial PB<1
  - daily_basic single-day snapshots: month-ends 2005-01..2026-12 + episode windows -> PB<1 summaries
  - CFFEX index futures (IF/IC/IM): month-ends 2010-04..2026-12 + key episodes -> main-contract basis vs raw_index_daily
  - repurchase + stk_holdertrade: 2018 & 2024 monthly samples (cross-check vs EastMoney)
Env: TUSHARE_TOKEN (2000-point token; tested 2026-12-26: daily_basic/daily/repurchase/stk_holdertrade/fut_daily/fut_basic accessible;
  limit_list_d returns 40203; rate limit 200 calls/min on daily_basic -> backoff on '频率超限').
Usage: python fetch_tushare.py <work_dir>   (writes raw/summary files into work_dir; rerunnable via cache files)
"""
import sys, os, json, time, requests, sqlite3, csv, statistics as st, datetime as dt, traceback
WORK=sys.argv[1]; os.makedirs(WORK,exist_ok=True)
TOKEN=os.environ.get('TUSHARE_TOKEN','')
URL='https://api.tushare.pro'
DB='file:///D:/workspace/avensProject/MacroFactors/data/macro.db?mode=ro&immutable=1'
S=requests.Session()
def ts(api, params, retries=6, pause=0.45):
    for att in range(retries):
        try:
            r=S.post(URL,json={'api_name':api,'token':TOKEN,'params':params,'fields':''},timeout=90)
            j=r.json()
            if j.get('code')==0:
                d=j['data']; return [dict(zip(d['fields'],x)) for x in d['items']]
            msg=str(j.get('msg') or '')
            if ('频率' in msg) or ('超限' in msg) or j.get('code') in (40203,):
                print('RATE',api,params[:0] if isinstance(params,dict) else '',round(time.time(),1),msg[:50],flush=True)
                time.sleep(20*(att+1)); continue
            if j.get('code')==40101: raise SystemExit(f'PERM {api} {msg}')
            print('WARN',api,params,j.get('code'),msg[:80],flush=True)
            time.sleep(max(pause,3*(att+1)))
        except SystemExit: raise
        except Exception as e:
            print('ERR',api,params,repr(e)[:100],flush=True); time.sleep(2*(att+1))
    return None
def write_csv(path, cols, rows):
    with open(path,'w',encoding='utf-8',newline='') as f:
        w=csv.writer(f,lineterminator='\n'); w.writerow(cols)
        for r in rows: w.writerow(['' if r.get(c) is None else r.get(c) for c in cols])
con=sqlite3.connect(DB,uri=True)
cal=[str(r[0]) for r in con.execute("select cal_date from raw_trade_cal where exchange='SSE' and is_open=1 and cal_date between '20050101' and '20261231' order by cal_date")]
cal30=[d for d in cal if d<='20261225']
# 1 stock_basic
p=os.path.join(WORK,'stock_basic.json')
if not os.path.exists(p):
    allb={}
    for stt in ('L','D','P'):
        rows=ts('stock_basic',{'list_status':stt})
        print('stock_basic',stt,len(rows) if rows else rows,flush=True)
        for r in rows or []: allb[r['ts_code']]=r
        time.sleep(0.35)
    json.dump(allb,open(p,'w',encoding='utf-8'),ensure_ascii=False)
allb=json.load(open(p,encoding='utf-8'))
def is_fin(r):
    ind=(r.get('industry') or '')
    return any(k in ind for k in ('银行','证券','保险','多元金融','信托','期货'))
fin_codes={k for k,v in allb.items() if is_fin(v)}
print('stocks',len(allb),'finance',len(fin_codes),flush=True)

def pb_summary(d):
    rows=ts('daily_basic',{'trade_date':d})
    if rows is None: return None
    pbs=[r['pb'] for r in rows if r.get('pb') is not None and r['pb']>0]
    n=len(rows); nv=len(pbs)
    below=sum(1 for x in pbs if x<1)
    neg=sum(1 for r in rows if r.get('pb') is not None and r['pb']<=0)
    pbs_nf=[r['pb'] for r in rows if r.get('pb') is not None and r['pb']>0 and r['ts_code'] not in fin_codes]
    bel_nf=sum(1 for x in pbs_nf if x<1)
    out=dict(trade_date=d,n_rows=n,n_valid_pb=nv,pb_valid_pct=round(100*nv/n,2) if n else None,pb_below_1=below,
             pb_below_1_pct=round(100*below/nv,2) if nv else None,pb_le_0=neg,
             n_valid_pb_ex_fin=len(pbs_nf),pb_below_1_ex_fin=bel_nf,
             pb_below_1_ex_fin_pct=round(100*bel_nf/len(pbs_nf),2) if pbs_nf else None,
             pb_median=round(st.median(pbs),3) if pbs else None,
             pb_p10=round(sorted(pbs)[int(0.1*(nv-1))],3) if nv else None)
    return out

# month-end trading days
me=[]
for d in cal30:
    ym=d[:6]
    me.append(d)
month_last={}
for d in cal30: month_last[d[:6]]=d
month_dates=[month_last[m] for m in sorted(month_last)]
ep_ranges=[('2007-10','20071008','20071031'),('2008-10', '20081006','20081107'),('2013-06','20130603','20130628'),('2015-06','20150601','20150630'),('2018-10','20181008','20181102'),('2024-02','20240122','20240229'),('2024-09','20240902','20240930')]
ep_dates=[]
for name,a,b in ep_ranges:
    ds=[d for d in cal30 if a<=d<=b]
    ep_dates += [(d,name) for d in ds]
# dedupe with priority episode label if overlaps
all_dates={}
for d in month_dates: all_dates[d]='month_end'
for d,name in ep_dates:
    if d in all_dates:
        all_dates[d]=('month_end|'+name) if all_dates[d]=='month_end' else (all_dates[d]+'|'+name if name not in all_dates[d] else all_dates[d])
    else:
        all_dates[d]=name
print('PB dates to fetch: month',len(month_dates),'episodes',len(ep_dates),'unique',len(all_dates),flush=True)

# cache per date
cache_p=os.path.join(WORK,'pb_summary_cache.json')
cache=json.load(open(cache_p,encoding='utf-8')) if os.path.exists(cache_p) else {}
t0=time.time()
for i,(d,tag) in enumerate(sorted(all_dates.items()),1):
    if d in cache and cache[d] is not None: continue
    r=pb_summary(d); cache[d]=r
    if i%40==0:
        json.dump(cache,open(cache_p,'w',encoding='utf-8'),ensure_ascii=False)
        print('pb',i,'/',len(all_dates),f'{time.time()-t0:.0f}s',flush=True)
    time.sleep(0.35)
json.dump(cache,open(cache_p,'w',encoding='utf-8'),ensure_ascii=False)
cols=['trade_date','n_rows','n_valid_pb','pb_valid_pct','pb_below_1','pb_below_1_pct','pb_le_0','n_valid_pb_ex_fin','pb_below_1_ex_fin','pb_below_1_ex_fin_pct','pb_median','pb_p10']
mrows=[cache[d] for d in month_dates if cache.get(d)]
write_csv(os.path.join(WORK,'pb_below_1_monthly_2005_2026.csv'),cols,mrows)
erows=[]
for d,name in ep_dates:
    if cache.get(d):
        rr=dict(cache[d]); rr['window']=name; erows.append(rr)
write_csv(os.path.join(WORK,'pb_below_1_episode_daily.csv'),['window']+cols,erows)
print('PB done monthly',len(mrows),'episodes',len(erows),f'{time.time()-t0:.0f}s',flush=True)

# 2 futures
fut_p=os.path.join(WORK,'fut_basic.json')
if not os.path.exists(fut_p):
    rows=ts('fut_basic',{'exchange':'CFFEX'}); json.dump(rows,open(fut_p,'w',encoding='utf-8'),ensure_ascii=False)
futb=json.load(open(fut_p,encoding='utf-8'))
fmeta={r['ts_code']:r for r in futb}
import re
prods=['IF','IC','IM']
fut_dates=set(month_dates)
fut_dates|=set(d for d in cal30 if d in ('20150708','20150826','20160127','20181018','20200203','20220426','20240205','20240923','20250407','20261221','20150615','20150612','20150626','20150709','20150717'))
fut_dates=sorted(fut_dates)
spot={}
for code in ['000300.SH','000905.SH','000852.SH']:
    for d,c in con.execute("select trade_date,close from raw_index_daily where ts_code=? and trade_date between '20100101' and '20261231'",(code,)):
        spot[(code,str(d))]=c
code2prod={'000300.SH':'IF','000905.SH':'IC','000852.SH':'IM'}
prod2spot={'IF':'000300.SH','IC':'000905.SH','IM':'000852.SH'}
fcache_p=os.path.join(WORK,'fut_basis_cache.json')
fcache=json.load(open(fcache_p,encoding='utf-8')) if os.path.exists(fcache_p) else {}
for i,d in enumerate(fut_dates,1):
    if d in fcache: continue
    rows=ts('fut_daily',{'trade_date':d})
    out=[]
    if rows:
        for p in prods:
            cands=[]
            for r in rows:
                tc=r.get('ts_code') or ''
                if not re.match(rf'^{p}\d{{4}}\.',tc): continue
                meta=fmeta.get(tc)
                if not meta: continue
                if meta.get('list_date') and d<meta['list_date']: continue
                if meta.get('delist_date') and d>meta['delist_date']: continue
                if r.get('close') is None or (r.get('oi') or 0)<=0: continue
                cands.append((r.get('oi') or 0,tc,r,meta))
            if not cands: continue
            cands.sort(reverse=True)
            oi,tc,r,meta=cands[0]
            sc=spot.get((prod2spot[p],d))
            if sc is None: continue
            dd=meta.get('delist_date')
            try: days=(dt.datetime.strptime(str(dd),'%Y%m%d')-dt.datetime.strptime(d,'%Y%m%d')).days
            except Exception: days=None
            basis=(r['close']-sc)/sc*100
            ann=basis*365/days if days and days>0 else None
            out.append(dict(trade_date=f'{d[:4]}-{d[4:6]}-{d[6:]}',product=p,contract=tc,fut_close=round(r['close'],2),spot_close=round(sc,2),
                            expire_date=dd,days_to_expiry=days,basis_pct=round(basis,3),
                            annualized_basis_pct=round(ann,2) if ann is not None else None,oi=round(oi,0),volume=r.get('vol')))
    fcache[d]=out
    if i%30==0:
        json.dump(fcache,open(fcache_p,'w',encoding='utf-8'),ensure_ascii=False)
        print('fut',i,'/',len(fut_dates),f'{time.time()-t0:.0f}s',flush=True)
    time.sleep(0.35)
json.dump(fcache,open(fcache_p,'w',encoding='utf-8'),ensure_ascii=False)
fcols=['trade_date','product','contract','fut_close','spot_close','expire_date','days_to_expiry','basis_pct','annualized_basis_pct','oi','volume']
allf=[x for d in fut_dates for x in fcache.get(d,[])]
write_csv(os.path.join(WORK,'index_futures_basis_sample.csv'),fcols,allf)
print('fut done rows',len(allf),f'{time.time()-t0:.0f}s',flush=True)

# 3 Tushare repurchase & holdertrade monthly 2018, 2024
months=[f'{y}{m:02d}' for y in (2018,2024) for m in range(1,13)]
rep_rows=[]; hold_rows=[]
def month_range(m):
    import calendar
    y=int(m[:4]); mm=int(m[4:]); return f'{m}01', f'{m}{calendar.monthrange(y,mm)[1]:02d}'
for m in months:
    a,b=month_range(m)
    rows=ts('repurchase',{'start_date':a,'end_date':b})
    # cap may truncate at 2000? split by half if >=1950
    if rows is not None and len(rows)>=1950:
        mid=f'{m}15'; r1=ts('repurchase',{'start_date':a,'end_date':mid}); r2=ts('repurchase',{'start_date':f'{m}16','end_date':b}); rows=(r1 or [])+(r2 or [])
    rep_rows+=rows or []
    time.sleep(0.2)
rep_rows=[r for r in rep_rows if (r.get('ann_date') or '').startswith(tuple([m[:4] for m in months]))]
write_csv(os.path.join(WORK,'repurchase_ts_raw_2018_2024.csv'),['ts_code','ann_date','end_date','proc','exp_date','vol','amount','high_limit','low_limit'],rep_rows)
print('repurchase ts rows',len(rep_rows),flush=True)
import calendar
for m in months:
    # stk_holdertrade per-call cap ~3000 rows: fetch in 5-day segments (2018 peak months ~6-8k rows)
    last=calendar.monthrange(int(m[:4]),int(m[4:]))[1]
    segs=[(1,5),(6,10),(11,15),(16,20),(21,25),(26,last)]
    for a,b in segs:
        rows=ts('stk_holdertrade',{'start_date':f'{m}{a:02d}','end_date':f'{m}{b:02d}'})
        hold_rows+=rows or []
        time.sleep(0.25)
write_csv(os.path.join(WORK,'holdertrade_ts_raw_2018_2024.csv'),['ts_code','ann_date','holder_name','holder_type','in_de','change_vol','change_ratio','after_share','after_ratio','avg_price','total_share'],hold_rows)
print('holdertrade ts rows',len(hold_rows),f'{time.time()-t0:.0f}s',flush=True)

# 4 full fund_basic list (open-end O + exchange E, paginated by offset 15000) for long-history new-fund issuance
fbp=os.path.join(WORK,'ts_fund_basic_all.json')
if not os.path.exists(fbp):
    allfb={}
    for mkt in ('O','E'):
        off=0
        while True:
            rows=ts('fund_basic',{'market':mkt,'limit':15000,'offset':off})
            if rows is None: break
            for r in rows: allfb[r['ts_code']]=r
            print('fund_basic',mkt,'offset',off,'rows',len(rows),'unique',len(allfb),flush=True)
            if len(rows)<15000: break
            off+=15000; time.sleep(0.4)
    rows=ts('fund_basic',{'market':'O','status':'D'})
    for r in rows or []: allfb[r['ts_code']]=r
    fields=list(next(iter(allfb.values())).keys()) if allfb else []
    json.dump(dict(fields=fields,rows=list(allfb.values())),open(fbp,'w',encoding='utf-8'),ensure_ascii=False)
    print('fund_basic total',len(allfb),flush=True)
print('ALL_TS_DONE',flush=True)
