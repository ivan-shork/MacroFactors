/**
 * 阶段二回测套件（factor-spec-v1 §6）：三段 + 代理脉冲扩展段、6 个预登记对照、敏感性、逐因子删除、权重扰动、
 * 样本外（只测一次）、判定结论、报告落库与 Markdown/JSON 输出。
 *
 * 样本划分：样本内 = 每段起点到 2023-12 最后一个交易日；样本外 = 2024-01-01 到运行截止日（运行日的前一个月末，--end 可覆盖）。
 * 回测截止：默认取运行日的前一个月末（例如 2026-12-21 运行 → 2026-11-30），最后一根 K 线即截止日收盘。
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { openDb } from '../electron/database'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'
import { lowerBound, lastTradingDayOfMonth, monthEndDecisionDays, upperBound } from './calendar'
import { ensurePhase2Schema } from './ddl'
import { buildAssetSeries, buildCashLeg, loadFundData, MAIN_ETF, type AssetSeries, type FundData } from './etf'
import { loadInputs, type Panel, type PanelInputs } from './panel'
import { b3WeightByDay, simulateB2, simulateClose, simulateOpen, mainWeightByDay, type BacktestData, type Metrics, type StrategyResult } from './backtest'
import { buildPanelFast, overlayFor } from './runner'
import { computeOverlay, computeSignalSeries, firstNormalDecision, type SignalRow } from './signals'
import { FACTOR_DEFS, SEGMENTS, SPEC_VERSION, baselineParams, canonicalJson, paramsHash, type RunParams, type SegmentId } from './spec'

export const IN_SAMPLE_LAST_DATE = '20231231'
export const OOS_START_DATE = '20240101'
export const WEIGHT_PERTURB_RUNS = 200
export const WEIGHT_PERTURB_SEED = 20261220
export const SEGMENT_ORDER: SegmentId[] = ['ext4', 'main5', 'inc6', 'ext4_proxy']

export interface Model {
  db: Database.Database
  inputs: PanelInputs
  fullCal: string[]
  endLimit: string
  fund: FundData
  assets: Map<string, AssetSeries>
  overlayBase: Record<string, boolean>
  cash: number[]
}

/** 运行截止日：运行日的前一个月末（该月最后一个交易日） */
export function defaultRunEndDate(fullCal: string[], today: Date): string {
  let y = today.getFullYear()
  let m = today.getMonth() + 1 // 1..12
  m -= 1
  if (m === 0) {
    m = 12
    y -= 1
  }
  const d = lastTradingDayOfMonth(fullCal, `${y}-${String(m).padStart(2, '0')}`)
  if (d) return d
  const i = upperBound(fullCal, `${y}${String(m).padStart(2, '0')}31`) - 1
  return fullCal[Math.max(0, i)]
}

export function loadFull(db: Database.Database): PanelInputs {
  return loadInputs(db)
}

/** 用截至 endLimit 的数据构造模型（交易日历截到 endLimit，之后的日子不参与因子与信号） */
export function makeModel(db: Database.Database, full: PanelInputs, endLimit: string, fund?: FundData): Model {
  const fullCal = full.days
  const days = fullCal.filter((d) => d <= endLimit)
  const inputs: PanelInputs = { ...full, days }
  const f = fund ?? loadFundData(db)
  const overlayBase = computeOverlay(days, inputs.indexClose, baselineParams('main5').overlay)
  const cash = buildCashLeg(days, inputs.bondDates, inputs.bondY1y)
  return { db, inputs, fullCal, endLimit, fund: f, assets: new Map(), overlayBase, cash }
}

export function getAsset(model: Model, tsCode: string, divRate: number): AssetSeries {
  const key = `${tsCode}|${divRate}`
  const hit = model.assets.get(key)
  if (hit) return hit
  const a = buildAssetSeries(model.inputs.days, model.fund, tsCode, divRate, model.inputs.indexClose, model.inputs.indexOpen)
  model.assets.set(key, a)
  return a
}

export function dataFor(model: Model, tsCode: string, divRate: number): BacktestData {
  return { days: model.inputs.days, asset: getAsset(model, tsCode, divRate), cash: model.cash }
}

export function cloneParams(p: RunParams): RunParams {
  return JSON.parse(JSON.stringify(p)) as RunParams
}

export interface MainSignalResult {
  rows: SignalRow[]
  effectiveStart: string | null
  panel: Panel
  overlayState: Record<string, boolean>
  params: RunParams
}

/** 某段某组参数下的决策日信号序列（模型内决策日从段的名义首个决策日 / 非法窗口顺延后的首个正常决策日起） */
export function mainSignals(model: Model, params: RunParams, seg: SegmentId, decisionEndDate?: string): MainSignalResult {
  const segDef = SEGMENTS[seg]
  const p: RunParams = {
    ...params,
    segment: seg,
    endDate: model.endLimit,
    decisionEndDate: decisionEndDate ?? model.endLimit,
  }
  const decisionsAll = monthEndDecisionDays(model.fullCal).filter((d) => d <= (p.decisionEndDate as string) && d <= model.endLimit)
  const nominalStart = lastTradingDayOfMonth(model.fullCal, segDef.firstDecisionMonth)
  const candidates = nominalStart ? decisionsAll.filter((d) => d >= nominalStart) : []
  const panel = buildPanelFast(model.inputs, p)
  const overlayState = overlayFor(model.inputs, p)
  if (candidates.length === 0) return { rows: [], effectiveStart: null, panel, overlayState, params: p }
  const first = firstNormalDecision(panel, p, candidates)
  if (!first) return { rows: [], effectiveStart: null, panel, overlayState, params: p }
  const rows = computeSignalSeries(panel, { overlayState }, p, candidates.filter((d) => d >= first), seg).rows
  return { rows, effectiveStart: first, panel, overlayState, params: p }
}

export interface MainRun {
  result: StrategyResult
  rows: SignalRow[]
  effectiveStart: string | null
  Wfull: number[]
  params: RunParams
  paramsHash: string
  windowStartIdx: number
  windowEndIdx: number
  signalResult: MainSignalResult
}

export interface MainRunOptions {
  strategyLabel?: string
  /** 覆盖窗口起点（如样本外从 2024-01-01 起；块滑窗比较） */
  windowStartIdx?: number
  /** 覆盖窗口终点（如代理脉冲扩展段到 2016-12） */
  windowEndDate?: string
  signalResult?: MainSignalResult
}

export function runMain(model: Model, params: RunParams, seg: SegmentId, opts: MainRunOptions = {}): MainRun | null {
  const sr = opts.signalResult ?? mainSignals(model, params, seg)
  if (sr.rows.length === 0) return null
  const p: RunParams = { ...params, segment: seg, endDate: model.endLimit, decisionEndDate: params.decisionEndDate ?? model.endLimit }
  const days = model.inputs.days
  const data = dataFor(model, p.tsCode, p.prelistingDivRate)
  const mode = p.execution === 'open' ? 'open' : 'close'
  const Wfull = mainWeightByDay(days, sr.rows, sr.overlayState, p, mode)
  const firstDecisionIdx = lowerBound(days, sr.rows[0].asofDate)
  const startIdx = opts.windowStartIdx ?? firstDecisionIdx + 1
  const endIdx = Math.min(days.length - 1, upperBound(days, opts.windowEndDate ?? model.endLimit) - 1)
  if (startIdx > endIdx) return null
  const Wslice = Wfull.slice(startIdx, endIdx + 1)
  const label = opts.strategyLabel ?? 'main'
  const result =
    mode === 'open'
      ? simulateOpen(label, data, startIdx, endIdx, Wslice, p.costRate)
      : simulateClose(label, data, startIdx, endIdx, Wslice, p.costRate)
  return {
    result,
    rows: sr.rows,
    effectiveStart: sr.effectiveStart,
    Wfull,
    params: p,
    paramsHash: paramsHash(p),
    windowStartIdx: startIdx,
    windowEndIdx: endIdx,
    signalResult: sr,
  }
}

export interface ControlsResult {
  B1: StrategyResult
  B2: StrategyResult
  B3: StrategyResult
  B1W: number[]
  B2W: number[]
  B3W: number[]
}

/** 预登记对照 B1 买入持有、B2 固定五成、B3 200 日均线择时（给定窗口与成本/股息口径） */
export function runControls(model: Model, startIdx: number, endIdx: number, tsCode: string, divRate: number, costRate: number): ControlsResult | null {
  if (startIdx > endIdx) return null
  const days = model.inputs.days
  const data = dataFor(model, tsCode, divRate)
  const N = endIdx - startIdx + 1
  const B1W = new Array<number>(N).fill(1)
  const B1 = simulateClose('B1', data, startIdx, endIdx, B1W, costRate)
  const B2 = simulateB2('B2', data, startIdx, endIdx, costRate)
  const B3W = b3WeightByDay(days, model.overlayBase).slice(startIdx, endIdx + 1)
  const B3 = simulateClose('B3', data, startIdx, endIdx, B3W, costRate)
  return { B1, B2, B3, B1W, B2W: [], B3W }
}

// ---------------------------------------------------------------------------
// 敏感性定义（§6.6）：每项单独跑一次，每次只改一项
// ---------------------------------------------------------------------------
export interface VariantDef {
  id: string
  label: string
  segments?: SegmentId[]
  apply: (p: RunParams) => void
}

export const SENSITIVITIES: VariantDef[] = [
  {
    id: 'window_60m_1250d', label: '分位窗口 60 个月 / 1,250 个观测',
    apply: (p) => { for (const d of p.factorDefs) d.windowN = d.freq === 'D' ? 1250 : 60 },
  },
  { id: 'thresholds_0.4_1.2', label: '档位阈值 0.4 / 1.2', apply: (p) => { p.thresholds = { ...p.thresholds, inner: 0.4, outer: 1.2 } } },
  { id: 'thresholds_0.6_1.8', label: '档位阈值 0.6 / 1.8', apply: (p) => { p.thresholds = { ...p.thresholds, inner: 0.6, outer: 1.8 } } },
  { id: 'pit_k3', label: 'PIT 缓冲 k=3', apply: (p) => { for (const d of p.factorDefs) if (d.freq === 'M') d.bufferK = 3 } },
  { id: 'pit_k5', label: 'PIT 缓冲 k=5', apply: (p) => { for (const d of p.factorDefs) if (d.freq === 'M') d.bufferK = 5 } },
  { id: 'standardization_table', label: '标准化全程查表（m=50，s=28.87/√n）', apply: (p) => { p.standardization = 'table' } },
  { id: 'execution_open', label: '执行价 T+1 开盘', apply: (p) => { p.execution = 'open' } },
  { id: 'cost_0.05pct', label: '成本单边 0.05%', apply: (p) => { p.costRate = 0.0005 } },
  { id: 'ma_five_below', label: '均线触发：连续 5 个交易日收在均线下方', apply: (p) => { p.overlay = { ...p.overlay, mode: 'five_below' } } },
  { id: 'dividend_0', label: '上市前股息率 0%/年', apply: (p) => { p.prelistingDivRate = 0 } },
  { id: 'dividend_3pct', label: '上市前股息率 3%/年', apply: (p) => { p.prelistingDivRate = 0.03 } },
  {
    id: 'afre_caliber_2019_current', label: '社融脉冲：2019 年改用现行口径', segments: ['inc6'],
    apply: (p) => { const d = p.factorDefs.find((x) => x.name === 'afre_impulse'); if (d) d.afreVariant = 'current_2019' },
  },
  {
    id: 'afre_caliber_all_current', label: '社融脉冲：全程现行口径（2022-02 起）', segments: ['inc6'],
    apply: (p) => { const d = p.factorDefs.find((x) => x.name === 'afre_impulse'); if (d) d.afreVariant = 'current_all' },
  },
  {
    id: 'afre_proxy_impulse', label: '社融脉冲构造：流量代理脉冲（起点 2019-01，比较从 2022-02 起）', segments: ['inc6'],
    apply: (p) => {
      const i = p.factorDefs.findIndex((x) => x.name === 'afre_impulse')
      if (i >= 0) p.factorDefs[i] = { ...FACTOR_DEFS.flow_proxy_impulse, historyStart: '2019-01' }
    },
  },
]

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------
// 落库
// ---------------------------------------------------------------------------
export interface RecordedRun {
  runId: string
  groupId: string
  segment: string
  variant: string
  strategy: string
  tsCode: string
  startDate: string
  endDate: string
  decisionStart: string | null
  isInSample: boolean
  paramsHash: string
  paramsJson: string
  result: StrategyResult
  storeSeries: boolean
}

const METRIC_KEYS: Array<keyof Metrics> = [
  'totalReturn', 'annReturn', 'mdd', 'calmar', 'sharpe', 'monthlyWinRate', 'avgPosition', 'annualTurnover', 'costDrag', 'days', 'years',
]

export function persistRuns(db: Database.Database, runs: RecordedRun[], now: Date): void {
  const createdAt = fmtDateTimeLocal(now)
  const insRun = db.prepare(
    `INSERT OR REPLACE INTO backtest_run (run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, decision_start,
       spec_version, params_hash, is_in_sample, params_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const delRes = db.prepare(`DELETE FROM backtest_result WHERE run_id = ?`)
  const insRes = db.prepare(`INSERT OR REPLACE INTO backtest_result (run_id, metric, period, value) VALUES (?, ?, ?, ?)`)
  db.transaction(() => {
    for (const r of runs) {
      insRun.run(
        r.runId, r.groupId, r.segment, r.variant, r.strategy, r.tsCode, r.result.dates[0] ?? r.startDate, r.result.dates[r.result.dates.length - 1] ?? r.endDate,
        r.decisionStart, SPEC_VERSION, r.paramsHash, r.isInSample ? 1 : 0, r.paramsJson, createdAt,
      )
      delRes.run(r.runId)
      for (const k of METRIC_KEYS) insRes.run(r.runId, k, '', r.result.metrics[k] as number | null)
      if (r.storeSeries) {
        for (const m of r.result.monthly) insRes.run(r.runId, 'monthly_return', m.month, m.ret)
        for (const y of r.result.yearly) insRes.run(r.runId, 'year_return', y.year, y.ret)
        for (const w of r.result.windowReturns) insRes.run(r.runId, 'window_return', `${w.label} ${w.from}~${w.to}`, w.ret)
      }
    }
  })()
}

export function persistJudgement(db: Database.Database, groupId: string, rows: JudgementRow[], now: Date): void {
  const at = fmtDateTimeLocal(now)
  const ins = db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    for (const r of rows) ins.run(groupId, r.segment, r.criterion, r.passed ? 1 : 0, r.detail, at)
  })()
}

// ---------------------------------------------------------------------------
// 结果结构（同时用于 JSON 报告）
// ---------------------------------------------------------------------------
export interface JudgementRow {
  segment: string
  criterion: string
  passed: boolean
  detail: string
}

export interface SensitivityRow {
  id: string
  label: string
  startDate: string
  endDate: string
  mdd: number
  calmar: number | null
  annReturn: number
  b1Mdd: number
  b2Mdd: number
  b2Calmar: number | null
  cond1: boolean
  cond2: boolean
  passed: boolean
}

export interface LeaveOneOutRow {
  removed: string
  removedNameZh: string
  mdd: number
  calmar: number | null
  annReturn: number
  passed: boolean
}

export interface SegmentRunJson {
  strategy: string
  variant: string
  runId: string
  startDate: string
  endDate: string
  metrics: Metrics
}

export interface SegmentResultJson {
  label: string
  reportOnly: boolean
  factors: string[]
  effectiveStartDecision: string | null
  runs: SegmentRunJson[]
  sensitivity: SensitivityRow[]
  leaveOneOut: LeaveOneOutRow[]
  weightPerturb: { runs: number; passed: number; required: number; passedRatio: number } | null
  paired?: Record<string, unknown> | null
}

export interface PairedJson {
  left: string
  right: string
  from: string
  to: string
  leftMetrics: Metrics
  rightMetrics: Metrics
  conditions?: { name: string; passed: boolean; detail: string }[]
  passed?: boolean
}

export interface SuiteJson {
  groupId: string
  mode: string
  generatedAt: string
  requestedEndDate: string
  tsCode: string
  modelEnd: string
  inSampleEnd: string
  oosStart: string
  specVersion: string
  methodology: Record<string, string | number>
  segments: Partial<Record<SegmentId, SegmentResultJson>>
  oos?: {
    windowStart: string
    windowEnd: string
    runs: SegmentRunJson[]
    paired?: PairedJson | null
  } | null
  /** 增量判定（六因子 vs 五因子同窗口，2020-01 起，全样本到截止日） */
  increment?: PairedJson | null
  judgement: JudgementRow[]
  verdict: { passed: boolean | null; conditions: Record<string, boolean>; note: string }
}

function metricsFromResult(r: StrategyResult): Metrics {
  return r.metrics
}

// ---------------------------------------------------------------------------
// 单段（样本内）评估
// ---------------------------------------------------------------------------
interface SegmentEvalOptions {
  isInSample: boolean
  groupId: string
  tsCode: string
  now: Date
  runs: RecordedRun[]
  withSensitivity: boolean
  withJudgement: boolean
  withLoo: boolean
  withWeights: boolean
  windowStartIdx?: number
  windowEndDate?: string
}

function runAndRecord(
  model: Model,
  opts: SegmentEvalOptions,
  optsRun: { segment: SegmentId; variant: string; strategy: string; params: RunParams; storeSeries?: boolean; strategyLabel?: string; windowStartIdx?: number; windowEndDate?: string; signalResult?: MainSignalResult },
): MainRun | null {
  const mr = runMain(model, optsRun.params, optsRun.segment, {
    strategyLabel: optsRun.strategyLabel ?? optsRun.strategy,
    windowStartIdx: optsRun.windowStartIdx,
    windowEndDate: optsRun.windowEndDate,
    signalResult: optsRun.signalResult,
  })
  if (!mr) return null
  opts.runs.push({
    runId: `${opts.groupId}:${optsRun.segment}:${optsRun.variant}:${optsRun.strategy}`,
    groupId: opts.groupId,
    segment: optsRun.segment,
    variant: optsRun.variant,
    strategy: optsRun.strategy,
    tsCode: mr.params.tsCode,
    startDate: mr.result.dates[0],
    endDate: mr.result.dates[mr.result.dates.length - 1],
    decisionStart: mr.effectiveStart,
    isInSample: opts.isInSample,
    paramsHash: mr.paramsHash,
    paramsJson: canonicalJson(mr.params),
    result: mr.result,
    storeSeries: optsRun.storeSeries ?? true,
  })
  return mr
}

function recordControl(
  model: Model,
  opts: SegmentEvalOptions,
  segment: SegmentId,
  variant: string,
  strategy: 'B1' | 'B2' | 'B3',
  ctl: StrategyResult,
  paramsForHash: RunParams,
): void {
  opts.runs.push({
    runId: `${opts.groupId}:${segment}:${variant}:${strategy}`,
    groupId: opts.groupId, segment, variant, strategy, tsCode: paramsForHash.tsCode,
    startDate: ctl.dates[0], endDate: ctl.dates[ctl.dates.length - 1], decisionStart: null, isInSample: opts.isInSample,
    paramsHash: paramsHash({ control: strategy, ...paramsForHash }),
    paramsJson: canonicalJson({ control: strategy, ...paramsForHash }),
    result: ctl, storeSeries: true,
  })
}

export function evaluateSegment(model: Model, seg: SegmentId, opts: SegmentEvalOptions): { json: SegmentResultJson; main?: MainRun; controls?: ControlsResult } {
  const segDef = SEGMENTS[seg]
  const base = baselineParams(seg)
  base.endDate = model.endLimit
  base.tsCode = opts.tsCode
  const endDateOverride = seg === 'ext4_proxy' ? lastTradingDayOfMonth(model.fullCal, segDef.lastMonth as string) ?? undefined : undefined
  const runs: SegmentRunJson[] = []
  const json: SegmentResultJson = {
    label: segDef.label, reportOnly: segDef.reportOnly, factors: segDef.factors.slice(),
    effectiveStartDecision: null, runs, sensitivity: [], leaveOneOut: [], weightPerturb: null, paired: null,
  }
  const pushRun = (strategy: string, variant: string, mr: MainRun): void => {
    const last = opts.runs[opts.runs.length - 1]
    runs.push({ strategy, variant, runId: last.runId, startDate: mr.result.dates[0], endDate: mr.result.dates[mr.result.dates.length - 1], metrics: mr.result.metrics })
  }

  // ---- 主策略（基线）----
  const mainSr = mainSignals(model, base, seg, endDateOverride)
  json.effectiveStartDecision = mainSr.effectiveStart
  const main = runAndRecord(model, opts, { segment: seg, variant: 'baseline', strategy: 'main', params: base, signalResult: mainSr, windowStartIdx: opts.windowStartIdx, windowEndDate: endDateOverride ?? opts.windowEndDate })
  if (!main) return { json }
  pushRun('main', 'baseline', main)
  const startIdx = main.windowStartIdx
  const endIdx = main.windowEndIdx
  const ctl = runControls(model, startIdx, endIdx, base.tsCode, base.prelistingDivRate, base.costRate)
  if (ctl) {
    recordControl(model, opts, seg, 'baseline', 'B1', ctl.B1, base)
    recordControl(model, opts, seg, 'baseline', 'B2', ctl.B2, base)
    recordControl(model, opts, seg, 'baseline', 'B3', ctl.B3, base)
    runs.push({ strategy: 'B1', variant: 'baseline', runId: `${opts.groupId}:${seg}:baseline:B1`, startDate: ctl.B1.dates[0], endDate: ctl.B1.dates[ctl.B1.dates.length - 1], metrics: ctl.B1.metrics })
    runs.push({ strategy: 'B2', variant: 'baseline', runId: `${opts.groupId}:${seg}:baseline:B2`, startDate: ctl.B2.dates[0], endDate: ctl.B2.dates[ctl.B2.dates.length - 1], metrics: ctl.B2.metrics })
    runs.push({ strategy: 'B3', variant: 'baseline', runId: `${opts.groupId}:${seg}:baseline:B3`, startDate: ctl.B3.dates[0], endDate: ctl.B3.dates[ctl.B3.dates.length - 1], metrics: ctl.B3.metrics })
  }
  // ---- A1：去掉风控叠加 ----
  {
    const p = cloneParams(base)
    p.overlay.enabled = false
    const mr = runAndRecord(model, opts, { segment: seg, variant: 'baseline', strategy: 'A1', params: p, windowStartIdx: startIdx, windowEndDate: endDateOverride ?? opts.windowEndDate, signalResult: mainSr })
    if (mr) pushRun('A1', 'baseline', mr)
  }
  // ---- A2：两融同向（仅含两融的段）----
  const marginIdx = base.factorDefs.findIndex((d) => d.name === 'margin_sentiment')
  if (marginIdx >= 0) {
    const p = cloneParams(base)
    p.factorDefs[marginIdx].direction = 1
    const mr = runAndRecord(model, opts, { segment: seg, variant: 'baseline', strategy: 'A2', params: p, windowStartIdx: startIdx, windowEndDate: endDateOverride ?? opts.windowEndDate })
    if (mr) pushRun('A2', 'baseline', mr)
  }

  // ---- 敏感性（§6.6）----
  if (opts.withSensitivity) {
    for (const v of SENSITIVITIES) {
      if (v.segments && !v.segments.includes(seg)) continue
      const p = cloneParams(base)
      v.apply(p)
      const mr = runAndRecord(model, opts, { segment: seg, variant: v.id, strategy: 'main', params: p, windowStartIdx: opts.windowStartIdx, windowEndDate: endDateOverride ?? opts.windowEndDate, storeSeries: false })
      if (!mr) continue
      runs.push({ strategy: 'main', variant: v.id, runId: `${opts.groupId}:${seg}:${v.id}:main`, startDate: mr.result.dates[0], endDate: mr.result.dates[mr.result.dates.length - 1], metrics: mr.result.metrics })
      const c = runControls(model, mr.windowStartIdx, mr.windowEndIdx, p.tsCode, p.prelistingDivRate, p.costRate)
      if (!c) continue
      recordControl(model, opts, seg, v.id, 'B1', c.B1, p)
      recordControl(model, opts, seg, v.id, 'B2', c.B2, p)
      const m = mr.result.metrics
      const cond1 = m.mdd < c.B2.metrics.mdd && m.mdd < c.B1.metrics.mdd
      const cond2 = m.calmar !== null && c.B2.metrics.calmar !== null && m.calmar > c.B2.metrics.calmar
      json.sensitivity.push({
        id: v.id, label: v.label, startDate: mr.result.dates[0], endDate: mr.result.dates[mr.result.dates.length - 1],
        mdd: m.mdd, calmar: m.calmar, annReturn: m.annReturn, b1Mdd: c.B1.metrics.mdd, b2Mdd: c.B2.metrics.mdd, b2Calmar: c.B2.metrics.calmar,
        cond1, cond2, passed: cond1 && cond2,
      })
    }
  }

  // ---- 逐因子删除（仅主回测段；剩 4 个按研究固定因子集：全部可用才出信号）----
  if (opts.withLoo && ctl) {
    for (let i = 0; i < base.factorDefs.length; i++) {
      const p = cloneParams(base)
      const removed = p.factorDefs[i]
      p.factorDefs = p.factorDefs.filter((_, j) => j !== i)
      p.minNormalN = p.factorDefs.length
      const mr = runAndRecord(model, opts, { segment: seg, variant: `loo:${removed.name}`, strategy: 'main', params: p, windowStartIdx: opts.windowStartIdx, windowEndDate: endDateOverride ?? opts.windowEndDate, storeSeries: false })
      if (!mr) continue
      runs.push({ strategy: 'main', variant: `loo:${removed.name}`, runId: `${opts.groupId}:${seg}:loo:${removed.name}:main`, startDate: mr.result.dates[0], endDate: mr.result.dates[mr.result.dates.length - 1], metrics: mr.result.metrics })
      const m = mr.result.metrics
      json.leaveOneOut.push({
        removed: removed.name, removedNameZh: removed.nameZh, mdd: m.mdd, calmar: m.calmar, annReturn: m.annReturn,
        passed: m.mdd < ctl.B2.metrics.mdd,
      })
    }
  }

  // ---- 权重扰动 200 次（仅主回测段）----
  if (opts.withWeights && ctl) {
    const rng = mulberry32(WEIGHT_PERTURB_SEED)
    let passed = 0
    for (let i = 0; i < WEIGHT_PERTURB_RUNS; i++) {
      const p = cloneParams(base)
      const raw = p.factorDefs.map(() => 0.8 + 0.4 * rng())
      const sum = raw.reduce((a, b) => a + b, 0)
      p.weights = raw.map((w) => w / sum)
      const res = runMain(model, p, seg, { windowStartIdx: startIdx, windowEndDate: endDateOverride ?? opts.windowEndDate })
      if (!res) continue
      const m = res.result.metrics
      if (m.mdd < ctl.B2.metrics.mdd && m.mdd < ctl.B1.metrics.mdd && m.calmar !== null && ctl.B2.metrics.calmar !== null && m.calmar > ctl.B2.metrics.calmar) passed++
    }
    const required = Math.ceil(WEIGHT_PERTURB_RUNS * 0.95)
    json.weightPerturb = { runs: WEIGHT_PERTURB_RUNS, passed, required, passedRatio: Number((passed / WEIGHT_PERTURB_RUNS).toFixed(4)) }
  }

  return { json, main, controls: ctl ?? undefined }
}

// ---------------------------------------------------------------------------
// 顶层：样本内 / 样本外 / 正式（两者 + 判定）
// ---------------------------------------------------------------------------

export interface BacktestSuiteOptions {
  mode: 'in' | 'out' | 'formal'
  endDate?: string
  tsCode?: string
  now?: Date
  groupId?: string
  persist?: boolean
  log?: (m: string) => void
  dbPath: string
}

export interface BacktestSuiteOutput {
  json: SuiteJson
  reportPath: string
  jsonPath: string
}

export function runBacktestSuite(opts: BacktestSuiteOptions): BacktestSuiteOutput {
  const now = opts.now ?? new Date()
  const log = opts.log ?? (() => undefined)
  const tsCode = opts.tsCode ?? MAIN_ETF
  const db = openDb(opts.dbPath)
  ensurePhase2Schema(db)
  try {
    const full = loadInputs(db)
    const fullCal = full.days
    const fund = loadFundData(db)
    const requestedEnd = opts.endDate ?? defaultRunEndDate(fullCal, now)
    const inSampleLast = fullCal[upperBound(fullCal, IN_SAMPLE_LAST_DATE) - 1]
    const groupId = opts.groupId ?? `bt-${opts.mode}-${compactDateTime(now)}`
    const persist = opts.persist !== false
    const runs: RecordedRun[] = []
    const judgement: JudgementRow[] = []
    const json: SuiteJson = {
      groupId, mode: opts.mode, generatedAt: fmtDateTimeLocal(now), requestedEndDate: requestedEnd, tsCode,
      modelEnd: '', inSampleEnd: inSampleLast, oosStart: OOS_START_DATE, specVersion: SPEC_VERSION,
      methodology: {
        decision: '每月最后一个交易日收盘后评估；信号 T 日收盘后生成，T+1 收盘调仓（执行价灵敏度为 T+1 开盘）',
        weights: '等权（权重扰动敏感性为 ±20% 内随机扰动并归一，200 次，固定种子 20261220）',
        annualization: `${SPEC_VERSION} 采用 244 个交易日/年；年化收益 = (期末/期初)^(244/交易日数) − 1`,
        mdd: '日频净值最大回撤（含初始建仓成本与现金腿收益）',
        calmar: '年化收益 ÷ |最大回撤|',
        sharpe: '日超额收益（减现金腿）均值 ÷ 样本标准差 × √244',
        turnover: '年换手 = Σ|Δ仓位| ÷ 2 ÷ 年数（单边）；单边成本 0.10% × |Δ仓位|，只计 ETF 腿',
        bootstrap: '3 个月一块、1000 次重采样、90% 置信区间（确定性种子）',
        cashLeg: '1Y 国债收益率（不晚于前一交易日）按自然日 / 365 计提',
        prelisting: 'ETF 上市前用沪深 300 价格指数日收益 + 固定股息率 2%/年（按 244 个交易日计提）；敏感性 0%、3%',
      },
      segments: {}, oos: null, judgement, verdict: { passed: null, conditions: {}, note: '' },
    }

    const inModel = makeModel(db, full, opts.mode === 'out' ? requestedEnd : inSampleLast, fund)
    const outModel = makeModel(db, full, requestedEnd, fund)

    // ---------- 样本内 ----------
    const needIn = opts.mode === 'in' || opts.mode === 'formal'
    const needOut = opts.mode === 'out' || opts.mode === 'formal'
    let main5In: { json: SegmentResultJson; main?: MainRun; controls?: ControlsResult } | undefined
    if (needIn) {
      json.modelEnd = inModel.endLimit
      log(`样本内回测：截止 ${inModel.endLimit}`)
      for (const seg of SEGMENT_ORDER) {
        const ev = evaluateSegment(inModel, seg, {
          isInSample: true, groupId, tsCode, now, runs,
          withSensitivity: true, withJudgement: seg === 'main5', withLoo: seg === 'main5', withWeights: seg === 'main5',
        })
        json.segments[seg] = ev.json
        if (seg === 'main5') main5In = ev
        log(`  ${seg} ${ev.json.label}：有效起点 ${ev.json.effectiveStartDecision ?? '-'}，运行 ${ev.json.runs.length} 条，敏感性 ${ev.json.sensitivity.length} 项`)
      }
      // 配对比较：六因子 vs 五因子（同窗口 2020-01 起）；代理脉冲扩展 vs 四因子扩展（同窗口 2009-07~2016-12）
      const inc = json.segments.inc6
      if (inc && main5In?.main && main5In.controls && inc.effectiveStartDecision) {
        const startDate = inc.runs.find((r) => r.strategy === 'main')?.startDate
        if (startDate) {
          const sIdx = lowerBound(inModel.inputs.days, startDate)
          // 用五因子同一套信号重放到与六因子相同的窗口起点
          const replay = runMain(inModel, baselineParams('main5'), 'main5', { windowStartIdx: sIdx, strategyLabel: 'main5_replayed' })
          const incMain = json.segments.inc6!.runs.find((r) => r.strategy === 'main')!
          if (replay) {
            const a = incMain.metrics
            const b = replay.result.metrics
            const cond1 = a.mdd <= 1.05 * b.mdd
            const cond2 = a.calmar !== null && b.calmar !== null && a.calmar >= 0.95 * b.calmar
            inc.paired = {
              left: 'inc6', right: 'main5', from: startDate, to: incMain.endDate,
              leftMetrics: a, rightMetrics: b,
              conditions: [
                { name: '加入社融后最大回撤 ≤ 主回测段的 1.05 倍', passed: cond1, detail: `${(a.mdd * 100).toFixed(2)}% vs 1.05×${(b.mdd * 100).toFixed(2)}%` },
                { name: '加入社融后 Calmar ≥ 主回测段的 0.95 倍', passed: cond2, detail: `${a.calmar?.toFixed(3) ?? '-'} vs 0.95×${b.calmar?.toFixed(3) ?? '-'}` },
              ],
              passed: cond1 && cond2,
            }
          }
        }
      }
      const ext = json.segments.ext4
      const proxy = json.segments.ext4_proxy
      if (ext && proxy) {
        const extMainRun = inModel ? runMain(inModel, baselineParams('ext4'), 'ext4') : null
        const proxyMain = proxy.runs.find((r) => r.strategy === 'main')
        if (extMainRun && proxyMain) {
          const extTo = lastTradingDayOfMonth(inModel.fullCal, '2016-12') as string
          const extWindowEndIdx = Math.min(inModel.inputs.days.length - 1, upperBound(inModel.inputs.days, extTo) - 1)
          const data = dataFor(inModel, tsCode, 0.02)
          const extSlice = simulateClose('ext4_slice', data, extMainRun.windowStartIdx, extWindowEndIdx, extMainRun.Wfull.slice(extMainRun.windowStartIdx, extWindowEndIdx + 1), 0.001)
          proxy.paired = {
            left: 'ext4_proxy', right: 'ext4', from: proxyMain.startDate, to: proxyMain.endDate,
            leftMetrics: proxyMain.metrics, rightMetrics: extSlice.metrics, passed: null,
          }
        }
      }
    }

    // ---------- 判定（样本内 1–4）----------
    if (needIn && main5In?.controls && main5In.main) {
      const segJson = json.segments.main5 as SegmentResultJson
      const m = main5In.main.result.metrics
      const b1 = main5In.controls.B1.metrics
      const b2 = main5In.controls.B2.metrics
      const c1 = m.mdd < b2.mdd && m.mdd < b1.mdd
      judgement.push({ segment: 'main5', criterion: '1_mdd_lt_B2_and_B1', passed: c1, detail: `主策略最大回撤 ${(m.mdd * 100).toFixed(2)}%；B2 ${(b2.mdd * 100).toFixed(2)}%；B1 ${(b1.mdd * 100).toFixed(2)}%` })
      const c2 = m.calmar !== null && b2.calmar !== null && m.calmar > b2.calmar
      judgement.push({ segment: 'main5', criterion: '2_calmar_gt_B2', passed: c2, detail: `主策略 Calmar ${m.calmar?.toFixed(3) ?? '-'}；B2 ${b2.calmar?.toFixed(3) ?? '-'}` })
      const failedSens = segJson.sensitivity.filter((s) => !s.passed)
      const wp = segJson.weightPerturb
      const c3 = failedSens.length <= 1 && Boolean(wp) && wp!.passed >= wp!.required
      judgement.push({
        segment: 'main5', criterion: '3_sensitivity_robust', passed: c3,
        detail: `敏感性 ${segJson.sensitivity.length} 项中未同时满足第 1、2 条的有 ${failedSens.length} 项（最多允许 1 项）：${failedSens.map((s) => s.id).join('、') || '无'}；权重扰动 ${wp?.passed ?? 0}/${wp?.runs ?? 0} 满足（要求 ≥ ${wp?.required ?? 0}）`,
      })
      const c4 = segJson.leaveOneOut.length > 0 && segJson.leaveOneOut.every((x) => x.passed)
      judgement.push({
        segment: 'main5', criterion: '4_leave_one_out_mdd_lt_B2', passed: c4,
        detail: segJson.leaveOneOut.map((x) => `去掉 ${x.removed}: MDD ${(x.mdd * 100).toFixed(2)}% ${x.passed ? '<' : '≥'} B2 ${(b2.mdd * 100).toFixed(2)}%`).join('；'),
      })
    }

    // ---------- 全样本增量判定（六因子 vs 五因子，同窗口 2020-01 起）与样本外 ----------
    if (needOut) {
      json.modelEnd = outModel.endLimit
      // 增量段判定：全样本（制度上增量检验用于决定实盘信号保留六因子还是回落五因子，不属于样本外通过条件）
      const incFullSr = mainSignals(outModel, baselineParams('inc6'), 'inc6')
      const incFull = runMain(outModel, baselineParams('inc6'), 'inc6', { signalResult: incFullSr })
      const main5FullSr = mainSignals(outModel, baselineParams('main5'), 'main5')
      const main5Full = runMain(outModel, baselineParams('main5'), 'main5', { signalResult: main5FullSr })
      if (incFull && main5Full) {
        const replay = runMain(outModel, baselineParams('main5'), 'main5', { windowStartIdx: incFull.windowStartIdx, signalResult: main5FullSr })
        if (replay) {
          const a = incFull.result.metrics
          const b = replay.result.metrics
          const cond1 = a.mdd <= 1.05 * b.mdd
          const cond2 = a.calmar !== null && b.calmar !== null && a.calmar >= 0.95 * b.calmar
          json.increment = {
            left: 'inc6', right: 'main5', from: incFull.result.dates[0], to: incFull.result.dates[incFull.result.dates.length - 1],
            leftMetrics: a, rightMetrics: b,
            conditions: [
              { name: '加入社融后最大回撤 ≤ 主回测段的 1.05 倍', passed: cond1, detail: `${(a.mdd * 100).toFixed(2)}% vs 1.05×${(b.mdd * 100).toFixed(2)}%` },
              { name: '加入社融后 Calmar ≥ 主回测段的 0.95 倍', passed: cond2, detail: `${a.calmar?.toFixed(3) ?? '-'} vs 0.95×${b.calmar?.toFixed(3) ?? '-'}` },
            ],
            passed: cond1 && cond2,
          }
          judgement.push({
            segment: 'inc6', criterion: 'increment_keep_afre', passed: cond1 && cond2,
            detail: `六因子相对五因子（全样本同窗口 ${incFull.result.dates[0]}~${incFull.result.dates[incFull.result.dates.length - 1]}）：最大回撤 ${(a.mdd * 100).toFixed(2)}% vs 1.05×${(b.mdd * 100).toFixed(2)}%，Calmar ${a.calmar?.toFixed(3) ?? '-'} vs 0.95×${b.calmar?.toFixed(3) ?? '-'} → ${cond1 && cond2 ? '保留社融（六因子）' : '社融降为展示指标，实盘按五因子出信号'}`,
          })
          runs.push({
            runId: `${groupId}:inc6:paired_full:main`, groupId, segment: 'inc6', variant: 'paired_full', strategy: 'main', tsCode: baselineParams('inc6').tsCode,
            startDate: incFull.result.dates[0], endDate: incFull.result.dates[incFull.result.dates.length - 1], decisionStart: incFull.effectiveStart, isInSample: false,
            paramsHash: incFull.paramsHash, paramsJson: canonicalJson(incFull.params), result: incFull.result, storeSeries: true,
          })
          runs.push({
            runId: `${groupId}:main5:paired_full:main`, groupId, segment: 'main5', variant: 'paired_full', strategy: 'main', tsCode: baselineParams('main5').tsCode,
            startDate: replay.result.dates[0], endDate: replay.result.dates[replay.result.dates.length - 1], decisionStart: main5Full.effectiveStart, isInSample: false,
            paramsHash: replay.paramsHash, paramsJson: canonicalJson(replay.params), result: replay.result, storeSeries: true,
          })
        }
      }
      const oosStartIdx = lowerBound(outModel.inputs.days, OOS_START_DATE)
      const oosEndIdx = outModel.inputs.days.length - 1
      log(`样本外回测：${outModel.inputs.days[oosStartIdx]} ~ ${outModel.inputs.days[oosEndIdx]}`)
      const base5 = baselineParams('main5')
      base5.endDate = outModel.endLimit
      base5.tsCode = tsCode
      const oosEval = { isInSample: false, groupId, tsCode, now, runs, withSensitivity: false, withJudgement: false, withLoo: false, withWeights: false }
      const mainOos = runAndRecord(outModel, oosEval, {
        segment: 'main5', variant: 'oos', strategy: 'main', params: base5, windowStartIdx: oosStartIdx, storeSeries: true,
      })
      if (mainOos) {
        const ctlOos = runControls(outModel, oosStartIdx, oosEndIdx, tsCode, base5.prelistingDivRate, base5.costRate)
        const oosRuns: SegmentRunJson[] = [{ strategy: 'main', variant: 'oos', runId: `${groupId}:main5:oos:main`, startDate: mainOos.result.dates[0], endDate: mainOos.result.dates[mainOos.result.dates.length - 1], metrics: mainOos.result.metrics }]
        let oosPair: PairedJson | null = null
        if (ctlOos) {
          for (const s of ['B1', 'B2', 'B3'] as const) {
            recordControl(outModel, oosEval, 'main5', 'oos', s, ctlOos[s], base5)
            oosRuns.push({ strategy: s, variant: 'oos', runId: `${groupId}:main5:oos:${s}`, startDate: ctlOos[s].dates[0], endDate: ctlOos[s].dates[ctlOos[s].dates.length - 1], metrics: ctlOos[s].metrics })
          }
          const m = mainOos.result.metrics
          const b2 = ctlOos.B2.metrics
          const cond1 = m.mdd < b2.mdd
          const cond2 = m.calmar !== null && b2.calmar !== null && m.calmar >= b2.calmar
          oosPair = {
            left: 'main5_oos', right: 'B2_oos', from: mainOos.result.dates[0], to: mainOos.result.dates[mainOos.result.dates.length - 1],
            leftMetrics: m, rightMetrics: b2,
            conditions: [
              { name: '样本外最大回撤 < B2', passed: cond1, detail: `${(m.mdd * 100).toFixed(2)}% vs ${(b2.mdd * 100).toFixed(2)}%` },
              { name: '样本外 Calmar ≥ B2', passed: cond2, detail: `${m.calmar?.toFixed(3) ?? '-'} vs ${b2.calmar?.toFixed(3) ?? '-'}` },
            ],
            passed: cond1 && cond2,
          }
          if (opts.mode === 'formal' || opts.mode === 'out') {
            judgement.push({ segment: 'main5', criterion: '5_out_of_sample', passed: cond1 && cond2, detail: `样本外 ${mainOos.result.dates[0]}~${mainOos.result.dates[mainOos.result.dates.length - 1]}：最大回撤 ${(m.mdd * 100).toFixed(2)}% vs B2 ${(b2.mdd * 100).toFixed(2)}%；Calmar ${m.calmar?.toFixed(3) ?? '-'} vs B2 ${b2.calmar?.toFixed(3) ?? '-'}` })
          }
        }
        json.oos = { windowStart: outModel.inputs.days[oosStartIdx], windowEnd: outModel.inputs.days[oosEndIdx], runs: oosRuns, paired: oosPair }
      }
    }

    // ---------- 总判定 ----------
    const condMap: Record<string, boolean> = {}
    for (const j of judgement) condMap[j.criterion] = j.passed
    if (opts.mode === 'formal') {
      const need = ['1_mdd_lt_B2_and_B1', '2_calmar_gt_B2', '3_sensitivity_robust', '4_leave_one_out_mdd_lt_B2', '5_out_of_sample']
      const passed = need.every((k) => condMap[k] === true)
      json.verdict = {
        passed,
        conditions: Object.fromEntries(need.map((k) => [k, condMap[k] === true])),
        note: passed
          ? '主回测段五条判定全部满足：通过。面板可展示建议仓位。'
          : '主回测段未全部满足五条判定：未通过，面板只展示各因子与综合分，不给建议仓位。',
      }
      judgement.push({ segment: 'main5', criterion: 'verdict_main_passed', passed, detail: json.verdict.note })
    } else if (opts.mode === 'in') {
      const need = ['1_mdd_lt_B2_and_B1', '2_calmar_gt_B2', '3_sensitivity_robust', '4_leave_one_out_mdd_lt_B2']
      const passed = need.every((k) => condMap[k] === true)
      json.verdict = { passed, conditions: Object.fromEntries(need.map((k) => [k, condMap[k] === true])), note: '样本内四条判定（第 5 条样本外尚未测试）；' + (passed ? '样本内四条满足。' : '样本内有未满足项。') }
    } else {
      json.verdict = { passed: condMap['5_out_of_sample'] === true, conditions: { '5_out_of_sample': condMap['5_out_of_sample'] === true }, note: '仅样本外（第 5 条）' }
    }

    // ---------- 落库 ----------
    if (persist) {
      persistRuns(db, runs, now)
      persistJudgement(db, groupId, judgement, now)
    }
    // ---------- 报告文件 ----------
    const outDir = path.join(path.dirname(opts.dbPath), 'phase2')
    fs.mkdirSync(outDir, { recursive: true })
    const suffix = opts.mode === 'formal' ? 'formal' : opts.mode === 'in' ? 'in-sample' : 'out-of-sample'
    const jsonPath = path.join(outDir, `backtest-${suffix}.json`)
    const reportPath = path.join(outDir, `backtest-report-${suffix}.md`)
    fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2), 'utf8')
    fs.writeFileSync(reportPath, renderMarkdown(json), 'utf8')
    return { json, reportPath, jsonPath }
  } finally {
    db.close()
  }
}

export function pct(x: number | null | undefined, digits = 2): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  return `${(x * 100).toFixed(digits)}%`
}

export function num(x: number | null | undefined, digits = 3): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  return x.toFixed(digits)
}

function metricsRow(r: SegmentRunJson): string {
  const m = r.metrics
  return `| ${r.strategy} | ${pct(m.totalReturn)} | ${pct(m.annReturn)} | ${pct(m.mdd)} | ${num(m.calmar)} | ${num(m.sharpe, 2)} | ${pct(m.monthlyWinRate, 1)} | ${pct(m.avgPosition, 1)} | ${num(m.annualTurnover, 2)} | ${pct(m.costDrag)} |`
}

/** 生成 Markdown 回测报告（与 JSON 同源） */
export function renderMarkdown(json: SuiteJson): string {
  const L: string[] = []
  L.push(`# A股宏观多因子分析系统 · 回测报告（${json.specVersion}）`)
  L.push('')
  L.push(`- 生成时间：${json.generatedAt}；运行组：\`${json.groupId}\`；模式：\`${json.mode}\``)
  L.push(`- 截止日：请求 ${json.requestedEndDate}；模型数据截至 ${json.modelEnd}；样本内结束 ${json.inSampleEnd}；样本外起点 ${json.oosStart}`)
  L.push(`- 主标的：${json.tsCode} 全收益（ETF 复权价；上市前沪深300价格指数+固定股息）；现金腿：1Y 国债收益率`)
  L.push(`- 规格：docs/factor-spec-v1.md（冻结）`)
  L.push('')
  const segs: SegmentId[] = ['ext4', 'main5', 'inc6', 'ext4_proxy']
  for (const seg of segs) {
    const s = json.segments[seg]
    if (!s) continue
    L.push(`## ${s.label}（${seg}）${s.reportOnly ? ' — 只报告，不设判定' : ''}`)
    L.push('')
    L.push(`- 因子集：${s.factors.join('、')}；有效起点决策日：${s.effectiveStartDecision ?? '—'}`)
    L.push('')
    L.push('| 策略/对照 | 累计 | 年化 | 最大回撤 | Calmar | Sharpe | 月胜率 | 平均仓位 | 年换手 | 成本拖累 |')
    L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for (const r of s.runs) {
      if (r.variant === 'baseline') L.push(metricsRow(r))
    }
    L.push('')
    if (s.sensitivity.length) {
      L.push('**敏感性（§6.6，每次只改一项；与同窗口的 B1/B2 比较）**')
      L.push('')
      L.push('| 项目 | 区间 | 最大回撤 | Calmar | 同窗口 B2 回撤 | 同窗口 B2 Calmar | 满足 1、2 条 |')
      L.push('|---|---|---:|---:|---:|---:|:---:|')
      for (const x of s.sensitivity) {
        L.push(`| ${x.label} | ${x.startDate}~${x.endDate} | ${pct(x.mdd)} | ${num(x.calmar)} | ${pct(x.b2Mdd)} | ${num(x.b2Calmar)} | ${x.passed ? '✔' : '✘'} |`)
      }
      L.push('')
    }
    if (s.leaveOneOut.length) {
      L.push('**逐因子删除（剩 4 个按研究固定因子集：全部可用才出信号；比较 B2 最大回撤）**')
      L.push('')
      L.push('| 去掉 | 最大回撤 | Calmar | 年化 | 最大回撤 < B2 |')
      L.push('|---|---:|---:|---:|:---:|')
      for (const x of s.leaveOneOut) L.push(`| ${x.removedNameZh}（${x.removed}） | ${pct(x.mdd)} | ${num(x.calmar)} | ${pct(x.annReturn)} | ${x.passed ? '✔' : '✘'} |`)
      L.push('')
    }
    if (s.weightPerturb) {
      const w = s.weightPerturb
      L.push(`**权重扰动**：${w.runs} 次（各因子权重 ±20% 内随机扰动并归一），同时满足第 1、2 条 ${w.passed}/${w.runs}（${pct(w.passedRatio, 1)}；要求 ≥ ${w.required}，即 95%）。`)
      L.push('')
    }
    if (s.paired) {
      const p = s.paired as unknown as PairedJson
      L.push(`**配对比较（${p.left} vs ${p.right}，${p.from}~${p.to}）**`)
      L.push('')
      L.push(`- ${p.left}：最大回撤 ${pct(p.leftMetrics.mdd)}，Calmar ${num(p.leftMetrics.calmar)}，年化 ${pct(p.leftMetrics.annReturn)}`)
      L.push(`- ${p.right}：最大回撤 ${pct(p.rightMetrics.mdd)}，Calmar ${num(p.rightMetrics.calmar)}，年化 ${pct(p.rightMetrics.annReturn)}`)
      for (const c of p.conditions ?? []) L.push(`- ${c.passed ? '✔' : '✘'} ${c.name}：${c.detail}`)
      if (p.passed !== null && p.passed !== undefined) L.push(`- 结论：${p.passed ? '满足' : '不满足'}`)
      L.push('')
    }
  }
  if (json.increment) {
    const p = json.increment
    L.push(`## 增量判定：六因子相对五因子（全样本同窗口 ${p.from}~${p.to}）`)
    L.push('')
    L.push(`- 六因子（inc6）：最大回撤 ${pct(p.leftMetrics.mdd)}，Calmar ${num(p.leftMetrics.calmar)}，年化 ${pct(p.leftMetrics.annReturn)}，Sharpe ${num(p.leftMetrics.sharpe, 2)}`)
    L.push(`- 五因子（main5 同窗口）：最大回撤 ${pct(p.rightMetrics.mdd)}，Calmar ${num(p.rightMetrics.calmar)}，年化 ${pct(p.rightMetrics.annReturn)}，Sharpe ${num(p.rightMetrics.sharpe, 2)}`)
    for (const c of p.conditions ?? []) L.push(`- ${c.passed ? '✔' : '✘'} ${c.name}：${c.detail}`)
    L.push(`- 结论：${p.passed ? '满足，社融保留在实盘信号里（六因子）' : '不满足，社融降为展示指标，实盘按五因子出信号'}`)
    L.push('')
  }
  if (json.oos) {
    L.push('## 样本外（2024-01-01 ~ 截止日）')
    L.push('')
    L.push('| 策略/对照 | 累计 | 年化 | 最大回撤 | Calmar | Sharpe | 月胜率 | 平均仓位 | 年换手 | 成本拖累 |')
    L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for (const r of json.oos.runs) L.push(metricsRow(r))
    L.push('')
    if (json.oos.paired) {
      const p = json.oos.paired
      for (const c of p.conditions ?? []) L.push(`- ${c.passed ? '✔' : '✘'} ${c.name}：${c.detail}`)
      L.push('')
    }
  }
  L.push('## 判定')
  L.push('')
  for (const j of json.judgement) {
    L.push(`- ${j.passed ? '✔' : '✘'} **${j.criterion}**（${j.segment}）：${j.detail}`)
  }
  L.push('')
  L.push(`**结论**：${json.verdict.note}`)
  L.push('')
  L.push('> 口径与局限：历史数据为数据源当前修订终值，不是当时初值（§3.4）；两年的样本外区间只测一次，不用于改参数；前视偏差已按 v_macro_pit 的 +1 交易日缓冲规避；具体参数见 backtest_run.params_json 与 backtest_result。')
  L.push('')
  return L.join('\n')
}
