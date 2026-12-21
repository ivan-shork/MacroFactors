/**
 * factor-spec-v2 可执行层（docs/factor-spec-v2.md §2、§4.2，冻结参数与预登记敏感性）。
 * 可执行层候选 = 固定五成 sleeve（月内漂移、月末收盘恢复 0.5）+ MA200 风控叠加（×0.98 触发 / 收盘 ≥ MA 解除，×0.8）。
 * 逐日 W[k] = sleeve[k] × (叠加状态[k−2] ? 0.8 : 1)（开盘执行敏感性滞后 k−1）；成本按日 |ΔW|×单边 0.10%，期初建仓收一次。
 * 宏观因子不进入可执行层；研究层（factor-spec-v1）保持不变。
 */
import { TRADING_DAYS_PER_YEAR, canonicalJson, paramsHash } from './spec'
import { simulateClose, simulateOpen, type BacktestData, type StrategyResult } from './backtest'

export const V2_SPEC_VERSION = 'factor-spec-v2'
export const V2_MAIN_START = '20160301'
export const V2_MAIN_END = '20231229'
export const V2_EXT_START = '20090701'
export const V2_BOOTSTRAP_SEED = 20261221
export const V2_BOOTSTRAP_RUNS = 1000
export const V2_TRACK_MONTHS = 24
/** 判定④年化差 90% CI 下界阈值：≥ −1.0pp（§4.4） */
export const V2_BOOTSTRAP_ANN_LOWER_MIN = -0.01

export interface V2Params {
  spec_version: typeof V2_SPEC_VERSION
  sleeve_target: number
  reset: 'month_end_close'
  ma_window: number
  ma_source: 'index_daily_latest 000300.SH close'
  trigger_buffer: number
  release_line: number
  overlay_factor: number
  execution: 'close' | 'open'
  cost_rate: number
  cash_leg: 'y_1y_prev_trade_day_calendar_365'
  asset: string
  prelisting_div: number
  /** 敏感性 #10（ma_five_below）使用；基线不含这两个字段 */
  ma_mode?: 'buffer' | 'five_below'
  five_below_days?: number
}

export function v2BaselineParams(asset = '510300.SH'): V2Params {
  return {
    spec_version: V2_SPEC_VERSION,
    sleeve_target: 0.5,
    reset: 'month_end_close',
    ma_window: 200,
    ma_source: 'index_daily_latest 000300.SH close',
    trigger_buffer: 0.02,
    release_line: 1.0,
    overlay_factor: 0.8,
    execution: 'close',
    cost_rate: 0.001,
    cash_leg: 'y_1y_prev_trade_day_calendar_365',
    asset,
    prelisting_div: 0.02,
  }
}

export function v2ParamsHash(p: V2Params): string {
  return paramsHash(p)
}

export function v2CanonicalJson(p: V2Params): string {
  return canonicalJson(p)
}

/** 预登记敏感性清单（§4.2，10 项，冻结：不得增删、不得换取值） */
export interface V2SensitivityDef {
  id: string
  label: string
  apply: (p: V2Params) => void
}

export const V2_SENSITIVITIES: V2SensitivityDef[] = [
  { id: 'ma_150', label: 'MA 窗口 150', apply: (p) => { p.ma_window = 150 } },
  { id: 'ma_250', label: 'MA 窗口 250', apply: (p) => { p.ma_window = 250 } },
  { id: 'buffer_0', label: '触发缓冲 0（收盘 < MA 触发）', apply: (p) => { p.trigger_buffer = 0 } },
  { id: 'buffer_4pct', label: '触发缓冲 4%', apply: (p) => { p.trigger_buffer = 0.04 } },
  { id: 'release_102', label: '解除线 1.02×MA', apply: (p) => { p.release_line = 1.02 } },
  { id: 'factor_07', label: '叠加乘数 0.7', apply: (p) => { p.overlay_factor = 0.7 } },
  { id: 'factor_09', label: '叠加乘数 0.9', apply: (p) => { p.overlay_factor = 0.9 } },
  { id: 'execution_open', label: 'T+1 开盘执行（权重滞后 k−1）', apply: (p) => { p.execution = 'open' } },
  { id: 'cost_005', label: '单边成本 0.05%', apply: (p) => { p.cost_rate = 0.0005 } },
  {
    id: 'ma_five_below',
    label: '连续 5 个交易日收盘 < MA 触发，收盘 ≥ MA 解除',
    apply: (p) => { p.ma_mode = 'five_below'; p.five_below_days = 5 },
  },
]

/** 样本外纪律守卫（§6、§8.1）：--v2 只允许与 --sample=in 同用，截止日不得晚于 2023-12-29 */
export function v2Guard(mode: 'in' | 'out' | 'formal', v2: boolean, endDate?: string | null): void {
  if (!v2) return
  if (mode !== 'in') {
    throw new Error(
      `factor-spec-v2：禁止 --v2 与 --sample=${mode} 同用（2024-01-02 起的样本外已被 v1 正式运行消耗，v2 可执行层严禁触及；只允许 --sample=in）`,
    )
  }
  if (endDate && endDate > V2_MAIN_END) {
    throw new Error(`factor-spec-v2：可执行层运行截止日不得晚于 2023-12-29（收到 ${endDate}）`)
  }
}

export interface V2OverlayParams {
  maWindow: number
  triggerBuffer: number
  releaseLine: number
  overlayFactor: number
  mode: 'buffer' | 'five_below'
  fiveBelowDays: number
}

export function v2OverlayParams(p: V2Params): V2OverlayParams {
  return {
    maWindow: p.ma_window,
    triggerBuffer: p.trigger_buffer,
    releaseLine: p.release_line,
    overlayFactor: p.overlay_factor,
    mode: p.ma_mode ?? 'buffer',
    fiveBelowDays: p.five_below_days ?? 5,
  }
}

/**
 * v2 风控叠加状态（每个交易日收盘后判定）：
 * - buffer：收盘 < (1−triggerBuffer)×MA 触发；收盘 ≥ releaseLine×MA 解除；两者之间保持。
 * - five_below：连续 fiveBelowDays 日收盘 < MA 触发；收盘 ≥ MA 解除。
 * MA 为 200 日（或敏感性窗口）简单移动平均，自数据起点（2005 年）连续累计，窗口预热期状态为 false。
 */
export function computeOverlayV2(
  days: string[],
  indexClose: Record<string, number>,
  ov: V2OverlayParams,
): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  const closes = days.map((d) => indexClose[d])
  const win = Math.max(2, Math.floor(ov.maWindow))
  let state = false
  let below = 0
  let sum = 0
  for (let i = 0; i < days.length; i++) {
    const c = closes[i]
    if (c === undefined || !Number.isFinite(c)) {
      out[days[i]] = state
      continue
    }
    sum += c
    if (i >= win) sum -= closes[i - win]
    if (i + 1 < win || !Number.isFinite(sum)) {
      out[days[i]] = false
      state = false
      below = 0
      continue
    }
    const ma = sum / win
    if (ov.mode === 'five_below') {
      if (c < ma) {
        below++
        if (below >= ov.fiveBelowDays) state = true
      } else {
        below = 0
        state = false
      }
    } else {
      if (c < (1 - ov.triggerBuffer) * ma) state = true
      else if (c >= ov.releaseLine * ma) state = false
    }
    out[days[i]] = state
  }
  return out
}

// ---------------------------------------------------------------------------
// 候选权重路径（§2.1）
// ---------------------------------------------------------------------------
export interface V2PathDay {
  date: string
  /** 该日在完整 days 数组中的下标 */
  dayIndex: number
  /** 当日开始时的 sleeve */
  sleeveStart: number
  overlayOn: boolean
  overlayFactor: number
  /** 当日实际持有权重 W[k]（含叠加） */
  heldWeight: number
  /** 当日收益后的 sleeve 漂移值（月末恢复前） */
  sleeveDrift: number
  /** 当日为自然月最后一个交易日（按交易日历） */
  monthEndReset: boolean
  /** 月末恢复成本 = |target − sleeveDrift| × costRate（信息字段；净值成本按逐日 |ΔW| 计） */
  resetCost: number
  /** 该日数据是否可用；false 时权重沿用前值、不做漂移 */
  available: boolean
  assetRet: number
  cashRet: number
  portfolioRet: number
}

export interface V2PathResult {
  startIdx: number
  endIdx: number
  days: V2PathDay[]
  weights: number[]
}

export interface V2PathOptions {
  /** 按完整交易日历标记“该日是否为当月最后一个交易日”（长度 = days.length）；缺省按窗口内下一个交易日判断 */
  monthEnd?: boolean[]
  /** 数据缺失日（长度 = days.length）；true 日不漂移、不产生收益，权重沿用前值 */
  skipDay?: boolean[]
}

export function buildV2Path(
  days: string[],
  assetRet: number[],
  cashRet: number[],
  overlayState: Record<string, boolean>,
  startIdx: number,
  endIdx: number,
  p: V2Params,
  opts: V2PathOptions = {},
): V2PathResult {
  const N = Math.max(0, endIdx - startIdx + 1)
  const out: V2PathDay[] = []
  const weights: number[] = []
  const lag = p.execution === 'open' ? 1 : 2
  let sleeve = p.sleeve_target
  let prevW = 0
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    const date = days[k]
    const skipped = Boolean(opts.skipDay?.[k])
    const isMonthEnd =
      opts.monthEnd?.[k] ?? (k + 1 < days.length ? days[k + 1].slice(0, 6) !== date.slice(0, 6) : false)
    if (skipped) {
      const w = j === 0 ? 0 : prevW
      const drift = sleeve
      const resetCost = isMonthEnd ? Math.abs(p.sleeve_target - drift) * p.cost_rate : 0
      out.push({
        date, dayIndex: k, sleeveStart: sleeve, overlayOn: false, overlayFactor: 1, heldWeight: w,
        sleeveDrift: drift, monthEndReset: isMonthEnd, resetCost, available: false, assetRet: 0, cashRet: 0, portfolioRet: 0,
      })
      weights.push(w)
      prevW = w
      if (isMonthEnd) sleeve = p.sleeve_target
      continue
    }
    const refIdx = k - lag
    const ovOn = refIdx >= 0 && Boolean(overlayState[days[refIdx]])
    const factor = ovOn ? p.overlay_factor : 1
    const w = sleeve * factor
    const rA = Number.isFinite(assetRet[k]) ? assetRet[k] : 0
    const rC = Number.isFinite(cashRet[k]) ? cashRet[k] : 0
    const port = w * rA + (1 - w) * rC
    const denom = 1 + port
    const drift = Math.abs(denom) > 1e-15 ? (sleeve * (1 + rA)) / denom : sleeve
    const resetCost = isMonthEnd ? Math.abs(p.sleeve_target - drift) * p.cost_rate : 0
    out.push({
      date, dayIndex: k, sleeveStart: sleeve, overlayOn: ovOn, overlayFactor: factor, heldWeight: w,
      sleeveDrift: drift, monthEndReset: isMonthEnd, resetCost, available: true, assetRet: rA, cashRet: rC, portfolioRet: port,
    })
    weights.push(w)
    prevW = w
    sleeve = isMonthEnd ? p.sleeve_target : drift
  }
  return { startIdx, endIdx, days: out, weights }
}

export interface V2CandidateRun {
  result: StrategyResult
  path: V2PathResult
  params: V2Params
  paramsHash: string
  overlayState: Record<string, boolean>
  startIdx: number
  endIdx: number
}

/** 候选回测：按 §2.1 生成逐日权重，再用 v1 同一套净值/成本/指标口径模拟（收盘执行主口径；开盘执行灵敏度） */
export function simulateV2Candidate(
  strategy: string,
  data: BacktestData,
  startIdx: number,
  endIdx: number,
  overlayState: Record<string, boolean>,
  params: V2Params,
  opts: V2PathOptions = {},
): V2CandidateRun {
  const path = buildV2Path(data.days, data.asset.ret, data.cash, overlayState, startIdx, endIdx, params, opts)
  const result =
    params.execution === 'open'
      ? simulateOpen(strategy, data, startIdx, endIdx, path.weights, params.cost_rate)
      : simulateClose(strategy, data, startIdx, endIdx, path.weights, params.cost_rate)
  return {
    result,
    path,
    params,
    paramsHash: v2ParamsHash(params),
    overlayState,
    startIdx,
    endIdx,
  }
}

/** 生成“某日是当月最后一个交易日”的标记（基于完整交易日历 fullCal） */
export function monthEndFlagsForDays(days: string[], fullCal: string[]): boolean[] {
  const flags = new Array<boolean>(days.length).fill(false)
  let fi = 0
  for (let k = 0; k < days.length; k++) {
    while (fi < fullCal.length && fullCal[fi] < days[k]) fi++
    if (fi < fullCal.length && fullCal[fi] === days[k]) {
      const next = fullCal[fi + 1]
      flags[k] = next === undefined ? true : next.slice(0, 6) !== days[k].slice(0, 6)
    } else {
      flags[k] = k + 1 >= days.length || days[k + 1].slice(0, 6) !== days[k].slice(0, 6)
    }
  }
  return flags
}

export { TRADING_DAYS_PER_YEAR }
