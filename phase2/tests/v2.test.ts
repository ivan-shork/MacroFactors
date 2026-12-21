/** factor-spec-v2：可执行层候选权重/成本、叠加、敏感性清单、bootstrap、判定推导与 --v2 守卫 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildV2Path,
  computeOverlayV2,
  monthEndFlagsForDays,
  simulateV2Candidate,
  v2BaselineParams,
  v2Guard,
  v2OverlayParams,
  v2ParamsHash,
  V2_SENSITIVITIES,
  V2_SPEC_VERSION,
  V2_MAIN_END,
  type V2Params,
} from '../v2-spec'
import { v2BlockBootstrap, buildQuarterBlocks, nearestRankIndex } from '../v2-bootstrap'
import { deriveV2Judgements } from '../v2-battery'
import { simulateB2, simulateClose, simulateOpen, type BacktestData, type Metrics } from '../backtest'

function mkAsset(ret: number[], gap?: number[], intra?: number[]) {
  return { tsCode: 'T', ret, gap: gap ?? new Array(ret.length).fill(0), intra: intra ?? new Array(ret.length).fill(0), source: ret.map(() => 'etf') }
}

function baseData(ret: number[], cash?: number[]): BacktestData {
  return { days: ret.map((_, i) => `D${i}`), asset: mkAsset(ret), cash: cash ?? new Array(ret.length).fill(0) }
}

function metrics(over: Partial<Metrics> = {}): Metrics {
  return {
    startDate: '20160301', endDate: '20231229', days: 1909, years: 7.82, totalReturn: 0.3, annReturn: 0.035, mdd: 0.18,
    calmar: 0.19, sharpe: 0.2, monthlyWinRate: 0.55, avgPosition: 0.45, annualTurnover: 0.4, costDrag: 0.001, ...over,
  }
}

test('v2 叠加（buffer）：收盘 < (1−buffer)×MA 触发、收盘 ≥ releaseLine×MA 解除、中间保持；预热期 false', () => {
  const days = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']
  const close: Record<string, number> = { '1': 100, '2': 100, '3': 100, '4': 90, '5': 94, '6': 99, '7': 101, '8': 103, '9': 104, '10': 105 }
  const st = computeOverlayV2(days, close, { maWindow: 3, triggerBuffer: 0.02, releaseLine: 1, overlayFactor: 0.8, mode: 'buffer', fiveBelowDays: 5 })
  // i=0,1 预热 false；i=3 收 90 < 0.98×均线(96.67)=94.73 触发；i=4 收 94：MA=94.67，触发线 92.77，解除线 94.67 → 94 介于之间保持触发；
  // i=5 收 99 ≥ MA=94.33 解除；之后保持解除
  assert.deepEqual(days.map((d) => (st[d] ? 1 : 0)), [0, 0, 0, 1, 1, 0, 0, 0, 0, 0])
  // release_line=1.02：收 94.5 时 MA=92.83，1.02×MA=94.69 → 94.5 < 94.69，保持触发
  const close2 = { ...close, '5': 94, '6': 94.5 }
  const st2 = computeOverlayV2(days, close2, { maWindow: 3, triggerBuffer: 0.02, releaseLine: 1.02, overlayFactor: 0.8, mode: 'buffer', fiveBelowDays: 5 })
  assert.equal(st2['5'], true)
  assert.equal(st2['6'], true)
  // 收 99 时 MA=(90+94.5+99)/3=94.5，1.02×MA=96.39 → 99 ≥ 96.39 解除
  const close3 = { ...close, '5': 94, '6': 99 }
  const st3 = computeOverlayV2(days, close3, { maWindow: 3, triggerBuffer: 0.02, releaseLine: 1.02, overlayFactor: 0.8, mode: 'buffer', fiveBelowDays: 5 })
  assert.equal(st3['6'], false)
})

test('v2 叠加（five_below）：连续 5 日收盘 < MA 触发、收盘 ≥ MA 解除', () => {
  const days = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10']
  const close: Record<string, number> = { d1: 100, d2: 100, d3: 99, d4: 98, d5: 97, d6: 96, d7: 95, d8: 99, d9: 100, d10: 99 }
  const st = computeOverlayV2(days, close, { maWindow: 3, triggerBuffer: 0.02, releaseLine: 1, overlayFactor: 0.8, mode: 'five_below', fiveBelowDays: 5 })
  // i=0,1 预热；i=2: 99 < MA(99.67) below=1；i=3: 98 < 99 below=2；i=4: 97 < 98.33 below=3；i=5: 96 < 97 below=4；i=6: 95 < 96 below=5 → 触发；i=7: 99 ≥ MA(96.67) 解除
  assert.deepEqual(days.map((d) => (st[d] ? 1 : 0)), [0, 0, 0, 0, 0, 0, 1, 0, 0, 0])
})

test('buildV2Path：sleeve 漂移公式、W[k]=sleeve[k]×叠加[k−2]、月末恢复 0.5、跳过日沿用权重', () => {
  const days = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5']
  const ret = [0, 0.10, 0.05, -0.10, 0.02, 0.01]
  const cash = [0, 0.001, 0.001, 0.001, 0.001, 0.001]
  const ov: Record<string, boolean> = { d0: true, d1: false, d2: false, d3: false, d4: false, d5: true }
  const p = v2BaselineParams()
  // monthEnd: d2 为月末
  const monthEnd = [false, false, true, false, false, false]
  const path = buildV2Path(days, ret, cash, ov, 0, 5, p, { monthEnd })
  const d = path.days
  // 首日：sleeve=0.5，k−2<0 → 叠加 false，W=0.5；日收益 0 → 漂移不变
  assert.equal(d[0].sleeveStart, 0.5)
  assert.equal(d[0].overlayOn, false)
  assert.equal(d[0].heldWeight, 0.5)
  assert.equal(d[0].sleeveDrift, 0.5)
  // 第 2 日（下标 1）：k−2=-1 → false；rA=0.10, rC=0.001, W=0.5
  const port1 = 0.5 * 0.1 + 0.5 * 0.001
  const drift1 = (0.5 * 1.1) / (1 + port1)
  assert.ok(Math.abs(d[1].heldWeight - 0.5) < 1e-12)
  assert.ok(Math.abs(d[1].sleeveDrift - drift1) < 1e-12)
  // 第 3 日（下标 2）：k−2=0 → overlay[d0]=true → W = sleeve×0.8；且 d2 为月末 → 漂移后 sleeve 恢复 0.5
  assert.ok(Math.abs(d[2].sleeveStart - drift1) < 1e-12)
  assert.equal(d[2].overlayOn, true)
  assert.equal(d[2].overlayFactor, 0.8)
  assert.ok(Math.abs(d[2].heldWeight - drift1 * 0.8) < 1e-12)
  assert.equal(d[2].monthEndReset, true)
  assert.ok(Math.abs(d[2].resetCost - Math.abs(0.5 - d[2].sleeveDrift) * p.cost_rate) < 1e-12)
  // 第 4 日（下标 3）：sleeve 起点回到 0.5；k−2=1 → overlay[d1]=false → W=0.5
  assert.equal(d[3].sleeveStart, 0.5)
  assert.equal(d[3].overlayOn, false)
  assert.ok(Math.abs(d[3].heldWeight - 0.5) < 1e-12)
  // 第 6 日（下标 5）：k−2=3 → overlay[d3]=false（d5 的 true 不能提前生效）
  assert.equal(d[5].overlayOn, false)
  // 跳过日：weight 沿用前值、sleeve 不漂移
  const skip = [false, false, false, false, false, true]
  const p2 = buildV2Path(days, ret, cash, ov, 0, 5, p, { monthEnd, skipDay: skip })
  assert.equal(p2.days[5].available, false)
  assert.equal(p2.days[5].heldWeight, p2.days[4].heldWeight)
  assert.equal(p2.days[5].sleeveStart, p2.days[4].sleeveDrift)
})

test('模拟候选：按日成本 |ΔW|（含漂移/叠加切换/月末恢复），与对权重路径用 simulateClose 一致；期初收一次', () => {
  const ret = [0, 0.02, -0.03, 0.01, 0.04, -0.02, 0.005, 0.015, -0.01, 0.02, 0.0, 0.03]
  const cash = ret.map(() => 0.0001)
  const data = baseData(ret, cash)
  const days = data.days
  // 每月 4 天，第 3/7/11 天为月末（简化）
  const monthEnd = days.map((_, i) => i === 3 || i === 7 || i === 11)
  const ov: Record<string, boolean> = {}
  // 第 4 天前开始触发（因 k−2 滞后，d4 时用 d2 的状态）
  ov['D2'] = true
  ov['D3'] = true
  ov['D6'] = true
  const p = v2BaselineParams()
  const run = simulateV2Candidate('candidate', data, 0, 11, ov, p, { monthEnd })
  const direct = simulateClose('candidate', data, 0, 11, run.path.weights, p.cost_rate)
  assert.deepEqual(run.result.eq, direct.eq)
  // 第 4 日（下标 4）：overlay[d2]=true → W = sleeve×0.8，第 5 日（下标 5）用 overlay[d3]=true；第 6 日（下标 6）用 overlay[d4] false
  assert.equal(run.path.days[4].overlayOn, true)
  assert.equal(run.path.days[5].overlayOn, true)
  assert.equal(run.path.days[6].overlayOn, false)
  // 期望权重：W[k] = sleeve_s[k] × (ov[k−2]?0.8:1)
  let sleeve = 0.5
  let prevW = 0
  let expectedEq = 1
  for (let k = 0; k < 12; k++) {
    const ovOn = k >= 2 && Boolean(ov[days[k - 2]])
    const f = ovOn ? 0.8 : 1
    const w = sleeve * f
    const dw = w - prevW
    const port = w * ret[k] + (1 - w) * cash[k]
    expectedEq *= 1 - p.cost_rate * Math.abs(dw)
    expectedEq *= 1 + port
    assert.ok(Math.abs(run.result.eq[k] - expectedEq) < 1e-12, `eq mismatch at ${k}`)
    const drift = (sleeve * (1 + ret[k])) / (1 + port)
    sleeve = monthEnd[k] ? 0.5 : drift
    prevW = w
  }
  // 成本拖累/换手按 Σ|ΔW| 计
  const sumDw = run.result.trades.reduce((a, t) => a + Math.abs(t.dw), 0)
  assert.ok(sumDw > 0.5) // 期初 0.5 + 漂移/切换
  assert.ok(run.result.metrics.avgPosition > 0.4 && run.result.metrics.avgPosition < 0.5)
})

test('开盘执行敏感性：simulateOpen 口径，叠加滞后 k−1', () => {
  const ret = [0, 0.02, 0.03, -0.01, 0.02]
  const gap = [0, 0.01, 0.005, -0.005, 0.0]
  const intra = [0, 0.0099, 0.0249, -0.005, 0.02]
  const data: BacktestData = { days: ret.map((_, i) => `D${i}`), asset: mkAsset(ret, gap, intra), cash: ret.map(() => 0) }
  const p = { ...v2BaselineParams(), execution: 'open' as const }
  const ov: Record<string, boolean> = { D0: true, D1: false }
  const run = simulateV2Candidate('candidate', data, 0, 4, ov, p)
  // k−1：下标 1 用 D0 true → W=sleeve×0.8；下标 2 用 D1 false
  assert.equal(run.path.days[1].overlayOn, true)
  assert.equal(run.path.days[2].overlayOn, false)
  const direct = simulateOpen('candidate', data, 0, 4, run.path.weights, p.cost_rate)
  assert.deepEqual(run.result.eq, direct.eq)
})

test('敏感性清单冻结为 10 项且取值与 §4.2 一致', () => {
  assert.deepEqual(
    V2_SENSITIVITIES.map((s) => s.id),
    ['ma_150', 'ma_250', 'buffer_0', 'buffer_4pct', 'release_102', 'factor_07', 'factor_09', 'execution_open', 'cost_005', 'ma_five_below'],
  )
  const base = v2BaselineParams()
  const apply = (id: string): V2Params => {
    const p = JSON.parse(JSON.stringify(base)) as V2Params
    const def = V2_SENSITIVITIES.find((s) => s.id === id)
    assert.ok(def)
    def!.apply(p)
    return p
  }
  assert.equal(apply('ma_150').ma_window, 150)
  assert.equal(apply('ma_250').ma_window, 250)
  assert.equal(apply('buffer_0').trigger_buffer, 0)
  assert.equal(apply('buffer_4pct').trigger_buffer, 0.04)
  assert.equal(apply('release_102').release_line, 1.02)
  assert.equal(apply('factor_07').overlay_factor, 0.7)
  assert.equal(apply('factor_09').overlay_factor, 0.9)
  assert.equal(apply('execution_open').execution, 'open')
  assert.equal(apply('cost_005').cost_rate, 0.0005)
  const fb = apply('ma_five_below')
  assert.equal(fb.ma_mode, 'five_below')
  assert.equal(fb.five_below_days, 5)
  // 每次只改一项：其他冻结字段保持
  assert.equal(apply('factor_07').ma_window, 200)
  assert.equal(apply('cost_005').overlay_factor, 0.8)
  assert.equal(base.spec_version, V2_SPEC_VERSION)
  assert.equal(v2OverlayParams(base).mode, 'buffer')
  // params_hash 随参数变化、同参数稳定
  assert.equal(v2ParamsHash(base), v2ParamsHash(v2BaselineParams()))
  assert.notEqual(v2ParamsHash(base), v2ParamsHash(apply('factor_07')))
})

test('bootstrap：季度块切分、最近秩 50/950、确定性种子与判定边界', () => {
  // 构造 2016Q1~2023Q4 每季 2 天 → 32 块
  const dates: string[] = []
  for (let y = 2016; y <= 2023; y++) {
    for (let q = 0; q < 4; q++) {
      const m = q * 3 + 1
      dates.push(`${y}${String(m).padStart(2, '0')}15`)
      dates.push(`${y}${String(m + 1).padStart(2, '0')}15`)
    }
  }
  const blocks = buildQuarterBlocks(dates)
  assert.equal(blocks.length, 32)
  assert.equal(blocks[0].length, 2)
  assert.equal(nearestRankIndex(1000, 0.05), 50)
  assert.equal(nearestRankIndex(1000, 0.95), 950)
  // 候选恒定略高收益 → 年化差为正、同种子确定性
  const cEq: number[] = []
  const bEq: number[] = []
  let c = 1
  let b = 1
  for (let i = 0; i < dates.length; i++) {
    c *= 1.001
    b *= 1.0005
    cEq.push(c)
    bEq.push(b)
  }
  const r1 = v2BlockBootstrap(dates, cEq, 1, bEq, 1)
  assert.equal(r1.method.runs, 1000)
  assert.equal(r1.method.seed, 20261221)
  assert.equal(r1.method.blocks, 32)
  assert.deepEqual(r1.method.ciRanks, [50, 950])
  assert.ok(r1.point.annDiff > 0)
  assert.ok(r1.ci.annLow > 0 && r1.ci.mddLow <= 0)
  const r2 = v2BlockBootstrap(dates, cEq, 1, bEq, 1)
  assert.deepEqual(r2, r1)
})

test('判定推导：全部满足才通过；Calmar 无定义 fail-closed；敏感性允许 1 项失败；bootstrap 双条件；换标的两只都要过', () => {
  const goodMain = { candidate: metrics({ mdd: 0.17, calmar: 0.2 }), B1: metrics({ mdd: 0.3 }), B2: metrics({ mdd: 0.18, calmar: 0.19 }) }
  const goodSens = V2_SENSITIVITIES.map((s) => ({ id: s.id, candidate: metrics({ mdd: 0.17, calmar: 0.2 }), b2: metrics({ mdd: 0.18, calmar: 0.19 }) }))
  const goodBoot = { ci: { annLow: -0.005, annHigh: 0.02, mddLow: -0.02, mddHigh: -0.001 }, point: { annDiff: 0.001, mddDiff: -0.01 } }
  const goodTickers = [
    { tsCode: '510050.SH', candidate: metrics({ mdd: 0.17, calmar: 0.2 }), B1: metrics({ mdd: 0.3 }), B2: metrics({ mdd: 0.18, calmar: 0.19 }) },
    { tsCode: '510880.SH', candidate: metrics({ mdd: 0.15, calmar: 0.18 }), B1: metrics({ mdd: 0.25 }), B2: metrics({ mdd: 0.16, calmar: 0.17 }) },
  ]
  const all = deriveV2Judgements({ main: goodMain, sensitivity: goodSens, bootstrap: goodBoot, tickers: goodTickers })
  assert.deepEqual(
    all.map((j) => [j.criterion, j.passed]),
    [
      ['v2_1_mdd_lt_B2_and_B1', true],
      ['v2_2_calmar_gt_B2', true],
      ['v2_3_sensitivity_robust', true],
      ['v2_4_bootstrap', true],
      ['v2_5_ticker_switch', true],
      ['v2_battery_passed', true],
    ],
  )

  // ① 回撤不低于 B1 → 失败
  const fail1 = deriveV2Judgements({ main: { ...goodMain, candidate: metrics({ mdd: 0.17, calmar: 0.2 }), B1: metrics({ mdd: 0.16 }) }, sensitivity: goodSens, bootstrap: goodBoot, tickers: goodTickers })
  assert.equal(fail1.find((j) => j.criterion === 'v2_1_mdd_lt_B2_and_B1')?.passed, false)
  // ② Calmar 无定义 → fail-closed
  const fail2 = deriveV2Judgements({ main: { ...goodMain, candidate: metrics({ mdd: 0, calmar: null }) }, sensitivity: goodSens, bootstrap: goodBoot, tickers: goodTickers })
  assert.equal(fail2.find((j) => j.criterion === 'v2_2_calmar_gt_B2')?.passed, false)
  // ③ 2 项敏感性失败 → 不通过；1 项失败 → 通过
  const sens1 = goodSens.map((s, i) => (i < 1 ? { ...s, candidate: metrics({ mdd: 0.19, calmar: 0.15 }) } : s))
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: sens1, bootstrap: goodBoot, tickers: goodTickers }).find((j) => j.criterion === 'v2_3_sensitivity_robust')?.passed, true)
  const sens2 = goodSens.map((s, i) => (i < 2 ? { ...s, candidate: metrics({ mdd: 0.19, calmar: 0.15 }) } : s))
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: sens2, bootstrap: goodBoot, tickers: goodTickers }).find((j) => j.criterion === 'v2_3_sensitivity_robust')?.passed, false)
  // ④ 回撤差 CI 上界 >= 0 或年化差下界 < -1.0pp → 不通过
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: goodSens, bootstrap: { ...goodBoot, ci: { ...goodBoot.ci, mddHigh: 0 } }, tickers: goodTickers }).find((j) => j.criterion === 'v2_4_bootstrap')?.passed, false)
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: goodSens, bootstrap: { ...goodBoot, ci: { ...goodBoot.ci, annLow: -0.0101 } }, tickers: goodTickers }).find((j) => j.criterion === 'v2_4_bootstrap')?.passed, false)
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: goodSens, bootstrap: { ...goodBoot, ci: { ...goodBoot.ci, annLow: -0.01 } }, tickers: goodTickers }).find((j) => j.criterion === 'v2_4_bootstrap')?.passed, true)
  // ⑤ 一只换标的不过 → 不通过
  const badTicks = goodTickers.map((t, i) => (i === 1 ? { ...t, candidate: metrics({ mdd: 0.17, calmar: 0.1 }) } : t))
  assert.equal(deriveV2Judgements({ main: goodMain, sensitivity: goodSens, bootstrap: goodBoot, tickers: badTicks }).find((j) => j.criterion === 'v2_5_ticker_switch')?.passed, false)
  // 汇总：任一不过 → v2_battery_passed=false
  const anyFail = deriveV2Judgements({ main: goodMain, sensitivity: sens2, bootstrap: goodBoot, tickers: goodTickers })
  assert.equal(anyFail.find((j) => j.criterion === 'v2_battery_passed')?.passed, false)
  assert.ok(anyFail.find((j) => j.criterion === 'v2_battery_passed')?.detail.includes('退回纯固定五成'))
})

test('--v2 守卫：只允许 --sample=in 且截止日不晚于 2023-12-29', () => {
  assert.doesNotThrow(() => v2Guard('in', true))
  assert.doesNotThrow(() => v2Guard('in', true, V2_MAIN_END))
  assert.doesNotThrow(() => v2Guard('in', false))
  assert.doesNotThrow(() => v2Guard('formal', false))
  assert.throws(() => v2Guard('out', true), /禁止 --v2 与 --sample=out 同用/)
  assert.throws(() => v2Guard('formal', true), /禁止 --v2 与 --sample=formal 同用/)
  assert.throws(() => v2Guard('in', true, '20240102'), /不得晚于 2023-12-29/)
  assert.throws(() => v2Guard('in', true, '20261231'), /不得晚于 2023-12-29/)
})

test('monthEndFlagsForDays：按完整交易日历标出当月最后一个交易日', () => {
  const fullCal = ['20260128', '20260129', '20260130', '20260202', '20260203']
  const days = ['20260129', '20260130', '20260202']
  assert.deepEqual(monthEndFlagsForDays(days, fullCal), [false, true, false])
})

test('B2 对照保持 v1 口径（simulateB2）且候选不依赖因子层', () => {
  const ret = [0, 0.01, -0.02, 0.015, 0.005, -0.01, 0.02, 0.0]
  const data = baseData(ret, ret.map(() => 0.0001))
  const b2 = simulateB2('B2', data, 0, 7, 0.001)
  assert.equal(b2.metrics.startDate, 'D0')
  assert.ok(b2.metrics.avgPosition > 0.45 && b2.metrics.avgPosition < 0.55)
  // 候选参数结构不含因子字段（宏观不进可执行层）
  const keys = Object.keys(v2BaselineParams())
  assert.ok(!keys.some((k) => /factor|percentile|score|grade|z_|m_|s_/.test(k) && k !== 'overlay_factor'))
})
