# -*- coding: utf-8 -*-
"""Classify and parse PBoC statistical report articles (money supply / social financing).

period_of(title) -> (group, kind, period, scope) or None
  group: 'money' | 'afre'
  kind : 'money' | 'stock' | 'flow' | 'generic'
  period: 'YYYY-MM' (the data month the report refers to; quarter-end months use the last month of the quarter)
  scope : 'month' | 'q1' | 'h1' | '9m' | 'year'

parse_report(rec) -> dict of extracted numbers (signs: 下降 / 少 -> negative)
Since the 2025 Q3 report (published 2025-10-15) the money report also carries the social-financing sections,
so money reports are parsed for both.
"""
import re

Q = {'一季度': ('03', 'q1'), '第一季度': ('03', 'q1'), '上半年': ('06', 'h1'), '前三季度': ('09', '9m'), '三季度': ('09', '9m')}
NUM = r'(-?[\d,]+(?:\.\d+)?)'
FIELDS = dict(stock_wanyi=None, stock_yoy_pct=None, rmb_loans_stock_wanyi=None, rmb_loans_yoy_pct=None,
              gov_bonds_stock_wanyi=None, gov_bonds_yoy_pct=None,
              flow_month_yi=None, flow_month_yoy_change_yi=None, flow_cum_yi=None, flow_cum_yoy_change_yi=None,
              m2_wanyi=None, m2_yoy_pct=None, m1_wanyi=None, m1_yoy_pct=None)


def period_of(title):
    t = (title or '').strip()
    y = t[:4]
    m = re.match(r'^(20\d\d)年(\d{1,2})月份?金融统计数据报告$', t)
    if m:
        return 'money', 'money', f'{m.group(1)}-{int(m.group(2)):02d}', 'month'
    m = re.match(r'^(20\d\d)年(一季度|第一季度|上半年|前三季度)金融统计数据报告$', t)
    if m:
        return 'money', 'money', f'{m.group(1)}-{Q[m.group(2)][0]}', Q[m.group(2)][1]
    if re.match(r'^20\d\d年金融统计数据报告$', t):
        return 'money', 'money', y + '-12', 'year'
    m = re.match(r'^(20\d\d)年(\d{1,2})月份?末?社会融资规模存量统计数据报告$', t)
    if m:
        return 'afre', 'stock', f'{m.group(1)}-{int(m.group(2)):02d}', 'month'
    m = re.match(r'^(20\d\d)年(一季度|第一季度|上半年|前三季度)社会融资规模存量统计数据报告$', t)
    if m:
        return 'afre', 'stock', f'{m.group(1)}-{Q[m.group(2)][0]}', Q[m.group(2)][1]
    if re.match(r'^20\d\d年社会融资规模存量统计数据报告$', t):
        return 'afre', 'stock', y + '-12', 'year'
    m = re.match(r'^(20\d\d)年(\d{1,2})月份?社会融资规模增量统计数据报告$', t)
    if m:
        return 'afre', 'flow', f'{m.group(1)}-{int(m.group(2)):02d}', 'month'
    m = re.match(r'^(20\d\d)年(一季度|第一季度|上半年|前三季度)社会融资规模增量统计数据报告$', t)
    if m:
        return 'afre', 'flow', f'{m.group(1)}-{Q[m.group(2)][0]}', Q[m.group(2)][1]
    if re.match(r'^20\d\d年社会融资规模增量统计数据报告$', t):
        return 'afre', 'flow', y + '-12', 'year'
    if re.match(r'^20\d\d年社会融资规模统计数据报告$', t):                      # 2011-2014 style annual report
        return 'afre', 'generic', y + '-12', 'year'
    m = re.match(r'^(20\d\d)年(\d{1,2})月份?社会融资规模统计数据报告$', t)        # 2011-2015 style: flow report
    if m:
        return 'afre', 'generic', f'{m.group(1)}-{int(m.group(2)):02d}', 'month'
    m = re.match(r'^(20\d\d)年(一季度|上半年|前三季度)社会融资规模统计数据报告$', t)
    if m:
        return 'afre', 'generic', f'{m.group(1)}-{Q[m.group(2)][0]}', Q[m.group(2)][1]
    return None


def _num(s):
    try:
        return float(s.replace(',', ''))
    except Exception:
        return None


def _yi(val, unit):
    """value in 亿元"""
    if val is None:
        return None
    return val * 10000 if unit == '万亿元' else val


def _signed(word, val):
    if val is None:
        return None
    return -val if word in ('下降', '少', '减少') else val


def _yoy_change(tail):
    """Text right after a flow figure -> yoy change in 亿元 (多 +, 少 -)."""
    t = tail[:90]
    m = re.search(r'分别比上月和(?:上|去)?年同期(多|少)' + NUM + r'(万亿元|亿元)和' + NUM + r'(万亿元|亿元)', t)
    if m:
        return _signed(m.group(1), _yi(_num(m.group(4)), m.group(5)))
    m = re.search(r'比上月(?:多|少)' + NUM + r'(?:万亿元|亿元)[，,]?\s*比(?:上|去)?年(?:同期)?(多|少)' + NUM + r'(万亿元|亿元)', t)
    if m:   # group 1 is the month-on-month amount; groups 2/3/4 are the year-on-year word, amount, unit
        return _signed(m.group(2), _yi(_num(m.group(3)), m.group(4)))
    m = re.search(r'比(?:上|去)?年(?:同期)?(多|少)' + NUM + r'(万亿元|亿元)', t)
    if m:
        return _signed(m.group(1), _yi(_num(m.group(2)), m.group(3)))
    m = re.search(r'同比(多|少)' + NUM + r'(万亿元|亿元)', t)
    if m:
        return _signed(m.group(1), _yi(_num(m.group(2)), m.group(3)))
    return None


def _stock_numbers(text, out):
    """Total stock + growth and two sub-items from the first sentence that states the stock."""
    m = re.search(r'社会融资规模存量为' + NUM + r'万亿元[，,]?\s*同比(增长|下降)' + NUM + r'%', text)
    if not m:
        return False
    sent = text[m.start(): m.end() + 700]
    out['stock_wanyi'] = _num(m.group(1)); out['stock_yoy_pct'] = _signed(m.group(2), _num(m.group(3)))
    for key, label in (('rmb_loans', r'对实体经济发放的人民币贷款余额'), ('gov_bonds', r'政府债券余额')):
        m2 = re.search(label + r'(?:为|)' + NUM + r'万亿元[，,]?\s*同比(增长|下降)' + NUM + r'%', sent)
        if m2:
            out[f'{key}_stock_wanyi'] = _num(m2.group(1)); out[f'{key}_yoy_pct'] = _signed(m2.group(2), _num(m2.group(3)))
    return True


def _money_numbers(text, out):
    for pat in (r'广义货币(?:供应量)?\s*[（(]M2[）)]余额(?:为)?' + NUM + r'万亿元[，,]?\s*同比(增长|下降)' + NUM + r'%',):
        m = re.search(pat, text)
        if m:
            out['m2_wanyi'] = _num(m.group(1)); out['m2_yoy_pct'] = _signed(m.group(2), _num(m.group(3)))
            m1 = re.search(r'狭义货币(?:供应量)?\s*[（(]M1[）)]余额(?:为)?' + NUM + r'万亿元[，,]?\s*同比(增长|下降)' + NUM + r'%', text)
            if m1:
                out['m1_wanyi'] = _num(m1.group(1)); out['m1_yoy_pct'] = _signed(m1.group(2), _num(m1.group(3)))
            return True
    return False


def _flow_numbers(paras, period, scope, out, whole_text=False):
    """Single-month flow and (when the report is cumulative, or states a cumulative) the cumulative flow.
    whole_text=True for money reports (the social-financing sentence sits in a later section)."""
    y, mm = period.split('-')
    mnum = int(mm)
    first = paras[0]
    text = '\n'.join(paras)
    # left boundary: must not sit inside "1-10月" (a cumulative) or "11月份"
    phrase = rf'(?:(?<![\d\-]){y}年)?(?<![\d\-])0?{mnum}月份?(?:当月)?社会融资规模(?:增量)?为\s*' + NUM + r'\s*(万亿元|亿元)'
    src = text if (whole_text or scope != 'month') else first
    m = re.search(phrase, src)
    if m:
        out['flow_month_yi'] = round(_yi(_num(m.group(1)), m.group(2)), 4)
        out['flow_month_yoy_change_yi'] = _yoy_change(src[m.end():])
    m = re.search(r'社会融资规模增量累计为\s*' + NUM + r'\s*万亿元(.{0,90})', text)
    if m:
        out['flow_cum_yi'] = round(_yi(_num(m.group(1)), '万亿元'), 4)
        out['flow_cum_yoy_change_yi'] = _yoy_change('，' + m.group(2))
    else:
        m = re.search(r'(\d{1,2})月社会融资规模为\s*' + NUM + r'\s*(万亿元|亿元)(.{0,90})', first)     # "2012年1-8月社会融资规模为10.07万亿元"
        if m and int(m.group(1)) >= 2:
            out['flow_cum_yi'] = round(_yi(_num(m.group(2)), m.group(3)), 4)
            out['flow_cum_yoy_change_yi'] = _yoy_change(m.group(4))
        else:
            lab = {'q1': r'(?:一季度|第一季度)', 'h1': r'上半年', '9m': r'(?:前三季度|三季度)', 'year': r'(?:全年)'}[scope] if scope in ('q1', 'h1', '9m', 'year') else None
            m = re.search(lab + r'社会融资规模为\s*' + NUM + r'\s*(万亿元|亿元)(.{0,90})', first) if lab else None
            if m:
                out['flow_cum_yi'] = round(_yi(_num(m.group(1)), m.group(2)), 4)
                out['flow_cum_yoy_change_yi'] = _yoy_change(m.group(3))


def parse_report(rec):
    info = period_of(rec.get('title') or '')
    paras = rec.get('paragraphs') or []
    out = dict(FIELDS); out.update(parse_status='failed', notes='')
    if info is None or not paras:
        out['notes'] = 'unclassified' if info is None else 'no_body'
        return out
    group, kind, period, scope = info
    text = '\n'.join(paras)
    if kind == 'money':
        ok = _money_numbers(text, out)
        has_sf = '社会融资规模存量' in text
        if has_sf:
            _stock_numbers(text, out)
            _flow_numbers(paras, period, scope, out, whole_text=True)
        out['parse_status'] = 'ok' if ok else 'failed'
        out['notes'] = '' if ok else ('pdf_attachment' if 'PDF' in text[:80] else 'm2_not_parsed')
        if has_sf:
            out['notes'] = (out['notes'] + ';' if out['notes'] else '') + 'contains_afre_sections'
        return out
    if kind == 'stock':
        ok = _stock_numbers(text, out)
        out['parse_status'] = 'ok' if ok else 'failed'
        return out
    _flow_numbers(paras, period, scope, out)
    if kind == 'generic':
        out['notes'] = 'generic_wording'
    ok = out['flow_month_yi'] is not None
    out['parse_status'] = 'ok' if ok else ('partial' if out['flow_cum_yi'] is not None else 'failed')
    return out
