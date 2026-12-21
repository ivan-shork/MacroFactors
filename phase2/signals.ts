/**
 * 综合分、标准化、档位、滞回、缺因子规则与风控叠加（factor-spec-v1 §4）。
 * 全部是纯函数：输入为 panel（各因子逐交易日的原值/分位/状态）、指数收盘价（算 200 日均线风控）、决策日列表。
 *
 * - S = 可用因子（status=ok）分位的等权平均（权重敏感性时可带权重，缺失因子时在可用因子上重新归一）。
 * - Z = (S − m) ÷ s；rolling 模式：m、s 取自最近 60 个决策日（含当期）里"可用因子数与当天相同"的决策日 S 值
 *   （m 为中位数，s 为样本标准差，n−1）；这样的决策日不足 60 个时 m=50、s=28.87/√n。table 模式：始终查表。
 * - 档位：Z 边界 −1.5 / −0.5 / 0.5 / 1.5（可调）。滞回：以当前档位自己的边界为准，升一档 Z ≥ 上边界 + 0.25（含等号），
 *   降一档 Z ≤ 下边界 − 0.25（含等号），一次最多跨一档；每段第一个决策日直接按 Z 定档。
 * - 缺因子：可用因子数 < minNormalN（实盘段 5；研究固定因子集 = 因子总数）时不出正常信号：沿用上一次正常信号的档位仓位
 *   并压到 50% 上限（从没有过正常信号也取 50%）。滞回状态只在正常信号上更新。
 * - 风控叠加：每个交易日收盘检查（buffer：收盘 < (1−buffer)×200 日均线触发，收盘 ≥ 均线解除；five_below：连续 5 日收盘 < 均线
 *   才触发，收盘 ≥ 均线解除），触发期间仓位 = 档位仓位 × 0.8。T+1 生效（回测里体现为下一天的权重）。
 */
import { GRADE_LABELS, GRADE_POSITIONS, applyHysteresis, directGrade, tableStd, type OverlayParams, type RunParams } from './spec'
import type { FactorStatus, Panel } from './panel'

export interface SignalRow {
  asofDate: string
  strategy: string
  nAvailable: number
  factorStatus: Record<string, FactorStatus>
  factorPercentile: Record<string, number | null>
  factorDataDate: Record<string, string | null>
  score: number | null
  m: number | null
  s: number | null
  z: number | null
  grade: number | null
  /** 档位仓位（叠加风控之前）；缺因子沿用日为压 50% 后的沿用仓位 */
  gradePosition: number | null
  /** 截至决策日收盘的风控叠加状态（触发=true） */
  overlayState: boolean
  overlayFactor: number
  carryUsed: boolean
  finalPosition: number
  dataCutoff: string | null
  reason: string
}

export interface SignalContext {
  /** 每个交易日收盘后的风控叠加状态（computeOverlay 的结果） */
  overlayState: Record<string, boolean>
}

/** 风控叠加状态：键为交易日，值为该日收盘后判定的"触发"状态（T+1 生效） */
export function computeOverlay(days: string[], indexClose: Record<string, number>, overlay: OverlayParams): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  const closes = days.map((d) => indexClose[d])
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
    if (i >= overlay.maWindow) sum -= closes[i - overlay.maWindow]
    if (i + 1 < overlay.maWindow || !Number.isFinite(sum)) {
      out[days[i]] = false
      state = false
      continue
    }
    const ma = sum / overlay.maWindow
    if (overlay.mode === 'five_below') {
      if (c < ma) {
        below++
        if (below >= overlay.fiveBelowDays) state = true
      } else {
        below = 0
        state = false
      }
    } else {
      if (c < (1 - overlay.buffer) * ma) state = true
      else if (c >= ma) state = false
      // 两者之间保持原状态
    }
    out[days[i]] = state
  }
  return out
}

function median(sorted: number[]): number {
  const n = sorted.length
  if (n === 0) return NaN
  const mid = Math.floor(n / 2)
  return n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/** 样本标准差（n−1） */
export function sampleStd(values: number[]): number {
  const n = values.length
  if (n < 2) return NaN
  const mean = values.reduce((a, b) => a + b, 0) / n
  const ss = values.reduce((a, b) => a + (b - mean) * (b - mean), 0)
  return Math.sqrt(ss / (n - 1))
}

interface EvalState {
  history: Array<{ n: number; s: number }>
  prevGrade: number | null
  lastNormalPosition: number | null
}

function evaluateOne(panel: Panel, params: RunParams, ctx: SignalContext, d: string, state: EvalState, strategy: string): SignalRow {
  const defs = params.factorDefs
  const factorStatus: Record<string, FactorStatus> = {}
  const factorPercentile: Record<string, number | null> = {}
  const factorDataDate: Record<string, string | null> = {}
  const okIdx: number[] = []
  for (let i = 0; i < defs.length; i++) {
    const f = defs[i]
    const fv = panel.values[f.name]?.[d]
    const status: FactorStatus = fv ? fv.status : 'missing'
    factorStatus[f.name] = status
    factorPercentile[f.name] = fv ? fv.percentile : null
    factorDataDate[f.name] = fv ? fv.dataDate : null
    if (status === 'ok' && fv && fv.percentile !== null && Number.isFinite(fv.percentile)) okIdx.push(i)
  }
  const n = okIdx.length
  const overlayOn = params.overlay.enabled && Boolean(ctx.overlayState[d])
  const overlayFactor = overlayOn ? params.overlay.factor : 1

  // 数据截止日：各因子数据日中最早的一个（有数据日的因子）
  const dates = defs.map((f) => factorDataDate[f.name]).filter((x): x is string => Boolean(x))
  const dataCutoff = dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : null

  if (n < params.minNormalN) {
    // 缺因子规则：沿用上一次正常信号的档位仓位并压到 50% 上限；从未出过正常信号取 50%
    const base = state.prevGrade === null ? 0.5 : Math.min(state.lastNormalPosition ?? 0.5, 0.5)
    const finalPosition = base * overlayFactor
    const label = params.segment === 'main5' || params.segment === 'inc6' ? `${n}/6` : `${n}/${defs.length}`
    return {
      asofDate: d,
      strategy,
      nAvailable: n,
      factorStatus,
      factorPercentile,
      factorDataDate,
      score: null,
      m: null,
      s: null,
      z: null,
      grade: state.prevGrade,
      gradePosition: base,
      overlayState: overlayOn,
      overlayFactor,
      carryUsed: true,
      finalPosition,
      dataCutoff,
      reason: `因子不足（${label}）：不出正常信号，沿用上一档仓位并封顶 50%` + (overlayOn ? `，风控叠加触发 ×${params.overlay.factor}` : ''),
    }
  }

  // S：带权平均（缺省等权）
  let wSum = 0
  let sSum = 0
  for (const i of okIdx) {
    const w = params.weights ? params.weights[i] : 1
    wSum += w
    sSum += w * (factorPercentile[defs[i].name] as number)
  }
  const S = sSum / wSum

  state.history.push({ n, s: S })
  let m: number
  let s: number
  if (params.standardization === 'table') {
    m = 50
    s = tableStd(n)
  } else {
    const same = state.history.filter((x) => x.n === n).slice(-params.lookbackDecisions)
    if (same.length >= params.lookbackDecisions) {
      const vals = same.map((x) => x.s)
      m = median(vals.slice().sort((a, b) => a - b))
      const sd = sampleStd(vals)
      s = Number.isFinite(sd) && sd > 0 ? sd : tableStd(n)
    } else {
      m = 50
      s = tableStd(n)
    }
  }
  const z = (S - m) / s
  const firstOfSegment = state.prevGrade === null
  const grade = firstOfSegment ? directGrade(z, params.thresholds) : applyHysteresis(state.prevGrade as number, z, params.thresholds)
  const gradePos = GRADE_POSITIONS[grade - 1]
  state.prevGrade = grade
  state.lastNormalPosition = gradePos
  const finalPosition = gradePos * overlayFactor

  const parts: string[] = []
  parts.push(`综合分 ${S.toFixed(1)}，Z ${z.toFixed(2)}（m ${m.toFixed(1)}，s ${s.toFixed(1)}）`)
  parts.push(`${firstOfSegment ? '首次定档' : '档位'} ${grade}：执行 ${(gradePos * 100).toFixed(0)}%（${GRADE_LABELS[grade]}）`)
  const sorted = okIdx.slice().sort((a, b) => (factorPercentile[defs[b].name] as number) - (factorPercentile[defs[a].name] as number))
  const drivers = sorted.slice(0, 2).map((i) => `${defs[i].nameZh}分位 ${(factorPercentile[defs[i].name] as number).toFixed(0)}%`)
  if (drivers.length) parts.push(`主要支撑：${drivers.join('、')}`)
  parts.push(overlayOn ? `风控叠加触发，仓位 ×${params.overlay.factor}` : '风控叠加未触发')
  return {
    asofDate: d,
    strategy,
    nAvailable: n,
    factorStatus,
    factorPercentile,
    factorDataDate,
    score: S,
    m,
    s,
    z,
    grade,
    gradePosition: gradePos,
    overlayState: overlayOn,
    overlayFactor,
    carryUsed: false,
    finalPosition,
    dataCutoff,
    reason: parts.join('；'),
  }
}

/**
 * 一段决策日序列的信号。decisionDates 应已按段起点截好（第一个能出正常信号的决策日起）。
 * 返回的 state 可继续用于 computeSignals(asof)。
 */
export function computeSignalSeries(
  panel: Panel,
  ctx: SignalContext,
  params: RunParams,
  decisionDates: string[],
  strategy: string,
): { rows: SignalRow[]; state: EvalState } {
  const state: EvalState = { history: [], prevGrade: null, lastNormalPosition: null }
  const rows: SignalRow[] = []
  for (const d of decisionDates) rows.push(evaluateOne(panel, params, ctx, d, state, strategy))
  return { rows, state }
}

/**
 * computeSignals(asof)：纯函数，给定任意交易日（决策日或盘中想看的"如果今天评估会在哪一档"），
 * 用截至 asof 的因子数据与历史决策日给出这一天的信号。决策日就是该决策日的正式信号；
 * 非决策日的 Z 用最近历史（含上一次决策日）算 m、s，滞回从这个决策日的档位出发，仅用于展示、不调仓。
 */
export function computeSignals(
  panel: Panel,
  ctx: SignalContext,
  params: RunParams,
  asof: string,
  allDecisionDates: string[],
  strategy = params.segment,
): SignalRow {
  const prior = allDecisionDates.filter((d) => d < asof && d <= (params.decisionEndDate ?? asof))
  const { state } = prior.length ? computeSignalSeries(panel, ctx, params, prior, strategy) : { state: { history: [], prevGrade: null, lastNormalPosition: null } as EvalState }
  return evaluateOne(panel, params, ctx, asof, state, strategy)
}

/** 从候选决策日里取第一个"可用因子数 ≥ minNormalN"的决策日（窗口敏感性版本起点更晚时用） */
export function firstNormalDecision(panel: Panel, params: RunParams, decisionDates: string[]): string | null {
  for (const d of decisionDates) {
    let n = 0
    for (const f of params.factorDefs) {
      const fv = panel.values[f.name]?.[d]
      if (fv && fv.status === 'ok' && fv.percentile !== null) n++
    }
    if (n >= params.minNormalN) return d
  }
  return null
}
