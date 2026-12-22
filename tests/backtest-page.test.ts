/** 回测结果页数据层（electron/backtest-data.ts）：v2 电池组 + v1 正式回测组只读查询、曲线月末口径与 bootstrap 解析 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type Database from 'better-sqlite3'
import { memoryDb } from './helpers'
import { ensurePhase2Schema } from '../phase2/ddl'
import { loadBacktestPage, loadV1Backtest, loadV2Backtest } from '../electron/backtest-data'
import { V2_CRITERION_ORDER } from '../shared/panel-logic'

const V2_GROUP = 'bt-v2-in-test'
const V1_GROUP = 'bt-formal-test'

interface RunOpts {
  runId: string
  group: string
  segment: string
  variant: string
  strategy: string
  ts?: string
  start: string
  end: string
  spec?: string
  inSample?: number
  createdAt?: string
}

function insertRun(db: Database.Database, o: RunOpts): void {
  db.prepare(
    `INSERT INTO backtest_run (run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, spec_version, params_hash, is_in_sample, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'hash', ?, ?)`,
  ).run(
    o.runId,
    o.group,
    o.segment,
    o.variant,
    o.strategy,
    o.ts ?? '510300.SH',
    o.start,
    o.end,
    o.spec ?? 'factor-spec-v2',
    o.inSample ?? 1,
    o.createdAt ?? '2026-12-21 22:08:53',
  )
}

function insertMetrics(db: Database.Database, runId: string, m: Record<string, number | null>): void {
  const stmt = db.prepare(`INSERT OR REPLACE INTO backtest_result (run_id, metric, period, value) VALUES (?, ?, '', ?)`)
  for (const [k, v] of Object.entries(m)) stmt.run(runId, k, v)
}

function insertMonthly(db: Database.Database, runId: string, rows: Array<[string, number]>): void {
  const stmt = db.prepare(`INSERT OR REPLACE INTO backtest_result (run_id, metric, period, value) VALUES (?, 'monthly_return', ?, ?)`)
  for (const [period, value] of rows) stmt.run(runId, period, value)
}

function insertJudge(db: Database.Database, group: string, segment: string, criterion: string, passed: boolean, detail: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at)
     VALUES (?, ?, ?, ?, ?, '2026-12-21 22:08:53')`,
  ).run(group, segment, criterion, passed ? 1 : 0, detail)
}

function metricBlock(annReturn: number, mdd: number, calmar: number, extra: Record<string, number> = {}): Record<string, number> {
  return {
    annReturn,
    mdd,
    calmar,
    sharpe: 0.15,
    monthlyWinRate: 0.57,
    avgPosition: 0.46,
    annualTurnover: 0.44,
    costDrag: 0.0009,
    ...extra,
  }
}

function seedV2(db: Database.Database): void {
  const g = V2_GROUP
  // 主段 baseline（候选 + B1/B2/B3）
  const runs: Array<[string, string, Record<string, number>]> = [
    ['candidate', '候选', { annReturn: 0.0348636334, mdd: 0.18313648, calmar: 0.19036968, sharpe: 0.15460466, monthlyWinRate: 0.574468, avgPosition: 0.455899, annualTurnover: 0.4387085, costDrag: 0.0008774 }],
    ['B1', 'B1 买入持有', metricBlock(0.0397, 0.4015, 0.0989)],
    ['B2', 'B2 固定五成', { annReturn: 0.0359546414, mdd: 0.19485025, calmar: 0.18452449, sharpe: 0.16042719, monthlyWinRate: 0.5638298, avgPosition: 0.50072644, annualTurnover: 0.0882217, costDrag: 0.00017644 }],
    ['B3', 'B3 均线择时', metricBlock(0.034, 0.3021, 0.1125)],
  ]
  for (const [strategy, , metrics] of runs) {
    const runId = `${g}:v2_main:baseline:${strategy}:510300.SH`
    insertRun(db, { runId, group: g, segment: 'v2_main', variant: 'baseline', strategy, start: '20160301', end: '20231229' })
    insertMetrics(db, runId, metrics)
  }
  insertMonthly(db, `${g}:v2_main:baseline:candidate:510300.SH`, [['2016-03', 0.05], ['2016-04', -0.1], ['2016-05', 0.06]])
  insertMonthly(db, `${g}:v2_main:baseline:B1:510300.SH`, [['2016-03', 0.03], ['2016-04', -0.06], ['2016-05', 0.02]])
  insertMonthly(db, `${g}:v2_main:baseline:B2:510300.SH`, [['2016-03', 0.02], ['2016-04', -0.04], ['2016-05', 0.01]])
  insertMonthly(db, `${g}:v2_main:baseline:B3:510300.SH`, [['2016-03', 0.01], ['2016-04', -0.02], ['2016-05', 0.03]])

  // 敏感性 10 项（除 buffer_0 外均满足）
  const sensIds = ['ma_150', 'ma_250', 'buffer_0', 'buffer_4pct', 'release_102', 'factor_07', 'factor_09', 'execution_open', 'cost_005', 'ma_five_below']
  for (const id of sensIds) {
    const fail = id === 'buffer_0'
    for (const strategy of ['candidate', 'B2']) {
      const isCand = strategy === 'candidate'
      const m = isCand
        ? metricBlock(0.035, fail ? 0.2 : 0.17, fail ? 0.19 : 0.21)
        : metricBlock(0.035, 0.19, 0.18)
      const runId = `${g}:v2_main:${id}:${strategy}:510300.SH`
      insertRun(db, { runId, group: g, segment: 'v2_main', variant: id, strategy, start: '20160301', end: '20231229' })
      insertMetrics(db, runId, m)
    }
  }

  // 换标的复核
  for (const [ts, candMdd, candCalmar, b1Mdd, b2Mdd, b2Calmar] of [
    ['510050.SH', 0.19045368, 0.18419948, 0.4109847, 0.21220963, 0.17789287],
    ['510880.SH', 0.09826249, 0.50595272, 0.23402967, 0.11236749, 0.47514883],
  ] as Array<[string, number, number, number, number, number]>) {
    const variant = `ticker:${ts}`
    const mk: Array<[string, Record<string, number>]> = [
      ['candidate', metricBlock(0.035, candMdd, candCalmar)],
      ['B1', metricBlock(0.04, b1Mdd, 0.1)],
      ['B2', metricBlock(0.036, b2Mdd, b2Calmar)],
    ]
    for (const [strategy, metrics] of mk) {
      const runId = `${g}:v2_main:${variant}:${strategy}:${ts}`
      insertRun(db, { runId, group: g, segment: 'v2_main', variant, strategy, ts, start: '20160301', end: '20231229' })
      insertMetrics(db, runId, metrics)
    }
  }

  // 扩展段（只报告）
  for (const [strategy, metrics] of [
    ['candidate', metricBlock(0.0316287, 0.2278334, 0.1388237)],
    ['B1', metricBlock(0.022981, 0.4545004, 0.0505633)],
    ['B2', metricBlock(0.0315997, 0.2444696, 0.1292584)],
  ] as Array<[string, Record<string, number>]>) {
    const runId = `${g}:v2_ext:baseline:${strategy}:510300.SH`
    insertRun(db, { runId, group: g, segment: 'v2_ext', variant: 'baseline', strategy, start: '20090701', end: '20231229' })
    insertMetrics(db, runId, metrics)
  }

  // 判定（与实库 detail 格式一致，含 Unicode 负号与 bootstrap 区间）
  insertJudge(db, g, 'main5', 'v2_1_mdd_lt_B2_and_B1', true, '候选最大回撤 18.31%；B2 19.49%；B1 40.15%（要求候选同时小于 B2 与 B1）')
  insertJudge(db, g, 'main5', 'v2_2_calmar_gt_B2', true, '候选 Calmar 0.190；B2 0.185（要求候选严格高于 B2）')
  insertJudge(db, g, 'main5', 'v2_3_sensitivity_robust', true, '敏感性 10 项中不满足「MDD < 同窗 B2 且 Calmar > 同窗 B2」的有 1 项（最多允许 1 项）：buffer_0')
  insertJudge(
    db,
    g,
    'main5',
    'v2_4_bootstrap',
    true,
    '年化差（候选−B2）90% CI [−0.93pp, +0.73pp]，要求下界 ≥ −1.00pp：满足；回撤差（候选−B2）90% CI [−5.07pp, −0.24pp]，要求上界 < 0：满足',
  )
  insertJudge(db, g, 'main5', 'v2_5_ticker_switch', true, '510050.SH 与 510880.SH 均满足')
  insertJudge(db, g, 'main5', 'v2_battery_passed', true, 'v2 电池五条判定全部满足：通过；可执行层候选进入向前纸面跟踪期（24 个月）')
}

function seedV1(db: Database.Database): void {
  const g = V1_GROUP
  const ins = (strategy: string, variant: string, start: string, end: string, inSample: number, metrics: Record<string, number>) => {
    const runId = `${g}:main5:${variant}:${strategy}`
    insertRun(db, { runId, group: g, segment: 'main5', variant, strategy, start, end, spec: 'factor-spec-v1', inSample, createdAt: '2026-12-21 20:57:24' })
    insertMetrics(db, runId, metrics)
    return runId
  }
  // 样本内 baseline
  const mainIn = ins('main', 'baseline', '20160301', '20231229', 1, metricBlock(0.0302, 0.1891, 0.1595, { sharpe: 0.099, monthlyWinRate: 0.5851, avgPosition: 0.4864, annualTurnover: 0.3643, costDrag: 0.0007 }))
  const b1In = ins('B1', 'baseline', '20160301', '20231229', 1, metricBlock(0.0397, 0.4015, 0.0989))
  const b2In = ins('B2', 'baseline', '20160301', '20231229', 1, metricBlock(0.036, 0.1949, 0.1845))
  const b3In = ins('B3', 'baseline', '20160301', '20231229', 1, metricBlock(0.034, 0.3021, 0.1125))
  // 样本外 oos
  const mainOut = ins('main', 'oos', '20240102', '20261130', 0, metricBlock(0.0425, 0.1013, 0.4198))
  ins('B1', 'oos', '20240102', '20261130', 0, metricBlock(0.0892, 0.2224, 0.4014))
  const b2Out = ins('B2', 'oos', '20240102', '20261130', 0, metricBlock(0.0561, 0.1141, 0.4914))
  ins('B3', 'oos', '20240102', '20261130', 0, metricBlock(0.0344, 0.1625, 0.2119))
  // 月度收益：样本内 2023-11/2023-12 + 样本外 2024-01/2024-02 连成一条
  for (const [rid, vals] of [
    [mainIn, [['2023-11', 0.01], ['2023-12', 0.02]]],
    [b1In, [['2023-11', 0.02], ['2023-12', -0.01]]],
    [b2In, [['2023-11', 0.015], ['2023-12', 0.005]]],
    [b3In, [['2023-11', 0.005], ['2023-12', 0.01]]],
    [mainOut, [['2024-01', 0.03], ['2024-02', -0.01]]],
    [b2Out, [['2024-01', 0.02], ['2024-02', 0.01]]],
  ] as Array<[string, Array<[string, number]>]>) {
    insertMonthly(db, rid, vals)
  }

  // 敏感性 11 项：仅 window_60m_1250d 满足
  const sensIds = ['window_60m_1250d', 'thresholds_0.4_1.2', 'thresholds_0.6_1.8', 'pit_k3', 'pit_k5', 'standardization_table', 'execution_open', 'cost_0.05pct', 'ma_five_below', 'dividend_0', 'dividend_3pct']
  for (const id of sensIds) {
    const pass = id === 'window_60m_1250d'
    for (const strategy of ['main', 'B2']) {
      const isMain = strategy === 'main'
      const m = isMain
        ? metricBlock(0.03, pass ? 0.1713 : 0.1891, pass ? 0.06 : 0.1595)
        : metricBlock(0.036, 0.1949, pass ? 0.053 : 0.1845)
      const variant = id
      const runId = `${g}:main5:${variant}:${strategy}`
      insertRun(db, { runId, group: g, segment: 'main5', variant, strategy, start: '20160301', end: '20231229', spec: 'factor-spec-v1' })
      insertMetrics(db, runId, m)
    }
  }

  // 逐因子删除 5 项（与 B2 回撤 19.49% 比）
  for (const [factor, mdd, pass] of [
    ['erp', 0.1891, true],
    ['bond_yield_10y_trend', 0.2015, false],
    ['pmi', 0.1767, true],
    ['ppi_yoy', 0.1941, true],
    ['margin_sentiment', 0.2204, false],
  ] as Array<[string, number, boolean]>) {
    const runId = `${g}:main5:loo:${factor}:main`
    insertRun(db, { runId, group: g, segment: 'main5', variant: `loo:${factor}`, strategy: 'main', start: '20160301', end: '20231229', spec: 'factor-spec-v1' })
    insertMetrics(db, runId, metricBlock(pass ? 0.028 : 0.022, mdd, pass ? 0.14 : 0.1))
  }

  insertJudge(db, g, 'main5', '1_mdd_lt_B2_and_B1', true, '主策略最大回撤 18.91%；B2 19.49%；B1 40.15%')
  insertJudge(db, g, 'main5', '2_calmar_gt_B2', false, '主策略 Calmar 0.160；B2 0.185')
  insertJudge(
    db,
    g,
    'main5',
    '3_sensitivity_robust',
    false,
    '敏感性 11 项中未同时满足第 1、2 条的有 10 项（最多允许 1 项）：thresholds_0.4_1.2、...；权重扰动 3/200 满足（要求 ≥ 190）',
  )
  insertJudge(db, g, 'main5', '4_leave_one_out_mdd_lt_B2', false, '去掉 erp: MDD 18.91% < B2 19.49%；去掉 margin_sentiment: MDD 22.04% ≥ B2 19.49%')
  insertJudge(db, g, 'main5', '5_out_of_sample', false, '样本外 20240102~20261130：最大回撤 10.13% vs B2 11.41%；Calmar 0.420 vs B2 0.491')
  insertJudge(db, g, 'main5', 'verdict_main_passed', false, '主回测段未全部满足五条判定：未通过，面板只展示各因子与综合分，不给建议仓位。')
}

test('空库：v2 与 v1 均未运行（criteria 五条 ○、无指标/曲线）', () => {
  const db = memoryDb()
  ensurePhase2Schema(db)
  const page = loadBacktestPage(db, new Date('2026-12-22T10:00:00'))
  assert.match(page.generatedAt, /^2026-12-22 10:00:00$/)
  assert.equal(page.v2.found, false)
  assert.equal(page.v2.groupId, null)
  assert.equal(page.v2.criteria.length, 5)
  assert.ok(page.v2.criteria.every((c) => c.passed === null && c.detail === ''))
  assert.equal(page.v2.metrics, null)
  assert.equal(page.v2.curve, null)
  assert.equal(page.v2.bootstrap, null)
  assert.deepEqual(page.v2.sensitivity, [])
  assert.deepEqual(page.v2.tickerSwitch, [])
  assert.equal(page.v1.found, false)
  assert.equal(page.v1.criteria.length, 5)
  assert.equal(page.v1.verdictPassed, null)
  assert.equal(page.v1.metrics, null)
  assert.equal(page.v1.curve, null)
  assert.equal(page.v1.weightPerturb, null)
})

test('v2 电池组：判定五条 + 指标 + 月末净值/回撤链 + 10 项敏感性 + bootstrap 区间/余量 + 换标的 + 扩展段', () => {
  const db = memoryDb()
  ensurePhase2Schema(db)
  seedV2(db)
  const v2 = loadV2Backtest(db)
  assert.equal(v2.found, true)
  assert.equal(v2.groupId, V2_GROUP)
  assert.equal(v2.windowStart, '2016-03-01')
  assert.equal(v2.windowEnd, '2023-12-29')
  assert.equal(v2.tsCode, '510300.SH')
  assert.equal(v2.passed, true)
  assert.equal(v2.passedCount, 5)
  assert.equal(v2.total, 5)
  assert.match(v2.verdictNote ?? '', /通过/)
  assert.deepEqual(
    v2.criteria.map((c) => c.criterion),
    [...V2_CRITERION_ORDER],
  )
  assert.ok(v2.criteria.every((c) => c.passed === true))
  assert.match(v2.criteria[0].label, /主段回撤/)

  assert.ok(v2.metrics)
  assert.ok(Math.abs((v2.metrics!.candidate.annReturn as number) - 0.0348636334) < 1e-10)
  assert.ok(Math.abs((v2.metrics!.B2.mdd as number) - 0.19485025) < 1e-10)
  assert.equal(v2.metrics!.B1.annualTurnover, 0.44)

  // 曲线：月末复利净值 + 相对历史最高（含起点 1）的月末回撤
  assert.ok(v2.curve)
  assert.deepEqual(v2.curve!.months, ['2016-03', '2016-04', '2016-05'])
  assert.deepEqual(
    v2.curve!.series.map((s) => s.role),
    ['candidate', 'B1', 'B2', 'B3'],
  )
  const cand = v2.curve!.series[0]
  assert.deepEqual(cand.nav.map((x) => Number((x as number).toFixed(6))), [1.05, 0.945, 1.0017])
  assert.deepEqual(cand.dd.map((x) => Number((x as number).toFixed(6))), [0, -0.1, -0.046])
  assert.equal(v2.curve!.series[1].label, 'B1 买入持有')
  assert.equal(v2.curve!.series[2].label, 'B2 固定五成')
  assert.equal(v2.curve!.series[3].label, 'B3 均线择时')

  // 敏感性：10 项顺序与 rank，buffer_0 不满足
  assert.equal(v2.sensitivity.length, 10)
  assert.deepEqual(
    v2.sensitivity.map((s) => s.rank),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  )
  const failed = v2.sensitivity.filter((s) => !s.passed)
  assert.deepEqual(
    failed.map((s) => s.id),
    ['buffer_0'],
  )
  assert.equal(v2.sensitivity[0].label, 'MA 窗口 150')

  // bootstrap：区间自 judgement detail 解析（pp → 小数），点估计为候选 − B2
  assert.ok(v2.bootstrap)
  const b = v2.bootstrap!
  assert.ok(Math.abs((b.annLow as number) - -0.0093) < 1e-12)
  assert.ok(Math.abs((b.annHigh as number) - 0.0073) < 1e-12)
  assert.ok(Math.abs((b.mddLow as number) - -0.0507) < 1e-12)
  assert.ok(Math.abs((b.mddHigh as number) - -0.0024) < 1e-12)
  assert.equal(b.annThreshold, -0.01)
  assert.equal(b.mddThreshold, 0)
  assert.ok(Math.abs((b.pointAnnDiff as number) - (0.0348636334 - 0.0359546414)) < 1e-12)
  assert.ok(Math.abs((b.pointMddDiff as number) - (0.18313648 - 0.19485025)) < 1e-12)
  assert.equal((b.annMargin as number).toFixed(4), '0.0007')
  assert.equal(((b.annMargin as number) * 100).toFixed(2), '0.07')

  // 换标的与扩展段
  assert.deepEqual(
    v2.tickerSwitch.map((t) => t.tsCode),
    ['510050.SH', '510880.SH'],
  )
  assert.equal(v2.tickerSwitch[0].label, '510050 上证 50')
  assert.equal(v2.tickerSwitch[1].label, '510880 红利')
  assert.ok(v2.tickerSwitch.every((t) => t.passed))
  assert.ok(v2.extended)
  assert.equal(v2.extendedWindow, '2009-07 ~ 2023-12')
  assert.equal(v2.extended!.candidate.annReturn, 0.0316287)
  assert.equal(v2.extended!.B2.mdd, 0.2444696)
})

test('v2 电池未通过：passed=false、passedCount 计实际通过条数', () => {
  const db = memoryDb()
  ensurePhase2Schema(db)
  seedV2(db)
  db.prepare(`UPDATE backtest_judgement SET passed = 0 WHERE group_id = ? AND criterion IN ('v2_2_calmar_gt_B2', 'v2_3_sensitivity_robust', 'v2_battery_passed')`).run(V2_GROUP)
  const v2 = loadV2Backtest(db)
  assert.equal(v2.found, true)
  assert.equal(v2.passed, false)
  assert.equal(v2.passedCount, 3)
  assert.equal(v2.criteria.find((c) => c.criterion === 'v2_2_calmar_gt_B2')?.passed, false)
})

test('v1 正式回测组：判定 1/5 + 样本内外指标 + 连续曲线（oosStartMonth）+ 11 项敏感性 + 逐因子删除 + 权重扰动解析', () => {
  const db = memoryDb()
  ensurePhase2Schema(db)
  seedV1(db)
  const v1 = loadV1Backtest(db)
  assert.equal(v1.found, true)
  assert.equal(v1.groupId, V1_GROUP)
  assert.equal(v1.windowStart, '2016-03-01')
  assert.equal(v1.windowEnd, '2023-12-29')
  assert.equal(v1.oosStart, '2024-01-02')
  assert.equal(v1.oosEnd, '2026-11-30')
  assert.equal(v1.oosStartMonth, '2024-01')
  assert.equal(v1.verdictPassed, false)
  assert.equal(v1.passedCount, 1)
  assert.equal(v1.total, 5)
  assert.equal(v1.criteria.length, 5)
  assert.equal(v1.criteria[0].passed, true)
  assert.equal(v1.criteria[1].passed, false)
  assert.equal(v1.verdictNote, '主回测段未全部满足五条判定：未通过，面板只展示各因子与综合分，不给建议仓位。')

  assert.ok(v1.metrics)
  assert.equal(v1.metrics!.main.annReturn, 0.0302)
  assert.equal(v1.metrics!.B2.mdd, 0.1949)

  // 曲线：样本内 2023-11/12 + 样本外 2024-01/02 连成一条，净值续接
  assert.ok(v1.curve)
  assert.deepEqual(v1.curve!.months, ['2023-11', '2023-12', '2024-01', '2024-02'])
  assert.deepEqual(
    v1.curve!.series.map((s) => s.role),
    ['main', 'B1', 'B2', 'B3'],
  )
  const main = v1.curve!.series[0]
  const expected = [1.01, 1.01 * 1.02, 1.01 * 1.02 * 1.03, 1.01 * 1.02 * 1.03 * 0.99]
  main.nav.forEach((v, i) => assert.ok(Math.abs((v as number) - expected[i]) < 1e-10))
  assert.equal(main.label, 'v1 主策略')
  // 回撤：2024-02 相对峰值 1.01*1.02*1.03 下跌 1%
  assert.ok(Math.abs((main.dd[3] as number) - (0.99 - 1)) < 1e-10)
  // B1/B3 无样本外月度序列时，其 nav 在样本外月份保持不变（不凭空消失）
  assert.equal(v1.curve!.series[1].nav.length, 4)

  assert.ok(v1.oosMetrics)
  assert.equal(v1.oosMetrics!.main.mdd, 0.1013)
  assert.equal(v1.oosMetrics!.B2.calmar, 0.4914)

  assert.equal(v1.sensitivity.length, 11)
  const passedSens = v1.sensitivity.filter((s) => s.passed)
  assert.deepEqual(
    passedSens.map((s) => s.id),
    ['window_60m_1250d'],
  )
  assert.equal(v1.sensitivity[0].label, '分位窗口 60 个月 / 1,250 个观测')

  assert.deepEqual(
    v1.leaveOneOut.map((l) => l.removed),
    ['erp', 'bond_yield_10y_trend', 'pmi', 'ppi_yoy', 'margin_sentiment'],
  )
  assert.deepEqual(
    v1.leaveOneOut.map((l) => l.passed),
    [true, false, true, true, false],
  )
  assert.equal(v1.leaveOneOut[4].removedNameZh, '两融情绪（反向）')
  assert.ok(v1.leaveOneOut[4].mdd !== null && v1.leaveOneOut[4].mdd > 0.1949)

  assert.deepEqual(v1.weightPerturb, { passed: 3, runs: 200, required: 190 })
})

test('loadBacktestPage 汇总两组合并返回 generatedAt', () => {
  const db = memoryDb()
  ensurePhase2Schema(db)
  seedV2(db)
  seedV1(db)
  const page = loadBacktestPage(db, new Date('2026-12-22T09:05:07'))
  assert.equal(page.generatedAt, '2026-12-22 09:05:07')
  assert.equal(page.v2.found, true)
  assert.equal(page.v1.found, true)
})
