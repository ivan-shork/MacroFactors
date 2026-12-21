# -*- coding: utf-8 -*-
"""Nominal publish-date rules (adjudication list A1 + review suggestions) and small date helpers."""

import calendar

RULES = {
    'A1_CPI_PPI_NEXT_MONTH_16': '裁决清单 A1：CPI/PPI 取次月 16 日（保守规则）',
    'A1_IVA_NEXT_MONTH_21': '裁决清单 A1：工业增加值取次月 21 日（保守规则）',
    'A1_PMI_NEXT_MONTH_01': '裁决清单 A1：PMI 取次月 1 日（保守规则）',
    'A1_PBC_NEXT_MONTH_15': '裁决清单 A1：M2/社融 2021 年起取次月 15 日',
    'A1_PBC_NEXT_MONTH_21': '裁决清单 A1：M2/社融 2014–2020 年取次月 21 日（2014 年以前沿用）',
    'REVIEW_GDP_NEXT_MONTH_20': '评审建议（A1 未列）：GDP 取季后次月 20 日',
    'PLACEHOLDER_PROFIT_27TH': '占位（A1 未列）：工业企业利润按每月 27 日，待开发解析文章页发布时间后替换',
}


def add_months(period, n):
    y, m = int(period[:4]), int(period[5:7])
    t = (y * 12 + (m - 1)) + n
    return f'{t // 12:04d}-{t % 12 + 1:02d}'


def _iso(y, m, d):
    d = min(d, calendar.monthrange(y, m)[1])
    return f'{y:04d}-{m:02d}-{d:02d}'


def next_month_day(period, day):
    p = add_months(period, 1)
    return _iso(int(p[:4]), int(p[5:7]), day)


def nominal_publish(series, period):
    """-> (date ISO, rule_code) or (None, None) when no rule applies."""
    if series in ('cpi', 'ppi'):
        return next_month_day(period, 16), 'A1_CPI_PPI_NEXT_MONTH_16'
    if series == 'industrial_va':
        return next_month_day(period, 21), 'A1_IVA_NEXT_MONTH_21'
    if series == 'pmi':
        return next_month_day(period, 1), 'A1_PMI_NEXT_MONTH_01'
    if series in ('pbc_money', 'pbc_afre_flow', 'pbc_afre_stock'):
        if period >= '2021-01':
            return next_month_day(period, 15), 'A1_PBC_NEXT_MONTH_15'
        return next_month_day(period, 21), 'A1_PBC_NEXT_MONTH_21'
    if series == 'gdp':
        y, q = int(period[:4]), int(period[5])
        m, yy = q * 3 + 1, y
        if m == 13:
            m, yy = 1, y + 1
        return _iso(yy, m, 20), 'REVIEW_GDP_NEXT_MONTH_20'
    if series == 'industrial_profit':
        return next_month_day(period, 27), 'PLACEHOLDER_PROFIT_27TH'
    return None, None


def prev_quarter(period):
    y, q = int(period[:4]), int(period[5])
    return f'{y - 1}Q4' if q == 1 else f'{y}Q{q - 1}'


def add_quarters(period, n):
    y, q = int(period[:4]), int(period[5])
    t = y * 4 + (q - 1) + n
    return f'{t // 4}Q{t % 4 + 1}'
