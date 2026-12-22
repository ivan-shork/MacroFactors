# -*- coding: utf-8 -*-
"""Re-fetch OMO announcements whose first extraction was truncated (nested div), using balanced div matching.
Usage: python omo_refetch.py <work_dir> [--all-empty]
Re-parses rows and replaces the entries in <work>/omo_articles.json.
"""
import sys, os, re, json, time, html, datetime as dt
import requests
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from omo_articles import body_text, parse_reverse_repo, meta, BASE, H

WORK = sys.argv[1]
path = os.path.join(WORK, 'omo_articles.json')
data = json.load(open(path, encoding='utf-8'))
arts = data['articles']
S = requests.Session(); S.headers.update(H)


def needs(rec):
    t = rec.get('text', '')
    if not rec.get('ok'):
        return True
    if '逆回购' in t and not rec.get('rows'):
        if not any(k in t for k in ('不开展', '未开展', '暂停', '操作量为零', '无逆回购')):
            return True
    return False


todo = [r for r in arts if needs(r)]
print('to refetch', len(todo), flush=True)
n_ok = 0
for n, rec in enumerate(todo, 1):
    h = None
    for attempt in range(1, 5):
        try:
            r = S.get(BASE + rec['href'], timeout=30)
            if r.status_code == 200:
                h = r.content.decode('utf-8', errors='replace')
                break
        except Exception as e:
            print('  err', repr(e)[:100], flush=True)
        time.sleep(3 * attempt)
    if h is None:
        print('FAILED', rec['id']); continue
    rec['pubdate_meta'] = meta(h, 'PubDate'); rec['title_meta'] = meta(h, 'ArticleTitle')
    rec['text'] = body_text(h); rec['rows'] = parse_reverse_repo(rec['text']); rec['refetched'] = True
    n_ok += 1
    if n % 5 == 0 or n <= 3:
        print(f'{n}/{len(todo)} {rec["list_date"]} rows={rec["rows"]}', flush=True)
    time.sleep(0.35)
data['refetched_at'] = dt.datetime.now().isoformat(timespec='seconds')
json.dump(data, open(path, 'w', encoding='utf-8'), ensure_ascii=False)
print('DONE refetched', n_ok, 'still suspicious', sum(1 for r in arts if needs(r)), flush=True)
