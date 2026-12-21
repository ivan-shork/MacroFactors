/** 数据源配置里的纯函数：统计局日程映射、社融残差、两融量级突变、自动全量判定 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { afreResidualViolations } from '../scripts/free-sources'
import { marginMagnitudeViolations, scheduleToRelease } from '../scripts/tushare-sources'
import { ingestRawRows } from '../scripts/ingest'
import { needsFullRefresh } from '../scripts/sync'
import { memoryDb } from './helpers'

test('统计局发布日程 → 发布日历：由发布月与发布日推断数据期', () => {
  const r = (month: string, publish_date: string, title: string) => ({ month, publish_date, title })
  const entries = scheduleToRelease([
    r('202601', '20260109', '居民消费价格指数月度报告'),
    r('202610', '20261014', '工业生产者价格指数月度报告'),
    r('202601', '20260131', '采购经理指数月度报告'), // 月末发布：当月 PMI
    r('202603', '20260304', '采购经理指数月度报告'), // 月初发布：上月（2 月）PMI
    r('202601', '20260119', '规模以上工业生产月度报告'),
    r('202603', '20260319', '规模以上工业生产月度报告'), // 3 月发布 1—2 月合并数据
    r('202601', '20260127', '工业经济效益月度报告'),
    r('202601', '20260119', '国民经济运行情况'),
    r('202602', '20260228', '国民经济运行情况'), // 2 月那次不带 GDP
    r('202601', '20260119', '固定资产投资（不含农户）月度报告'),
  ])
  assert.deepEqual(
    entries.map((e) => [e.series, e.period, e.publishDate, e.isEst]),
    [
      ['cpi', '2025-12', '20260109', false],
      ['ppi', '2026-09', '20261014', false],
      ['pmi', '2026-01', '20260131', false],
      ['pmi', '2026-02', '20260304', false],
      ['industrial_va', '2025-12', '20260119', false],
      ['industrial_va', '2026-02', '20260319', false],
      ['industrial_profit', '2025-12', '20260127', false],
      ['gdp', '2025Q4', '20260119', false],
    ],
  )
})

test('社融残差校验：月份标签错位会被拦下，小幅残差不误报', () => {
  const stock: Array<[string, number]> = []
  const flow: Array<[string, number]> = []
  let level = 400
  for (let m = 1; m <= 12; m++) {
    const p = `2025-${String(m).padStart(2, '0')}`
    const f = 5000 + m * 10
    level += f / 10000
    stock.push([p, Number(level.toFixed(2))])
    flow.push([p, f])
  }
  const mk = (rows: Array<[string, number]>, item: string, field: string) => rows.map(([period, v]) => ({ period, item, [field]: v }))
  const run = (st: Array<[string, number]>, fl: Array<[string, number]>) =>
    afreResidualViolations(mk(st, '社会融资规模存量', 'stock'), mk(fl, '社会融资规模增量', 'value'))
  assert.deepEqual(run(stock, flow), [])
  // 0.6 万亿的残差在容差内（存量约 406 万亿 × 0.2% ≈ 0.81）
  assert.deepEqual(run(stock.map(([p, v]) => (p === '2025-08' ? [p, v + 0.6] : [p, v]) as [string, number]), flow), [])
  // 把 1 万亿的增量错贴到 8 月：残差约 -1 万亿
  const shifted = flow.map(([p, v]) => (p === '2025-08' ? [p, v + 10000] : [p, v]) as [string, number])
  const bad = run(stock, shifted)
  assert.equal(bad.length, 1)
  assert.match(bad[0], /^2025-08: 存量 [\d.]+ − 上期 [\d.]+ − 增量 15080 与残差 -[\d.]+ 万亿超过容差/)
  // 1 月因年度基数修订容差更宽：1.5 万亿的残差不报，同样的残差放在 8 月会报
  const janBump = stock.map(([p, v]) => (p === '2025-01' ? [p, v + 1.5] : [p, v]) as [string, number])
  // （1 月的缺口落在 2 月的比对上：2 月容差 0.8，会报；所以基数修订必须像央行年度表那样整段重述）
  assert.equal(run(janBump, flow).length, 1)
})

test('两融量级突变：业务爬坡期的小基数翻倍不算，成熟期翻倍或腰斩要拦下', () => {
  const s = (date: string, total: number) => ({ date, total })
  assert.deepEqual(marginMagnitudeViolations([s('20100401', 2e7), s('20100402', 9e7), s('20100405', 4e8)]), [])
  // 单边日（只剩沪市，约为 52%）不算突变；跌破一半或翻倍以上才算
  assert.deepEqual(marginMagnitudeViolations([s('20261215', 2.2e12), s('20261216', 1.15e12)]), [])
  assert.deepEqual(marginMagnitudeViolations([s('20261215', 2.2e12), s('20261216', 1.0e12), s('20261217', 2.2e12)]), [
    '20261215(22000 亿) → 20261216(10000 亿)',
    '20261216(10000 亿) → 20261217(22000 亿)',
  ])
})

test('自动全量：没有全量记录或距上次全量超过天数时触发', () => {
  const db = memoryDb()
  const now = new Date('2026-12-20T10:00:00')
  assert.equal(needsFullRefresh(db, 'daily_info', 30, now), true)
  const ins = db.prepare(
    `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status) VALUES ('r', 'daily_info', 'x', ?, ?, 'full', 1, 0, 'ok')`,
  )
  ins.run('2026-12-10 10:00:00', '2026-12-10 10:00:10') // 10 天前：30 天内不用全量
  assert.equal(needsFullRefresh(db, 'daily_info', 30, now), false)
  assert.equal(needsFullRefresh(db, 'daily_info', 7, now), true)
})

test('append-only 写入返回的 unchanged / duplicateKeys 在没有新行时也要正确', () => {
  const db = memoryDb()
  const spec = (rows: Record<string, unknown>[]) => ({
    table: 'raw_t',
    keyCols: ['k'],
    fields: ['k', 'v'],
    rows,
    source: 't',
    ingestTime: 'now',
  })
  ingestRawRows(db, spec([{ k: 'a', v: 1 }]))
  const again = ingestRawRows(db, spec([{ k: 'a', v: 1 }]))
  assert.equal(again.inserted, 0)
  assert.equal(again.unchanged, 1)
})
