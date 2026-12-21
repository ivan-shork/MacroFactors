/** 回测引擎：收盘/开盘执行、成本、B2 漂移与月末恢复、T+1 权重时序、现金腿 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { b3WeightByDay, mainWeightByDay, simulateB2, simulateClose, simulateOpen, type BacktestData } from '../backtest'
import { buildCashLeg } from '../etf'
import { baselineParams, type RunParams } from '../spec'
import type { SignalRow } from '../signals'

function asset(ret: number[], gap?: number[], intra?: number[]) {
  return { tsCode: 'T', ret, gap: gap ?? new Array(ret.length).fill(0), intra: intra ?? new Array(ret.length).fill(0), source: ret.map(() => 'etf') }
}
function data(days: string[], ret: number[], gap?: number[], intra?: number[], cash?: number[]): BacktestData {
  return { days, asset: asset(ret, gap, intra), cash: cash ?? new Array(days.length).fill(0) }
}
const near = (a: number, b: number, eps = 1e-12): boolean => Math.abs(a - b) <= eps

test('simulateClose：建仓成本先扣、权重变动按 |Δw| 计成本、净值/回撤/换手/成本拖累', () => {
  const days = ['D0', 'D1', 'D2', 'D3', 'D4']
  const d = data(days, [0, 0.1, -0.05, 0.02, 0.0])
  const W = [1, 1, 0.5, 0.5] // days[1..4] 持有
  const res = simulateClose('main', d, 1, 4, W, 0.01)
  const e0 = 0.99 * 1.1 // 首日建仓成本 1% × 1，再吃 +10%
  const e1 = e0 * 0.95
  const e2 = e1 * (1 - 0.01 * 0.5) * (1 + 0.5 * 0.02)
  const e3 = e2
  assert.ok(near(res.eq[0], e0))
  assert.ok(near(res.eq[1], e1))
  assert.ok(near(res.eq[2], e2))
  assert.ok(near(res.eq[3], e3))
  assert.deepEqual(res.trades.map((t) => [+t.dw.toFixed(6)]), [[1], [-0.5]])
  assert.ok(near(res.metrics.totalReturn, e3 - 1))
  assert.ok(near(res.metrics.mdd, 1 - e1 / e0)) // 峰值 e0，回撤最大在 e1（较峰值 −5%）
  assert.equal(res.dates.length, 4)
  assert.deepEqual(res.dates, ['D1', 'D2', 'D3', 'D4'])
  // 年换手 = Σ|Δw| / 2 / 年数；成本拖累 = Σ|Δw| × 成本率 / 年数
  const years = 4 / 244
  assert.ok(near(res.metrics.annualTurnover, 1.5 / 2 / years))
  assert.ok(near(res.metrics.costDrag, 1.5 * 0.01 / years))
  assert.ok(near(res.metrics.avgPosition, (1 + 1 + 0.5 + 0.5) / 4))
})

test('simulateOpen：开盘成交，隔夜段按前一日权重吃 gap、开盘扣成本、日内按新权重吃 intra', () => {
  const days = ['D0', 'D1', 'D2', 'D3', 'D4']
  const d = data(days, [], [0, 0.02, -0.01, 0.01, 0], [0, 0.05, 0.03, 0.01, 0])
  const W = [1, 1, 0.5, 0.5]
  const res = simulateOpen('main', d, 1, 4, W, 0.01)
  // j=0 (k=1)：wGap=0，开盘买入 dw=1 → 成本 1%，日内 1.05
  const e0 = 1 * 0.99 * 1.05
  // j=1 (k=2)：隔夜仍 100% 吃 gap[2]=−1%，无调仓，日内 3%
  const e1 = e0 * 0.99 * 1.03
  // j=2 (k=3)：隔夜 100% 吃 gap[3]=+1%；开盘减到 50% 成本 0.5%；日内 0.5×1%
  const e2 = e1 * 1.01 * (1 - 0.005) * 1.005
  const e3 = e2
  assert.ok(near(res.eq[0], e0))
  assert.ok(near(res.eq[1], e1))
  assert.ok(near(res.eq[2], e2))
  assert.ok(near(res.eq[3], e3))
  assert.deepEqual(res.trades.map((t) => +t.dw.toFixed(6)), [1, -0.5])
})

test('simulateB2：固定五成，权重随行情漂移，每月最后一个交易日收盘恢复到 50%（含成本）', () => {
  const days = ['20240129', '20240130', '20240131', '20240201', '20240202', '20240205']
  const d = data(days, [0, 0.1, 0, 0, 0, 0])
  const res = simulateB2('B2', d, 1, 5, 0.01)
  const e0 = (1 - 0.01 * 0.5) * 1.05 // 期初 50% 成本 + 吃 +10%×0.5
  const wDrift = (0.5 * 1.1) / 1.05 // 漂移到 0.52381
  const e1 = e0 * (1 - 0.01 * Math.abs(0.5 - wDrift)) // 0131 月末恢复 50%
  assert.ok(near(res.eq[0], e0))
  assert.ok(near(res.eq[1], e1))
  assert.ok(near(res.eq[4], e1))
  // 月末恢复的换手：0.5（期初）+ |0.5−wDrift|
  assert.ok(Math.abs(res.trades[0].dw - 0.5) < 1e-12)
  assert.ok(near(res.trades[1].dw, 0.5 - wDrift))
  assert.deepEqual(res.weightsHeld.slice(0, 2), [0.5, wDrift])
  assert.equal(res.weightsHeld[2], 0.5)
})

test('mainWeightByDay：T 日决策、T+1 收盘调仓 → 权重从 T+2 起生效；开盘执行从 T+1 开盘起生效；风控状态同样滞后', () => {
  const days = Array.from({ length: 9 }, (_, i) => `D${i}`)
  const mkRow = (asofDate: string, gradePosition: number): SignalRow => ({
    asofDate, strategy: 'main5', nAvailable: 5, factorStatus: {}, factorPercentile: {}, factorDataDate: {},
    score: 60, m: 50, s: 12.9, z: 0.78, grade: 4, gradePosition, overlayState: false, overlayFactor: 1, carryUsed: false,
    finalPosition: gradePosition, dataCutoff: null, reason: '',
  })
  const rows = [mkRow('D2', 0.7), mkRow('D5', 0.5)]
  const params: RunParams = baselineParams('main5')
  const ov: Record<string, boolean> = { D4: true }
  const closeW = mainWeightByDay(days, rows, ov, params, 'close')
  // 决策 D2 生效于 k≥4（refIdx=k−2）；D5 生效于 k≥7；风控状态 D4=true 在 k=6 生效（×0.8）
  assert.deepEqual(closeW.map((x) => +x.toFixed(4)), [0, 0, 0, 0, 0.7, 0.7, 0.56, 0.5, 0.5])
  const openW = mainWeightByDay(days, rows, ov, params, 'open')
  // 开盘执行：决策 D2 生效于 k≥3（refIdx=k−1）；风控 D4 在 k=5 生效
  assert.deepEqual(openW.map((x) => +x.toFixed(4)), [0, 0, 0, 0.7, 0.7, 0.56, 0.5, 0.5, 0.5])
  // 关闭叠加（A1）
  const p2 = baselineParams('main5')
  p2.overlay.enabled = false
  assert.deepEqual(mainWeightByDay(days, rows, ov, p2, 'close').map((x) => +x.toFixed(4)), [0, 0, 0, 0, 0.7, 0.7, 0.7, 0.5, 0.5])
})

test('b3WeightByDay：触发态（收盘 < 0.98×均线）空仓、其余满仓，同样 T+1 生效', () => {
  const days = ['D0', 'D1', 'D2', 'D3', 'D4']
  const ov = { D0: false, D1: true, D2: true, D3: false, D4: false }
  assert.deepEqual(b3WeightByDay(days, ov), [1, 1, 1, 0, 0]) // k=2 用 D0=false→1；k=3 用 D1=true→0；k=4 用 D2=true→0
})

test('现金腿：按自然日计提，y_1y 取不晚于前一交易日的最近一条，年化 ÷ 365', () => {
  const days = ['20240105', '20240108', '20240109']
  const cash = buildCashLeg(days, ['20240105'], [2.0])
  assert.equal(cash[0], 0)
  assert.ok(near(cash[1], (2.0 / 100 / 365) * 3)) // 周五 → 周一 3 个自然日
  assert.ok(near(cash[2], 2.0 / 100 / 365))
})
