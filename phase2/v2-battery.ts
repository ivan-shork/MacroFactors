/**
 * factor-spec-v2 预登记验证电池（docs/factor-spec-v2.md §4、§8）：
 * - 主段 2016-03-01~2023-12-29：候选（固定五成 + MA200 叠加）+ B1/B2/B3；
 * - 扩展段 2009-07-01~2023-12-29：候选 + B1/B2（只报告）；
 * - 10 项冻结敏感性（各与同窗 B2 比）；
 * - bootstrap（日历季度块、1000 次、种子 20261221、90% CI 最近秩 sorted[50]/sorted[950]）；
 * - 换标的 510050.SH / 510880.SH 各自主段（候选 + B1/B2/B3）；
 * - 判定 v2_1…v2_5 + v2_battery_passed 落 backtest_judgement；刷新 panel_state；写报告文件。
 * 纪律：只允许样本内（截止不晚于 2023-12-29），--v2 与 --sample=out/formal 同用硬报错（v2Guard）。
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'
import { openDb } from '../electron/database'
import { ensurePhase2Schema } from './ddl'
import { loadFundData, MAIN_ETF } from './etf'
import { loadInputs } from './panel'
import { dataFor, getAsset, makeModel, runControls, type Model } from './backtest-suite'
import { simulateB2, type BacktestData, type Metrics, type StrategyResult } from './backtest'
import { lowerBound, upperBound } from './calendar'
import {
  computeOverlayV2,
  monthEndFlagsForDays,
  simulateV2Candidate,
  v2BaselineParams,
  v2CanonicalJson,
  v2Guard,
  v2OverlayParams,
  v2ParamsHash,
  V2_BOOTSTRAP_ANN_LOWER_MIN,
  V2_EXT_START,
  V2_MAIN_END,
  V2_MAIN_START,
  V2_SENSITIVITIES,
  V2_SPEC_VERSION,
  type V2Params,
  type V2SensitivityDef,
} from './v2-spec'
import { v2BlockBootstrap, type V2BootstrapResult } from './v2-bootstrap'
import { refreshPanelState } from './panel-state'

export const V2_TICKER_SWITCH = ['510050.SH', '510880.SH'] as const

export interface V2JudgementRow {
  segment: string
  criterion: string
  passed: boolean
  detail: string
}

export interface V2SensitivityResult {
  id: string
  label: string
  candidate: Metrics
  b2: Metrics
  passed: boolean
  detail: string
}

export interface V2TickerResult {
  tsCode: string
  candidate: Metrics
  B1: Metrics
  B2: Metrics
  B3: Metrics
  passed: boolean
  detail: string
}

export interface V2ReportJson {
  groupId: string
  mode: 'v2-in-sample'
  generatedAt: string
  specVersion: string
  paramsHash: string
  params: V2Params
  tsCode: string
  windows: {
    main: { startDate: string; endDate: string; days: number }
    ext: { startDate: string; endDate: string; days: number }
  }
  main: { candidate: Metrics; B1: Metrics; B2: Metrics; B3: Metrics }
  ext: { candidate: Metrics; B1: Metrics; B2: Metrics }
  sensitivity: V2SensitivityResult[]
  bootstrap: V2BootstrapResult
  tickerSwitch: V2TickerResult[]
  judgements: V2JudgementRow[]
  verdict: {
    passed: boolean
    failedCriteria: string[]
    executableLayer: 'candidate' | 'b2_fallback'
    fallbackApplied: boolean
    note: string
  }
  methodology: Record<string, string>
}

export interface V2TickerReportJson {
  groupId: string
  mode: 'v2-in-sample-ticker'
  generatedAt: string
  specVersion: string
  paramsHash: string
  params: V2Params
  tsCode: string
  window: { startDate: string; endDate: string; days: number }
  runs: { candidate: Metrics; B1: Metrics; B2: Metrics; B3: Metrics }
  condition: { passed: boolean; detail: string }
}

export interface V2BacktestOptions {
  /** 由 CLI 传入；非 'in' 时硬报错（默认 in） */
  mode?: 'in' | 'out' | 'formal'
  endDate?: string
  tsCode?: string
  now?: Date
  groupId?: string
  persist?: boolean
  log?: (m: string) => void
  dbPath: string
}

export interface V2BacktestOutput {
  json: V2ReportJson | V2TickerReportJson
  reportPath: string
  jsonPath: string
  tickerReports?: Array<{ tsCode: string; reportPath: string; jsonPath: string }>
}

function pct(x: number | null | undefined, digits = 2): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  return `${(x * 100).toFixed(digits)}%`
}

function num(x: number | null | undefined, digits = 3): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  return x.toFixed(digits)
}

function pp(x: number, digits = 2): string {
  const v = x * 100
  const s = Math.abs(v).toFixed(digits)
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}pp`
}

function compareCandidateToB2(c: Metrics, b2: Metrics): { mddLt: boolean; calmarGt: boolean; ok: boolean } {
  const mddLt = c.mdd < b2.mdd
  const calmarGt = c.calmar !== null && b2.calmar !== null && c.calmar > b2.calmar
  return { mddLt, calmarGt, ok: mddLt && calmarGt }
}

function compareCandidateToB2AndB1(c: Metrics, b2: Metrics, b1: Metrics): { mddLt: boolean; calmarGt: boolean; ok: boolean } {
  const mddLt = c.mdd < b2.mdd && c.mdd < b1.mdd
  const calmarGt = c.calmar !== null && b2.calmar !== null && c.calmar > b2.calmar
  return { mddLt, calmarGt, ok: mddLt && calmarGt }
}

export interface V2JudgementInputs {
  main: { candidate: Metrics; B1: Metrics; B2: Metrics }
  sensitivity: Array<{ id: string; candidate: Metrics; b2: Metrics }>
  bootstrap: Pick<V2BootstrapResult, 'ci'>
  tickers: Array<{ tsCode: string; candidate: Metrics; B1: Metrics; B2: Metrics }>
}

/** 判定①–⑤ + v2_battery_passed 的纯推导（§4.4；fail-closed：Calmar 无定义则该条不通过） */
export function deriveV2Judgements(inp: V2JudgementInputs): V2JudgementRow[] {
  const rows: V2JudgementRow[] = []
  const c = inp.main.candidate
  const b2 = inp.main.B2
  const b1 = inp.main.B1

  const c1 = compareCandidateToB2AndB1(c, b2, b1)
  rows.push({
    segment: 'main5',
    criterion: 'v2_1_mdd_lt_B2_and_B1',
    passed: c1.ok,
    detail: `候选最大回撤 ${pct(c.mdd)}；B2 ${pct(b2.mdd)}；B1 ${pct(b1.mdd)}（要求候选同时小于 B2 与 B1）`,
  })

  const c2 = c.calmar !== null && b2.calmar !== null && c.calmar > b2.calmar
  rows.push({
    segment: 'main5',
    criterion: 'v2_2_calmar_gt_B2',
    passed: c2,
    detail: `候选 Calmar ${c.calmar === null ? '无定义（fail-closed）' : num(c.calmar)}；B2 ${b2.calmar === null ? '无定义（fail-closed）' : num(b2.calmar)}（要求候选严格高于 B2）`,
  })

  const sens = inp.sensitivity.map((s) => ({ id: s.id, ok: compareCandidateToB2(s.candidate, s.b2).ok }))
  const failed = sens.filter((s) => !s.ok)
  const c3 = failed.length <= 1
  rows.push({
    segment: 'main5',
    criterion: 'v2_3_sensitivity_robust',
    passed: c3,
    detail: `敏感性 ${sens.length} 项中不满足「MDD < 同窗 B2 且 Calmar > 同窗 B2」的有 ${failed.length} 项（最多允许 1 项）：${failed.map((s) => s.id).join('、') || '无'}`,
  })

  const annLow = inp.bootstrap.ci.annLow
  const mddHigh = inp.bootstrap.ci.mddHigh
  const c4 = mddHigh < 0 && annLow >= V2_BOOTSTRAP_ANN_LOWER_MIN - 1e-12
  rows.push({
    segment: 'main5',
    criterion: 'v2_4_bootstrap',
    passed: c4,
    detail: `年化差（候选−B2）90% CI [${pp(inp.bootstrap.ci.annLow)}, ${pp(inp.bootstrap.ci.annHigh)}]，要求下界 ≥ −1.00pp：${annLow >= V2_BOOTSTRAP_ANN_LOWER_MIN - 1e-12 ? '满足' : '不满足'}；回撤差（候选−B2）90% CI [${pp(inp.bootstrap.ci.mddLow)}, ${pp(mddHigh)}]，要求上界 < 0：${mddHigh < 0 ? '满足' : '不满足'}`,
  })

  const tickerRes = inp.tickers.map((t) => ({
    tsCode: t.tsCode,
    ...compareCandidateToB2AndB1(t.candidate, t.B2, t.B1),
  }))
  const c5 = inp.tickers.length === 2 && tickerRes.every((t) => t.ok)
  rows.push({
    segment: 'main5',
    criterion: 'v2_5_ticker_switch',
    passed: c5,
    detail:
      inp.tickers
        .map(
          (t, i) =>
            `${t.tsCode}：候选 MDD ${pct(t.candidate.mdd)} vs B2 ${pct(t.B2.mdd)} / B1 ${pct(t.B1.mdd)}，Calmar ${t.candidate.calmar === null ? '无定义' : num(t.candidate.calmar)} vs B2 ${t.B2.calmar === null ? '无定义' : num(t.B2.calmar)} → ${tickerRes[i].ok ? '满足' : '不满足'}`,
        )
        .join('；') + '（要求 510050 与 510880 均满足 MDD < B2 且 < B1、Calmar > B2）',
  })

  const need = ['v2_1_mdd_lt_B2_and_B1', 'v2_2_calmar_gt_B2', 'v2_3_sensitivity_robust', 'v2_4_bootstrap', 'v2_5_ticker_switch']
  const failedCriteria = rows.filter((r) => !r.passed).map((r) => r.criterion)
  const batteryPassed = need.every((k) => rows.some((r) => r.criterion === k && r.passed))
  rows.push({
    segment: 'main5',
    criterion: 'v2_battery_passed',
    passed: batteryPassed,
    detail: batteryPassed
      ? 'v2 电池五条判定全部满足：通过；可执行层候选进入向前纸面跟踪期（24 个月），跟踪达标前仅为基线参考。'
      : `v2 电池未通过（未满足：${failedCriteria.join('、') || '—'}）→ 按 factor-spec-v2 §2.5 无裁量退回纯固定五成（B2）；禁止调参重测，再试走 v3。`,
  })
  return rows
}

// ---------------------------------------------------------------------------
// 单窗口运行辅助
// ---------------------------------------------------------------------------
interface WindowRuns {
  startIdx: number
  endIdx: number
  candidate: StrategyResult
  B1: StrategyResult
  B2: StrategyResult
  B3: StrategyResult
  data: BacktestData
  overlayState: Record<string, boolean>
  monthEnd: boolean[]
}

function windowRange(model: Model, startDate: string, endDate: string): { startIdx: number; endIdx: number } {
  const days = model.inputs.days
  const startIdx = lowerBound(days, startDate)
  const endIdx = upperBound(days, endDate) - 1
  if (startIdx > endIdx || startIdx >= days.length) throw new Error(`v2 窗口为空：${startDate}~${endDate}`)
  return { startIdx, endIdx }
}

function baselineWindow(
  model: Model,
  tsCode: string,
  params: V2Params,
  startDate: string,
  endDate: string,
): WindowRuns {
  const days = model.inputs.days
  const { startIdx, endIdx } = windowRange(model, startDate, endDate)
  const data = dataFor(model, tsCode, params.prelisting_div)
  const overlayState = computeOverlayV2(days, model.inputs.indexClose, v2OverlayParams(params))
  const monthEnd = monthEndFlagsForDays(days, model.fullCal)
  const cand = simulateV2Candidate('candidate', data, startIdx, endIdx, overlayState, params, { monthEnd })
  const ctl = runControls(model, startIdx, endIdx, tsCode, params.prelisting_div, params.cost_rate)
  if (!ctl) throw new Error('v2 对照 B1/B2/B3 无法运行')
  return {
    startIdx,
    endIdx,
    candidate: cand.result,
    B1: ctl.B1,
    B2: ctl.B2,
    B3: ctl.B3,
    data,
    overlayState,
    monthEnd,
  }
}

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------
const METRIC_KEYS: Array<keyof Metrics> = [
  'totalReturn', 'annReturn', 'mdd', 'calmar', 'sharpe', 'monthlyWinRate', 'avgPosition', 'annualTurnover', 'costDrag', 'days', 'years',
]

interface V2RecordedRun {
  runId: string
  groupId: string
  segment: string
  variant: string
  strategy: string
  tsCode: string
  startDate: string
  endDate: string
  decisionStart: string | null
  paramsHash: string
  paramsJson: string
  result: StrategyResult
  storeSeries: boolean
}

function persistV2Runs(db: Database.Database, runs: V2RecordedRun[], now: Date): void {
  const createdAt = fmtDateTimeLocal(now)
  const insRun = db.prepare(
    `INSERT OR REPLACE INTO backtest_run (run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, decision_start,
       spec_version, params_hash, is_in_sample, params_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
  const delRes = db.prepare(`DELETE FROM backtest_result WHERE run_id = ?`)
  const insRes = db.prepare(`INSERT OR REPLACE INTO backtest_result (run_id, metric, period, value) VALUES (?, ?, ?, ?)`)
  db.transaction(() => {
    for (const r of runs) {
      insRun.run(
        r.runId, r.groupId, r.segment, r.variant, r.strategy, r.tsCode,
        r.result.dates[0] ?? r.startDate, r.result.dates[r.result.dates.length - 1] ?? r.endDate,
        r.decisionStart, V2_SPEC_VERSION, r.paramsHash, r.paramsJson, createdAt,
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

function persistV2Judgement(db: Database.Database, groupId: string, rows: V2JudgementRow[], now: Date): void {
  const at = fmtDateTimeLocal(now)
  const ins = db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    for (const r of rows) ins.run(groupId, r.segment, r.criterion, r.passed ? 1 : 0, r.detail, at)
  })()
}

// ---------------------------------------------------------------------------
// 运行入口
// ---------------------------------------------------------------------------
function tickerResultFrom(runs: WindowRuns, tsCode: string): V2TickerResult {
  const cmp = compareCandidateToB2AndB1(runs.candidate.metrics, runs.B2.metrics, runs.B1.metrics)
  return {
    tsCode,
    candidate: runs.candidate.metrics,
    B1: runs.B1.metrics,
    B2: runs.B2.metrics,
    B3: runs.B3.metrics,
    passed: cmp.ok,
    detail: `${tsCode}：候选 MDD ${pct(runs.candidate.metrics.mdd)} vs B2 ${pct(runs.B2.metrics.mdd)} / B1 ${pct(runs.B1.metrics.mdd)}，Calmar ${num(runs.candidate.metrics.calmar)} vs B2 ${num(runs.B2.metrics.calmar)} → ${cmp.ok ? '满足' : '不满足'}`,
  }
}

function metricsRow(name: string, m: Metrics): string {
  return `| ${name} | ${pct(m.totalReturn)} | ${pct(m.annReturn)} | ${pct(m.mdd)} | ${num(m.calmar)} | ${num(m.sharpe, 2)} | ${pct(m.monthlyWinRate, 1)} | ${pct(m.avgPosition, 1)} | ${num(m.annualTurnover, 2)} | ${pct(m.costDrag)} |`
}

const TABLE_HEAD = [
  '| 策略/对照 | 累计 | 年化 | 最大回撤 | Calmar | Sharpe | 月胜率 | 平均仓位 | 年换手 | 成本拖累 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
]

export function renderV2MainMarkdown(json: V2ReportJson): string {
  const L: string[] = []
  L.push(`# A股宏观多因子分析系统 · v2 电池报告（${json.specVersion} · 样本内）`)
  L.push('')
  L.push(`- 生成时间：${json.generatedAt}；运行组：\`${json.groupId}\`；模式：\`${json.mode}\``)
  L.push(`- 参数冻结（params_hash \`${json.paramsHash}\`）：${JSON.stringify(json.params)}`)
  L.push(`- 样本窗口：主段 ${json.windows.main.startDate}~${json.windows.main.endDate}（${json.windows.main.days} 个交易日）；扩展段 ${json.windows.ext.startDate}~${json.windows.ext.endDate}（${json.windows.ext.days} 个交易日，只报告）`)
  L.push('- 样本外纪律：本报告只含样本内（截止不晚于 2023-12-29）；2024-01-02 起样本外已被 v1 消耗，v2 可执行层严禁触及。')
  L.push('- 预登记：敏感性清单、判定阈值与 bootstrap 种子（20261221）首跑后不得更改；任一判定不过 → 无裁量退回纯固定五成（B2），禁止调参重测。')
  L.push('')
  L.push(`## 主段（${json.tsCode}）`)
  L.push('')
  L.push(...TABLE_HEAD)
  L.push(metricsRow('candidate（固定五成 + MA200 叠加）', json.main.candidate))
  L.push(metricsRow('B1 买入持有', json.main.B1))
  L.push(metricsRow('B2 固定五成（主对照）', json.main.B2))
  L.push(metricsRow('B3 200 日均线择时', json.main.B3))
  L.push('')
  L.push('## 扩展段（只报告，不进判定）')
  L.push('')
  L.push(...TABLE_HEAD)
  L.push(metricsRow('candidate', json.ext.candidate))
  L.push(metricsRow('B1', json.ext.B1))
  L.push(metricsRow('B2', json.ext.B2))
  L.push('')
  L.push('## 敏感性（§4.2，10 项；各与同窗 B2 比：MDD < 同窗 B2 且 Calmar > 同窗 B2）')
  L.push('')
  L.push('| # | id | 改动 | 候选 MDD | 候选 Calmar | B2 MDD | B2 Calmar | 满足 |')
  L.push('|---|---|---|---:|---:|---:|---:|:---:|')
  json.sensitivity.forEach((s, i) => {
    L.push(
      `| ${i + 1} | ${s.id} | ${s.label} | ${pct(s.candidate.mdd)} | ${num(s.candidate.calmar)} | ${pct(s.b2.mdd)} | ${num(s.b2.calmar)} | ${s.passed ? '✔' : '✘'} |`,
    )
  })
  L.push('')
  L.push('## bootstrap（§4.3，日历季度块 32 块、1000 次、90% CI 最近秩 sorted[50]/sorted[950]、种子 20261221）')
  L.push('')
  const bt = json.bootstrap
  L.push(`- 窗口：${bt.window.startDate}~${bt.window.endDate}（${bt.window.days} 个交易日）；块数 ${bt.method.blocks}；RNG 种子 ${bt.method.seed}；次数 ${bt.method.runs}`)
  L.push(`- 年化差（候选−B2）：点估计 ${pp(bt.point.annDiff)}，90% CI [${pp(bt.ci.annLow)}, ${pp(bt.ci.annHigh)}]（要求下界 ≥ −1.00pp）`)
  L.push(`- 回撤差（候选−B2）：点估计 ${pp(bt.point.mddDiff)}，90% CI [${pp(bt.ci.mddLow)}, ${pp(bt.ci.mddHigh)}]（要求上界 < 0）`)
  L.push(`- 点估计对照：候选年化 ${pct(bt.point.candidateAnn)} / MDD ${pct(bt.point.candidateMdd)}；B2 年化 ${pct(bt.point.b2Ann)} / MDD ${pct(bt.point.b2Mdd)}`)
  L.push('')
  L.push('## 换标的复核（§4.1，主段同窗口：510050.SH、510880.SH）')
  L.push('')
  for (const t of json.tickerSwitch) {
    L.push(`### ${t.tsCode}`)
    L.push('')
    L.push(...TABLE_HEAD)
    L.push(metricsRow('candidate', t.candidate))
    L.push(metricsRow('B1', t.B1))
    L.push(metricsRow('B2', t.B2))
    L.push(metricsRow('B3', t.B3))
    L.push('')
    L.push(`- 条件（MDD < B2 且 < B1、Calmar > B2）：${t.passed ? '✔ 满足' : '✘ 不满足'} — ${t.detail}`)
    L.push('')
  }
  L.push('## 判定（§4.4）')
  L.push('')
  for (const j of json.judgements) {
    L.push(`- ${j.passed ? '✔' : '✘'} **${j.criterion}**（${j.segment}）：${j.detail}`)
  }
  L.push('')
  L.push(`**结论**：${json.verdict.note}`)
  L.push(`- 可执行层：${json.verdict.executableLayer === 'b2_fallback' ? '退回纯固定五成（B2），叠加移除' : '候选（固定五成 + MA200 叠加）'}`)
  L.push('')
  return L.join('\n')
}

export function renderV2TickerMarkdown(json: V2TickerReportJson): string {
  const L: string[] = []
  L.push(`# A股宏观多因子分析系统 · v2 电池换标的报告（${json.tsCode} · 样本内）`)
  L.push('')
  L.push(`- 生成时间：${json.generatedAt}；运行组：\`${json.groupId}\``)
  L.push(`- 参数冻结（params_hash \`${json.paramsHash}\`）：${JSON.stringify(json.params)}`)
  L.push(`- 窗口：${json.window.startDate}~${json.window.endDate}（${json.window.days} 个交易日）；只样本内`)
  L.push('')
  L.push(...TABLE_HEAD)
  L.push(metricsRow('candidate', json.runs.candidate))
  L.push(metricsRow('B1', json.runs.B1))
  L.push(metricsRow('B2', json.runs.B2))
  L.push(metricsRow('B3', json.runs.B3))
  L.push('')
  L.push(`- 换标的条件（MDD < B2 且 < B1、Calmar > B2）：${json.condition.passed ? '✔ 满足' : '✘ 不满足'} — ${json.condition.detail}`)
  L.push('')
  return L.join('\n')
}

function reportPaths(dbPath: string, tsCode?: string): { jsonPath: string; reportPath: string } {
  const outDir = path.join(path.dirname(dbPath), 'phase2')
  const suffix = tsCode ? `-${tsCode}` : ''
  return {
    jsonPath: path.join(outDir, `backtest-report-v2-in-sample${suffix}.json`),
    reportPath: path.join(outDir, `backtest-report-v2-in-sample${suffix}.md`),
  }
}

export function runV2Backtest(opts: V2BacktestOptions): V2BacktestOutput {
  const mode = opts.mode ?? 'in'
  v2Guard(mode, true, opts.endDate)
  const now = opts.now ?? new Date()
  const log = opts.log ?? (() => undefined)
  const tsCode = opts.tsCode ?? MAIN_ETF
  const endLimit = opts.endDate ?? V2_MAIN_END
  if (endLimit > V2_MAIN_END) throw new Error(`factor-spec-v2：可执行层运行截止日不得晚于 ${V2_MAIN_END}`)
  const db = openDb(opts.dbPath)
  ensurePhase2Schema(db)
  try {
    const full = loadInputs(db)
    const fund = loadFundData(db)
    const model = makeModel(db, full, endLimit, fund)
    const groupId = opts.groupId ?? `bt-v2-in-${compactDateTime(now)}`
    const persist = opts.persist !== false
    const base = v2BaselineParams(tsCode)
    const baseMain = v2BaselineParams(MAIN_ETF)

    // ---------- 显式换标的单跑（--ts=510050.SH / 510880.SH）：只算该标的主段 + B1/B2/B3 并写该标报告 ----------
    if (tsCode !== MAIN_ETF) {
      const runs = baselineWindow(model, tsCode, base, V2_MAIN_START, endLimit)
      const tr = tickerResultFrom(runs, tsCode)
      const json: V2TickerReportJson = {
        groupId,
        mode: 'v2-in-sample-ticker',
        generatedAt: fmtDateTimeLocal(now),
        specVersion: V2_SPEC_VERSION,
        paramsHash: v2ParamsHash(base),
        params: base,
        tsCode,
        window: { startDate: runs.candidate.dates[0], endDate: runs.candidate.dates[runs.candidate.dates.length - 1], days: runs.candidate.metrics.days },
        runs: { candidate: runs.candidate.metrics, B1: runs.B1.metrics, B2: runs.B2.metrics, B3: runs.B3.metrics },
        condition: { passed: tr.passed, detail: tr.detail },
      }
      log(`v2 换标的 ${tsCode}：${tr.detail}`)
      if (persist) {
        const recorded: V2RecordedRun[] = [
          { runId: `${groupId}:v2_main:ticker:${tsCode}:candidate`, groupId, segment: 'v2_main', variant: `ticker:${tsCode}`, strategy: 'candidate', tsCode, startDate: '', endDate: '', decisionStart: null, paramsHash: json.paramsHash, paramsJson: v2CanonicalJson(base), result: runs.candidate, storeSeries: true },
          { runId: `${groupId}:v2_main:ticker:${tsCode}:B1`, groupId, segment: 'v2_main', variant: `ticker:${tsCode}`, strategy: 'B1', tsCode, startDate: '', endDate: '', decisionStart: null, paramsHash: json.paramsHash, paramsJson: v2CanonicalJson(base), result: runs.B1, storeSeries: true },
          { runId: `${groupId}:v2_main:ticker:${tsCode}:B2`, groupId, segment: 'v2_main', variant: `ticker:${tsCode}`, strategy: 'B2', tsCode, startDate: '', endDate: '', decisionStart: null, paramsHash: json.paramsHash, paramsJson: v2CanonicalJson(base), result: runs.B2, storeSeries: true },
          { runId: `${groupId}:v2_main:ticker:${tsCode}:B3`, groupId, segment: 'v2_main', variant: `ticker:${tsCode}`, strategy: 'B3', tsCode, startDate: '', endDate: '', decisionStart: null, paramsHash: json.paramsHash, paramsJson: v2CanonicalJson(base), result: runs.B3, storeSeries: true },
        ]
        persistV2Runs(db, recorded, now)
      }
      const paths = reportPaths(opts.dbPath, tsCode)
      fs.mkdirSync(path.dirname(paths.jsonPath), { recursive: true })
      fs.writeFileSync(paths.jsonPath, JSON.stringify(json, null, 2), 'utf8')
      fs.writeFileSync(paths.reportPath, renderV2TickerMarkdown(json), 'utf8')
      return { json, reportPath: paths.reportPath, jsonPath: paths.jsonPath }
    }

    // ---------- 主电池：主段 + 扩展段 + 10 项敏感性 + bootstrap + 换标的 510050/510880 ----------
    const recorded: V2RecordedRun[] = []
    const mainRuns = baselineWindow(model, MAIN_ETF, baseMain, V2_MAIN_START, endLimit)
    const pushBaseline = (segment: string, variant: string, ts: string, params: V2Params, w: WindowRuns, storeSeries: boolean, includeB3 = true): void => {
      const ph = v2ParamsHash(params)
      const pj = v2CanonicalJson(params)
      const items: Array<readonly [string, StrategyResult]> = [
        ['candidate', w.candidate],
        ['B1', w.B1],
        ['B2', w.B2],
      ]
      if (includeB3) items.push(['B3', w.B3])
      for (const [strategy, result] of items) {
        recorded.push({
          runId: `${groupId}:${segment}:${variant}:${strategy}:${ts}`,
          groupId, segment, variant, strategy, tsCode: ts,
          startDate: '', endDate: '', decisionStart: null, paramsHash: ph, paramsJson: pj, result, storeSeries,
        })
      }
    }
    pushBaseline('v2_main', 'baseline', MAIN_ETF, baseMain, mainRuns, true)
    log(`v2 主段：候选 MDD ${pct(mainRuns.candidate.metrics.mdd)} / Calmar ${num(mainRuns.candidate.metrics.calmar)}；B2 MDD ${pct(mainRuns.B2.metrics.mdd)} / Calmar ${num(mainRuns.B2.metrics.calmar)}`)

    const extRuns = baselineWindow(model, MAIN_ETF, baseMain, V2_EXT_START, endLimit)
    pushBaseline('v2_ext', 'baseline', MAIN_ETF, baseMain, extRuns, true, false)
    log(`v2 扩展段（只报告）：候选 MDD ${pct(extRuns.candidate.metrics.mdd)} / Calmar ${num(extRuns.candidate.metrics.calmar)}`)

    // 10 项敏感性（各项与同窗 B2 比；cost_005 项 B2 同步改用 0.05%）
    const sensitivity: V2SensitivityResult[] = []
    for (const def of V2_SENSITIVITIES as V2SensitivityDef[]) {
      const p = JSON.parse(JSON.stringify(baseMain)) as V2Params
      def.apply(p)
      const { startIdx, endIdx } = windowRange(model, V2_MAIN_START, endLimit)
      const days = model.inputs.days
      const data = dataFor(model, MAIN_ETF, p.prelisting_div)
      const overlayState = computeOverlayV2(days, model.inputs.indexClose, v2OverlayParams(p))
      const monthEnd = monthEndFlagsForDays(days, model.fullCal)
      const cand = simulateV2Candidate('candidate', data, startIdx, endIdx, overlayState, p, { monthEnd })
      const b2 = simulateB2('B2', data, startIdx, endIdx, p.cost_rate)
      const cmp = compareCandidateToB2(cand.result.metrics, b2.metrics)
      sensitivity.push({
        id: def.id,
        label: def.label,
        candidate: cand.result.metrics,
        b2: b2.metrics,
        passed: cmp.ok,
        detail: `候选 MDD ${pct(cand.result.metrics.mdd)} vs B2 ${pct(b2.metrics.mdd)}；Calmar ${num(cand.result.metrics.calmar)} vs B2 ${num(b2.metrics.calmar)} → ${cmp.ok ? '满足' : '不满足'}`,
      })
      const ph = v2ParamsHash(p)
      const pj = v2CanonicalJson(p)
      recorded.push({ runId: `${groupId}:v2_main:${def.id}:candidate:${MAIN_ETF}`, groupId, segment: 'v2_main', variant: def.id, strategy: 'candidate', tsCode: MAIN_ETF, startDate: '', endDate: '', decisionStart: null, paramsHash: ph, paramsJson: pj, result: cand.result, storeSeries: false })
      recorded.push({ runId: `${groupId}:v2_main:${def.id}:B2:${MAIN_ETF}`, groupId, segment: 'v2_main', variant: def.id, strategy: 'B2', tsCode: MAIN_ETF, startDate: '', endDate: '', decisionStart: null, paramsHash: v2ParamsHash({ ...baseMain, cost_rate: p.cost_rate }), paramsJson: v2CanonicalJson({ ...baseMain, cost_rate: p.cost_rate }), result: b2, storeSeries: false })
      log(`  v2 敏感性 ${def.id}：${cmp.ok ? '满足' : '不满足'}（候选 MDD ${pct(cand.result.metrics.mdd)}，Calmar ${num(cand.result.metrics.calmar)}；B2 MDD ${pct(b2.metrics.mdd)}）`)
    }

    // bootstrap（§4.3）
    const bootstrap = v2BlockBootstrap(
      mainRuns.candidate.dates,
      mainRuns.candidate.eq,
      mainRuns.candidate.eqBase,
      mainRuns.B2.eq,
      mainRuns.B2.eqBase,
    )
    log(`v2 bootstrap：年化差 90% CI [${pp(bootstrap.ci.annLow)}, ${pp(bootstrap.ci.annHigh)}]；回撤差 90% CI [${pp(bootstrap.ci.mddLow)}, ${pp(bootstrap.ci.mddHigh)}]`)

    // 换标的复核（510050 / 510880，主段同窗口）
    const tickerSwitch: V2TickerResult[] = []
    const tickerReports: Array<{ tsCode: string; reportPath: string; jsonPath: string }> = []
    for (const ts of V2_TICKER_SWITCH) {
      const p = v2BaselineParams(ts)
      const runs = baselineWindow(model, ts, p, V2_MAIN_START, endLimit)
      const tr = tickerResultFrom(runs, ts)
      tickerSwitch.push(tr)
      pushBaseline('v2_main', `ticker:${ts}`, ts, p, runs, true)
      const tickJson: V2TickerReportJson = {
        groupId,
        mode: 'v2-in-sample-ticker',
        generatedAt: fmtDateTimeLocal(now),
        specVersion: V2_SPEC_VERSION,
        paramsHash: v2ParamsHash(p),
        params: p,
        tsCode: ts,
        window: { startDate: runs.candidate.dates[0], endDate: runs.candidate.dates[runs.candidate.dates.length - 1], days: runs.candidate.metrics.days },
        runs: { candidate: runs.candidate.metrics, B1: runs.B1.metrics, B2: runs.B2.metrics, B3: runs.B3.metrics },
        condition: { passed: tr.passed, detail: tr.detail },
      }
      const tp = reportPaths(opts.dbPath, ts)
      fs.mkdirSync(path.dirname(tp.jsonPath), { recursive: true })
      fs.writeFileSync(tp.jsonPath, JSON.stringify(tickJson, null, 2), 'utf8')
      fs.writeFileSync(tp.reportPath, renderV2TickerMarkdown(tickJson), 'utf8')
      tickerReports.push({ tsCode: ts, reportPath: tp.reportPath, jsonPath: tp.jsonPath })
      log(`v2 换标的 ${ts}：${tr.detail}`)
    }

    // 判定 ①–⑤ + v2_battery_passed
    const judgements = deriveV2Judgements({
      main: { candidate: mainRuns.candidate.metrics, B1: mainRuns.B1.metrics, B2: mainRuns.B2.metrics },
      sensitivity: sensitivity.map((s) => ({ id: s.id, candidate: s.candidate, b2: s.b2 })),
      bootstrap,
      tickers: tickerSwitch.map((t) => ({ tsCode: t.tsCode, candidate: t.candidate, B1: t.B1, B2: t.B2 })),
    })
    const passed = judgements.find((j) => j.criterion === 'v2_battery_passed')?.passed === true
    const failedCriteria = judgements.filter((j) => !j.passed && j.criterion !== 'v2_battery_passed').map((j) => j.criterion)
    const note = passed
      ? 'v2 电池五条判定全部满足：通过。可执行层候选进入向前纸面跟踪期（24 个月）；跟踪达标前 panel_state 为 baseline_reference（基线参考，非建议），达标后才升 advice。'
      : `v2 电池未通过（${failedCriteria.join('、')}）→ 按 factor-spec-v2 §2.5 无退路退回纯固定五成（B2，叠加移除）；禁止调参重测，再试走 v3。`
    const verdict: V2ReportJson['verdict'] = {
      passed,
      failedCriteria,
      executableLayer: passed ? 'candidate' : 'b2_fallback',
      fallbackApplied: !passed,
      note,
    }

    const json: V2ReportJson = {
      groupId,
      mode: 'v2-in-sample',
      generatedAt: fmtDateTimeLocal(now),
      specVersion: V2_SPEC_VERSION,
      paramsHash: v2ParamsHash(baseMain),
      params: baseMain,
      tsCode: MAIN_ETF,
      windows: {
        main: { startDate: mainRuns.candidate.dates[0], endDate: mainRuns.candidate.dates[mainRuns.candidate.dates.length - 1], days: mainRuns.candidate.metrics.days },
        ext: { startDate: extRuns.candidate.dates[0], endDate: extRuns.candidate.dates[extRuns.candidate.dates.length - 1], days: extRuns.candidate.metrics.days },
      },
      main: { candidate: mainRuns.candidate.metrics, B1: mainRuns.B1.metrics, B2: mainRuns.B2.metrics, B3: mainRuns.B3.metrics },
      ext: { candidate: extRuns.candidate.metrics, B1: extRuns.B1.metrics, B2: extRuns.B2.metrics },
      sensitivity,
      bootstrap,
      tickerSwitch,
      judgements,
      verdict,
      methodology: {
        candidate: '固定五成 sleeve：首日 0.5，月内随行情漂移 sleeve×(1+r_asset)/(1+r_port)，每月最后一个交易日收盘恢复 0.5',
        overlay: 'MA200（000300.SH 收盘）收盘 < 0.98×MA 触发、收盘 ≥ MA 解除、之间保持；×0.8',
        timing: 'W[k] = sleeve[k] × 叠加状态[k−2]（首日越界取 false）；成本逐日 |ΔW| × 0.10%，期初建仓收一次；现金腿 y_1y 按自然日/365',
        metrics: '244 交易日/年；年化 = (期末/期初)^(244/N) − 1；MDD 含期初成本；Calmar = 年化 ÷ |MDD|（MDD≈0 时 fail-closed）',
        bootstrap: '日历季度块（32 块），有放回配对重采样至原长度 N，1000 次，种子 20261221，90% CI 最近秩 sorted[50]/sorted[950]',
        outOfSample: '2024-01-02~2026-11-30 已被 v1 正式运行消耗，v2 可执行层严禁触及；本报告只含样本内',
      },
    }

    if (persist) {
      persistV2Runs(db, recorded, now)
      persistV2Judgement(db, groupId, judgements, now)
      refreshPanelState(db, now)
    }

    const paths = reportPaths(opts.dbPath)
    fs.mkdirSync(path.dirname(paths.jsonPath), { recursive: true })
    fs.writeFileSync(paths.jsonPath, JSON.stringify(json, null, 2), 'utf8')
    fs.writeFileSync(paths.reportPath, renderV2MainMarkdown(json), 'utf8')

    for (const j of judgements) log(`${j.passed ? '✔' : '✘'} ${j.criterion}：${j.detail}`)
    log(`v2 电池结论：${note}`)
    return { json, reportPath: paths.reportPath, jsonPath: paths.jsonPath, tickerReports }
  } finally {
    db.close()
  }
}
