/** 日期与发布日保守规则 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addDays,
  addMonths,
  dateInNextMonth,
  dayDiff,
  estimatePublishDate,
  normDateCompact,
  normalizeMonth,
  parseDay,
  periodEndDate,
  redact,
  toNumberOrNull,
} from '../scripts/util'

test('发布日保守规则（合并裁决清单 A1）', () => {
  const est = estimatePublishDate
  // PMI：次月 1 日（2 月数据 3 月初才发布）
  assert.equal(est('pmi', '2026-02'), '20260301')
  assert.equal(est('pmi', '2025-12'), '20260101')
  // CPI / PPI：次月 16 日；跨年、闰年边界
  assert.equal(est('cpi_ppi', '2025-12'), '20260116')
  assert.equal(est('cpi_ppi', '2024-01'), '20240216')
  assert.equal(est('cpi_ppi', '2026-09'), '20261016')
  // 工业增加值：次月 21 日
  assert.equal(est('gy', '2026-01'), '20260221')
  assert.equal(est('gy', '2025-12'), '20260121')
  // 工业企业利润：次月 27 日
  assert.equal(est('profit', '2026-12'), '20270127')
  assert.equal(est('profit', '2022-12'), '20230127')
  // 金融统计数据 / 社融：2021 年起次月 15 日，2014–2020 次月 21 日；12 月期同规则（次年 1 月）
  assert.equal(est('money', '2020-12'), '20210121')
  assert.equal(est('money', '2021-01'), '20210215')
  assert.equal(est('money', '2025-12'), '20260115')
  assert.equal(est('money', '2014-11'), '20141221')
  // GDP：季后次月 20 日
  assert.equal(est('gdp', '2025Q4'), '20260120')
  assert.equal(est('gdp', '2024Q1'), '20240420')
  // LPR：发布日即数据日期
  assert.equal(est('same_day', '20260120'), '20260120')
  // 非法期别
  assert.equal(est('money', '2026-13'), null)
  assert.equal(est('gdp', '2026Q5'), null)
})

test('日期工具：YYYYMMDD 与 YYYY-MM-DD 都能解析，越界日期返回 null', () => {
  assert.equal(normDateCompact('2006-03-01'), '20060301')
  assert.equal(normDateCompact('20060301'), '20060301')
  assert.equal(parseDay('20260230'), null)
  assert.equal(parseDay('20261301'), null)
  assert.equal(normDateCompact(''), null)
  assert.equal(normDateCompact(null), null)
  assert.equal(addDays('20260301', -1), '20260228')
  assert.equal(addDays('2024-02-28', 1), '20240229')
  assert.equal(dayDiff('20260101', '20260201'), 31)
  assert.equal(dayDiff('20260301', '20260201'), -28)
  assert.equal(dateInNextMonth(2026, 12, 15), '20270115')
  assert.equal(dateInNextMonth(2026, 1, 31), '20260228')
  assert.equal(periodEndDate('2026-02'), '20260228')
  assert.equal(periodEndDate('2024Q1'), '20240331')
  assert.equal(periodEndDate('20260120'), '20260120')
})

test('月度期别工具', () => {
  assert.equal(normalizeMonth('202611'), '2026-11')
  assert.equal(normalizeMonth('2026-11'), '2026-11')
  assert.equal(normalizeMonth('2026-00'), null)
  assert.equal(normalizeMonth('abc'), null)
  assert.equal(addMonths('2026-01', -1), '2025-12')
  assert.equal(addMonths('2025-12', 1), '2026-01')
})

test('脱敏与数值清洗', () => {
  const token = '0123456789abcdef0123456789abcdef'
  assert.equal(redact(`token=${token} failed`, token), 'token=*** failed')
  assert.equal(redact('x "token":"abcdefghijklmnopqrst" y'), 'x "token":"***" y')
  assert.equal(toNumberOrNull('1,234.5'), 1234.5)
  assert.equal(toNumberOrNull('--'), null)
  assert.equal(toNumberOrNull('nan'), null)
  assert.equal(toNumberOrNull(NaN), null)
})
