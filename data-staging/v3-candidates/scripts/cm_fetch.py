# -*- coding: utf-8 -*-
"""Fetch CFETS (chinamoney.com.cn) repo fixing rates and RMB exchange-rate index (read-only, gentle).
Usage: python cm_fetch.py <work_dir>
Writes <work>/cm_frrhist.json (yearly chunks), <work>/cm_rmbidx.json, and static CSVs in <work>/cm_static/.
"""
import sys, os, json, time, datetime as dt
import requests

WORK = sys.argv[1]
os.makedirs(os.path.join(WORK, 'cm_static'), exist_ok=True)
H = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
     "Referer": "https://www.chinamoney.com.cn/"}
S = requests.Session(); S.headers.update(H)
STATS = dict(requests=0, retries=0, failed=0)


def post(url, params, data=None, tries=5):
    delay = 3
    for attempt in range(1, tries + 1):
        STATS['requests'] += 1
        try:
            if data is not None:
                r = S.post(url, params=params, data=data, timeout=30)
            else:
                r = S.post(url, params=params, timeout=30)
            if r.status_code == 200:
                return r.json()
        except Exception as e:
            print('  retry', attempt, url, repr(e)[:100], flush=True)
        STATS['retries'] += 1
        time.sleep(delay); delay = min(delay * 2, 60)
    STATS['failed'] += 1
    return None


# --- 1. repo fixing rates: FR001/7/14 + FDR001/7/14 (API allows at most a 1-year window per call)
FRR = 'https://www.chinamoney.com.cn/ags/ms/cm-u-bk-currency/FrrHis'
chunks = []
for y in range(1996, 2027):
    j = post(FRR, dict(lang='CN', startDate=f'{y}-01-01', endDate=f'{y}-12-31'))
    recs = [x.get('frValueMap', {}) for x in ((j or {}).get('records') or [])]
    msg = ((j or {}).get('data') or {}).get('message', '') if isinstance((j or {}).get('data'), dict) else ''
    if recs:
        chunks.append(dict(year=y, records=recs))
    print(f'FrrHis {y}: records={len(recs)} msg={msg[:40]!r}', flush=True)
    time.sleep(0.35)
json.dump(dict(url=FRR, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), chunks=chunks),
          open(os.path.join(WORK, 'cm_frrhist.json'), 'w', encoding='utf-8'), ensure_ascii=False)

# --- 2. CFETS RMB exchange-rate index (CFETS / BIS / SDR baskets); only the latest year is served
RMB = 'https://www.chinamoney.com.cn/ags/ms/cm-u-bk-fx/RmbIdxHis'
j = post(RMB, dict(lang='cn'))
json.dump(dict(url=RMB, fetched_at=dt.datetime.now().isoformat(timespec='seconds'), params=dict(lang='cn'), response=j),
          open(os.path.join(WORK, 'cm_rmbidx.json'), 'w', encoding='utf-8'), ensure_ascii=False)
print('RmbIdxHis records:', len((j or {}).get('records') or []), 'data:', (j or {}).get('data'), flush=True)
time.sleep(0.4)

# --- 3. static chart CSVs published on the site (short windows)
BASE = 'https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/currency/'
for name in ['frr-chrt.csv', 'fdr-chrt.csv', 'prr-chrt.csv', 'orr-chrt.csv', 'iblr-chrt.csv']:
    for attempt in range(4):
        STATS['requests'] += 1
        try:
            r = S.get(BASE + name, timeout=30)
            if r.status_code == 200:
                open(os.path.join(WORK, 'cm_static', name), 'wb').write(r.content)
                n = len([l for l in r.content.decode('utf-8', 'replace').split('\n') if l.strip()])
                print('static', name, len(r.content), 'lines', n, flush=True)
                break
        except Exception as e:
            print('  retry static', name, repr(e)[:80], flush=True)
        STATS['retries'] += 1
        time.sleep(3)
    time.sleep(0.3)

print('DONE', STATS, flush=True)
