/**
 * 回测引擎（factor-spec-v1 §6）：
 * - 信号 T 日收盘后生成，T+1 收盘调仓（主口径）；执行价 T+1 开盘为敏感性。
 *   日权重索引（交易日下标 k，权重 W[k] 为第 k 个交易日全天持有）：
 *   · 收盘执行：W[k] = 基础仓位(最近一个 ≤ k−2 的决策日) × 风控乘数(该日 k−2 收盘判定的叠加状态)；
 *   · 开盘执行：W[k] = 基础仓位(最近一个 ≤ k−1 的决策日) × 风控乘数(该日 k−1 收盘判定的叠加状态)（在 k 日开盘成交）。
 * - 成本：单边 costRate × |仓位变动|，只计 ETF 腿；建仓时从初始净值扣一次。
 * - 主策略与对照（B1 买入持有、B2 固定五成每月末恢复、B3 200 日均线择时、A1 去掉风控、A2 两融同向、A3 代理脉冲扩展）
 *   共用同一套净值计算与指标口径。
 * - 指标：最大回撤、Calmar＝年化÷|最大回撤|；年化收益、Sharpe（无风险取现金腿）、月胜率、平均仓位、年换手、成本拖累、分年度收益。
 * - 设计参数：244 交易日/年（见 spec.ts），月胜率＝月收益为正的月份占比，年换手＝Σ|Δ仓位| ÷ 2 ÷ 年数（单边）。
 */
import { GRADE_POSITIONS, TRADING_DAYS_PER_YEAR, type RunParams } from './spec'
import type { SignalRow } from './signals'
import { lowerBound, upperBound } from './calendar'
import type { AssetSeries } from './etf'

export interface FixedWindow {
  label: string
  from: string
  to: string
}

/** 分段表现用的固定日期（§6.4） */
export const FIXED_WINDOWS: FixedWindow[] = [
  { label: '2018 年熊市', from: '20180124', to: '20190103' },
  { label: '2020 年疫情冲击', from: '20200203', to: '20200323' },
  { label: '2021–2024 年调整', from: '20210218', to: '20240205' },
  { label: '2024 年 9 月底部反弹', from: '20240918', to: '20241008' },
]

export interface Trade {
  date: string
  dw: number
}

export interface Metrics {
  startDate: string
  endDate: string
  days: number
  years: number
  totalReturn: number
  annReturn: number
  mdd: number
  calmar: number | null
  sharpe: number | null
  monthlyWinRate: number | null
  avgPosition: number
  annualTurnover: number
  costDrag: number
}

export interface StrategyResult {
  strategy: string
  dates: string[]
  eq: number[]
  /** 起始净值（含建仓成本） */
  eqBase: number
  weightsHeld: number[]
  trades: Trade[]
  metrics: Metrics
  monthly: Array<{ month: string; ret: number }>
  yearly: Array<{ year: string; ret: number }>
  windowReturns: Array<{ label: string; from: string; to: string; ret: number }>
}

export interface BacktestData {
  days: string[]
  asset: AssetSeries
  cash: number[]
}

function indexOfDay(days: string[], d: string): number {
  const i = lowerBound(days, d)
  return i < days.length && days[i] === d ? i : -1
}

/** 给定决策行与风控叠加状态，算出窗口内每个交易日的持有权重 */
export function scheduleMainWeights(
  days: string[],
  rows: SignalRow[],
  overlayState: Record<string, boolean>,
  params: RunParams,
  mode: 'close' | 'open',
): { startIdx: number; endIdx: number; W: number[] } {
  if (rows.length === 0) return { startIdx: 0, endIdx: -1, W: [] }
  const endDate = params.decisionEndDate && params.decisionEndDate < (params.endDate ?? '99999999') ? params.decisionEndDate : (params.endDate ?? '99999999')
  const firstDecisionIdx = indexOfDay(days, rows[0].asofDate)
  if (firstDecisionIdx < 0) return { startIdx: 0, endIdx: -1, W: [] }
  const startIdx = firstDecisionIdx + 1 // T+1 执行
  const endIdx = upperBound(days, endDate) - 1
  if (startIdx > endIdx) return { startIdx, endIdx, W: [] }
  const decIdx = rows.map((r) => indexOfDay(days, r.asofDate))
  const N = endIdx - startIdx + 1
  const W: number[] = new Array(N).fill(0)
  const ovOn = params.overlay.enabled
  const ovFactor = params.overlay.factor
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    const lag = mode === 'open' ? 1 : 2 // 该日权重依据的决策日/叠加状态下标 = k − lag
    const refIdx = k - lag
    let di = -1
    for (let i = decIdx.length - 1; i >= 0; i--) {
      if (decIdx[i] >= 0 && decIdx[i] <= refIdx) {
        di = i
        break
      }
    }
    const base = di >= 0 ? (rows[di].gradePosition ?? 0) : 0
    const ovState = refIdx >= 0 ? Boolean(overlayState[days[refIdx]]) : false
    W[j] = base * (ovOn && ovState ? ovFactor : 1)
  }
  return { startIdx, endIdx, W }
}

export function scheduleB3Weights(days: string[], startIdx: number, endIdx: number, overlayState: Record<string, boolean>): number[] {
  const N = endIdx - startIdx + 1
  const W: number[] = new Array(N).fill(0)
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    const refIdx = k - 2
    W[j] = refIdx >= 0 && overlayState[days[refIdx]] ? 0 : 1
  }
  return W
}

function finalize(
  strategy: string,
  days: string[],
  startIdx: number,
  endIdx: number,
  eqBase: number,
  eq: number[],
  weightsHeld: number[],
  trades: Trade[],
  cash: number[],
): StrategyResult {
  const dates = days.slice(startIdx, endIdx + 1)
  const N = dates.length
  const years = N / TRADING_DAYS_PER_YEAR
  const rets: number[] = new Array(N)
  const excess: number[] = new Array(N)
  let prev = eqBase
  for (let j = 0; j < N; j++) {
    rets[j] = eq[j] / prev - 1
    excess[j] = rets[j] - (cash[startIdx + j] ?? 0)
    prev = eq[j]
  }
  const totalReturn = eq[N - 1] / eqBase - 1
  const annReturn = N > 0 ? Math.pow(eq[N - 1] / eqBase, TRADING_DAYS_PER_YEAR / N) - 1 : 0
  let peak = eqBase
  let mdd = 0
  for (const e of eq) {
    if (e > peak) peak = e
    const dd = 1 - e / peak
    if (dd > mdd) mdd = dd
  }
  const calmar = mdd > 1e-12 ? annReturn / mdd : null
  const meanEx = excess.reduce((a, b) => a + b, 0) / Math.max(1, N)
  let varEx = 0
  for (const x of excess) varEx += (x - meanEx) * (x - meanEx)
  const sdEx = N > 1 ? Math.sqrt(varEx / (N - 1)) : 0
  const sharpe = sdEx > 1e-12 ? (meanEx / sdEx) * Math.sqrt(TRADING_DAYS_PER_YEAR) : null

  // 月度/年度收益：按自然月/自然年复利（首月可能从月中开始，取窗口内实际天数）
  const monthly: Array<{ month: string; ret: number }> = []
  for (let j = 0; j < N; ) {
    const ym = dates[j].slice(0, 6)
    let j1 = j
    while (j1 + 1 < N && dates[j1 + 1].slice(0, 6) === ym) j1++
    const base = j === 0 ? eqBase : eq[j - 1]
    monthly.push({ month: `${ym.slice(0, 4)}-${ym.slice(4, 6)}`, ret: eq[j1] / base - 1 })
    j = j1 + 1
  }
  const yearly: Array<{ year: string; ret: number }> = []
  for (let j = 0; j < N; ) {
    const y = dates[j].slice(0, 4)
    let j1 = j
    while (j1 + 1 < N && dates[j1 + 1].slice(0, 4) === y) j1++
    const base = j === 0 ? eqBase : eq[j - 1]
    yearly.push({ year: y, ret: eq[j1] / base - 1 })
    j = j1 + 1
  }
  const monthlyWinRate = monthly.length ? monthly.filter((m) => m.ret > 0).length / monthly.length : null
  const avgPosition = weightsHeld.length ? weightsHeld.reduce((a, b) => a + b, 0) / weightsHeld.length : 0
  const sumAbsDw = trades.reduce((a, t) => a + Math.abs(t.dw), 0)
  const annualTurnover = years > 0 ? sumAbsDw / 2 / years : 0

  const windowReturns: StrategyResult['windowReturns'] = []
  for (const w of FIXED_WINDOWS) {
    const i0 = lowerBound(dates, w.from)
    const i1 = upperBound(dates, w.to) - 1
    if (i0 > i1 || i0 >= N || i1 < 0) continue
    const base = i0 === 0 ? eqBase : eq[i0 - 1]
    windowReturns.push({ label: w.label, from: w.from, to: w.to, ret: eq[i1] / base - 1 })
  }

  const metrics: Metrics = {
    startDate: dates[0],
    endDate: dates[N - 1],
    days: N,
    years,
    totalReturn,
    annReturn,
    mdd,
    calmar,
    sharpe,
    monthlyWinRate,
    avgPosition,
    annualTurnover,
    costDrag: 0,
  }
  return { strategy, dates, eq, eqBase, weightsHeld, trades, metrics, monthly, yearly, windowReturns }
}

function firstIdxOfMonth(dates: string[], j: number): number {
  const ym = dates[j].slice(0, 6)
  let i = j
  while (i > 0 && dates[i - 1].slice(0, 6) === ym) i--
  return i
}

/** 收盘执行：W[j] 为第 startIdx+j 个交易日全天持有的权重（调仓在该日之前收盘/期初完成，成本先扣后计当日收益） */
export function simulateClose(
  strategy: string,
  data: BacktestData,
  startIdx: number,
  endIdx: number,
  W: number[],
  costRate: number,
): StrategyResult {
  const { days, asset, cash } = data
  const N = endIdx - startIdx + 1
  const trades: Trade[] = []
  const eq: number[] = []
  const eqBase = 1
  let prev = eqBase
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    const w = W[j]
    const dw = j === 0 ? w : w - W[j - 1]
    let e = prev
    if (Math.abs(dw) > 1e-15) {
      trades.push({ date: j === 0 ? (days[startIdx - 1] ?? days[startIdx]) : days[k - 1], dw })
      e *= 1 - costRate * Math.abs(dw)
    }
    const port = w * asset.ret[k] + (1 - w) * cash[k]
    e *= 1 + port
    eq.push(e)
    prev = e
  }
  const res = finalize(strategy, days, startIdx, endIdx, eqBase, eq, W.slice(0, N), trades, cash)
  res.metrics.costDrag = res.metrics.years > 0 ? trades.reduce((a, t) => a + Math.abs(t.dw), 0) * costRate / res.metrics.years : 0
  return res
}

/** 开盘执行（敏感性）：Wopen[j] 为第 startIdx+j 个交易日开盘成交后、当日持有的权重 */
export function simulateOpen(
  strategy: string,
  data: BacktestData,
  startIdx: number,
  endIdx: number,
  Wopen: number[],
  costRate: number,
): StrategyResult {
  const { days, asset, cash } = data
  const N = endIdx - startIdx + 1
  const trades: Trade[] = []
  const eq: number[] = []
  const eqBase = 1
  let prev = eqBase
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    // 开盘前的隔夜权重：首日建仓前是空仓（现金），之后是前一日的日内权重
    const wGap = j === 0 ? 0 : Wopen[j - 1]
    const wIntra = Wopen[j]
    let e = prev * (1 + wGap * asset.gap[k] + (1 - wGap) * cash[k])
    const dw = wIntra - wGap
    if (Math.abs(dw) > 1e-15) {
      trades.push({ date: days[k], dw })
      e *= 1 - costRate * Math.abs(dw)
    }
    e *= 1 + wIntra * asset.intra[k]
    eq.push(e)
    prev = e
  }
  const res = finalize(strategy, days, startIdx, endIdx, eqBase, eq, Wopen.slice(0, N), trades, cash)
  res.metrics.costDrag = res.metrics.years > 0 ? trades.reduce((a, t) => a + Math.abs(t.dw), 0) * costRate / res.metrics.years : 0
  return res
}

/** B2 固定五成：期初 50%，权重随行情漂移，每月最后一个交易日收盘恢复到 50%，成本同口径 */
export function simulateB2(strategy: string, data: BacktestData, startIdx: number, endIdx: number, costRate: number): StrategyResult {
  const { days, asset, cash } = data
  const N = endIdx - startIdx + 1
  const trades: Trade[] = [{ date: days[startIdx - 1] ?? days[startIdx], dw: 0.5 }]
  const eqBase = 1
  let prev = eqBase
  let w = 0.5
  const eq: number[] = []
  const held: number[] = []
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    held.push(w)
    let e = prev
    if (j === 0) e *= 1 - costRate * 0.5
    const port = w * asset.ret[k] + (1 - w) * cash[k]
    e *= 1 + port
    const wDrift = 1 + port !== 0 ? (w * (1 + asset.ret[k])) / (1 + port) : w
    const nextDay = j + 1 < N ? days[startIdx + j + 1] : null
    const isMonthEnd = nextDay === null || nextDay.slice(0, 6) !== days[k].slice(0, 6)
    if (isMonthEnd && j + 1 < N) {
      const dw = 0.5 - wDrift
      if (Math.abs(dw) > 1e-15) {
        trades.push({ date: days[k], dw })
        e *= 1 - costRate * Math.abs(dw)
      }
      w = 0.5
    } else {
      w = wDrift
    }
    eq.push(e)
    prev = e
  }
  const res = finalize(strategy, days, startIdx, endIdx, eqBase, eq, held, trades, cash)
  res.metrics.costDrag = res.metrics.years > 0 ? trades.reduce((a, t) => a + Math.abs(t.dw), 0) * costRate / res.metrics.years : 0
  return res
}

/** 窗口边界：由首个执行日与截止日换算交易日下标 */
export function windowFromDates(days: string[], firstExecDate: string, endDate: string): { startIdx: number; endIdx: number } {
  const startIdx = upperBound(days, firstExecDate)
  const endIdx = upperBound(days, endDate) - 1
  return { startIdx, endIdx }
}

export { GRADE_POSITIONS }

/** 主策略逐交易日权重（长度 = days.length；窗口外为 0）。mode 同 scheduleMainWeights：close / open */
export function mainWeightByDay(
  days: string[],
  rows: SignalRow[],
  overlayState: Record<string, boolean>,
  params: RunParams,
  mode: 'close' | 'open',
): number[] {
  const N = days.length
  const W = new Array<number>(N).fill(0)
  if (rows.length === 0) return W
  const idxByDay = new Map<string, number>()
  for (let i = 0; i < N; i++) idxByDay.set(days[i], i)
  const decIdx = rows.map((r) => idxByDay.get(r.asofDate) ?? -1).filter((i) => i >= 0)
  if (decIdx.length === 0) return W
  const ovOn = params.overlay.enabled
  const ovF = params.overlay.factor
  const lag = mode === 'open' ? 1 : 2
  let j = 0
  for (let k = 0; k < N; k++) {
    const refIdx = k - lag
    while (j + 1 < decIdx.length && decIdx[j + 1] <= refIdx) j++
    const has = decIdx[0] <= refIdx
    const di = has ? j : -1
    if (di < 0) {
      W[k] = 0
      continue
    }
    const base = rows[di].gradePosition ?? 0
    const ov = refIdx >= 0 && ovOn && overlayState[days[refIdx]]
    W[k] = base * (ov ? ovF : 1)
  }
  return W
}

/** B3 200 日均线择时逐交易日权重：收盘低于 0.98×均线（触发态）空仓，其余满仓；T+1 生效（与主策略同口径） */
export function b3WeightByDay(days: string[], overlayState: Record<string, boolean>): number[] {
  const W = new Array<number>(days.length).fill(1)
  for (let k = 0; k < days.length; k++) {
    const refIdx = k - 2
    W[k] = refIdx >= 0 && overlayState[days[refIdx]] ? 0 : 1
  }
  return W
}
