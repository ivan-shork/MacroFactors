/** 市场温度：Tushare repurchase 逐月汇总/月份规划（回购预案事件温度计；不依赖网络） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addMonthsYm,
  aggregateRepurchaseMonthly,
  listMonths,
  monthBounds,
  planRepurchaseMonths,
  repurchaseMonthOf,
} from '../../scripts/repurchase'

test('repurchase 逐月汇总：ann_date 归月、proc 分预案/完成/股东大会通过/其他，精确重复行去重', () => {
  assert.equal(repurchaseMonthOf('20240205'), '2024-02')
  assert.equal(repurchaseMonthOf('2024-02-05'), '2024-02')
  assert.equal(repurchaseMonthOf('bad'), null)
  const rowA = { ts_code: 'A', ann_date: '20240205', end_date: '20250101', proc: '预案', exp_date: '', vol: 1, amount: 3e8, high_limit: 10, low_limit: 5 }
  const rows = [
    rowA,
    { ...rowA }, // 完全重复（分段抓取边界）应去重
    { ts_code: 'B', ann_date: '20240220', proc: '预案', amount: 2.5e8 },
    { ts_code: 'C', ann_date: '20240210', proc: '完成', amount: 4e8 },
    { ts_code: 'D', ann_date: '20240211', proc: '股东大会通过', amount: 0 },
    { ts_code: 'E', ann_date: '20240212', proc: '实施', amount: 0 },
    { ts_code: 'F', ann_date: '20240301', proc: '完成', amount: 1e8 },
  ]
  const out = aggregateRepurchaseMonthly(rows)
  assert.deepEqual(
    out.map((r) => r.month),
    ['2024-02', '2024-03'],
  )
  const feb = out[0]
  assert.equal(feb.n_ann_rows, 5)
  assert.equal(feb.n_board_plan, 2)
  assert.equal(feb.plan_amount_yi, 5.5)
  assert.equal(feb.n_completed, 1)
  assert.equal(feb.completed_amount_yi, 4)
  assert.equal(feb.n_shareholder_approved, 1)
  assert.equal(feb.n_other, 1)
  const mar = out[1]
  assert.equal(mar.n_ann_rows, 1)
  assert.equal(mar.n_board_plan, 0)
  assert.equal(mar.plan_amount_yi, 0)
  assert.equal(mar.n_completed, 1)
  assert.equal(mar.completed_amount_yi, 1)
  assert.equal(mar.n_other, 0)
})

test('repurchase 月份规划：首次全量 2005-01 起；增量回看 2 个月；月份边界/跨年', () => {
  assert.equal(addMonthsYm('2024-01', -1), '2023-12')
  assert.equal(addMonthsYm('2026-12', 1), '2027-01')
  assert.equal(addMonthsYm('2024-12', 2), '2025-02')
  assert.deepEqual(monthBounds('202402'), { start: '20240201', end: '20240229' })
  assert.deepEqual(monthBounds('2023-02'), { start: '20230201', end: '20230228' })
  assert.deepEqual(listMonths('2026-11', '2027-02'), ['2026-11', '2026-12', '2027-01', '2027-02'])

  const full = planRepurchaseMonths(null, '2026-12', false)
  assert.equal(full.length, 264)
  assert.equal(full[0], '2005-01')
  assert.equal(full[full.length - 1], '2026-12')
  const inc = planRepurchaseMonths('2026-10', '2026-12', false)
  assert.deepEqual(inc, ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
  // 跨年：最新 2026-01 → 回看 2025-11
  assert.deepEqual(planRepurchaseMonths('2026-01', '2026-02', false), ['2025-11', '2025-12', '2026-01', '2026-02'])
  assert.equal(planRepurchaseMonths('2026-10', '2026-12', true).length, 264)
})
