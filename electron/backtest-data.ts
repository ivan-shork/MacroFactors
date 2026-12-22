/**
 * 阶段四：回测结果页（design-spec §5.5）主进程只读数据层（纯 better-sqlite3，不依赖 electron，测试可直接调用）。
 * 数据来源仅为库内表：backtest_run / backtest_result / backtest_judgement（向前跟踪进度与净值由 v2-status 的
 * forward_track_* 提供，页面与总览/仓位共用同一份 V2StatusPayload）。
 * - v2 电池组：最近一次 v2_battery_passed 判定所在运行组的样本内主段（候选 + B1/B2/B3）、10 项敏感性、
 *   bootstrap（自 v2_4_bootstrap 判定 detail 解析区间，点估计由主段指标差值计算）、换标的 510050/510880、
 *   扩展段（只报告）；
 * - v1 正式回测组（历史）：最近一次 verdict_main_passed 所在 formal 运行组的主段五条判定、样本内 + 样本外
 *   （2024-01 起）连续月末净值与回撤、11 项敏感性、5 项逐因子删除、权重扰动（自判定 detail 解析）。
 * - 曲线：backtest_result.monthly_return 逐月复利为月末净值与月末回撤（库内无日频净值序列，按规范标注「月末口径」）。
 * 所有函数只读查询，不写库；页面不触发运行。
 */
import type Database from 'better-sqlite3'
import type {
  BacktestCriterionView,
  BacktestViewPayload,
  CurveSeriesView,
  CurveView,
  MetricSet,
  V1BacktestView,
  V1LooView,
  V1SensitivityView,
  V2BacktestView,
  V2SensitivityView,
  V2TickerSwitchView,
} from '../shared/panel-types'
import { V2_CRITERION_LABELS, V2_CRITERION_ORDER } from '../shared/panel-logic'

const V2_MAIN_TS = '510300.SH'
const V2_MAIN_SEG = 'v2_main'
const V2_EXT_SEG = 'v2_ext'
const V1_MAIN_SEG = 'main5'

/** 与 phase2/v2-spec.ts V2_SENSITIVITIES 的 id / label 顺序一致（预登记 10 项；不在渲染层引入 phase2 模块） */
const V2_SENSITIVITY_DEFS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'ma_150', label: 'MA 窗口 150' },
  { id: 'ma_250', label: 'MA 窗口 250' },
  { id: 'buffer_0', label: '触发缓冲 0（收盘 < MA 触发）' },
  { id: 'buffer_4pct', label: '触发缓冲 4%' },
  { id: 'release_102', label: '解除线 1.02×MA' },
  { id: 'factor_07', label: '叠加乘数 0.7' },
  { id: 'factor_09', label: '叠加乘数 0.9' },
  { id: 'execution_open', label: 'T+1 开盘执行（权重滞后 k−1）' },
  { id: 'cost_005', label: '单边成本 0.05%' },
  { id: 'ma_five_below', label: '连续 5 个交易日收盘 < MA 触发，收盘 ≥ MA 解除' },
]

/** 与 phase2/backtest-suite.ts SENSITIVITIES 的 label 一致（v1 正式回测 11 项） */
const V1_SENSITIVITY_DEFS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'window_60m_1250d', label: '分位窗口 60 个月 / 1,250 个观测' },
  { id: 'thresholds_0.4_1.2', label: '档位阈值 0.4 / 1.2' },
  { id: 'thresholds_0.6_1.8', label: '档位阈值 0.6 / 1.8' },
  { id: 'pit_k3', label: 'PIT 缓冲 k=3' },
  { id: 'pit_k5', label: 'PIT 缓冲 k=5' },
  { id: 'standardization_table', label: '标准化全程查表（m=50，s=28.87/√n）' },
  { id: 'execution_open', label: '执行价 T+1 开盘' },
  { id: 'cost_0.05pct', label: '成本单边 0.05%' },
  { id: 'ma_five_below', label: '均线触发：连续 5 个交易日收在均线下方' },
  { id: 'dividend_0', label: '上市前股息率 0%/年' },
  { id: 'dividend_3pct', label: '上市前股息率 3%/年' },
]

const V1_CRITERIA: ReadonlyArray<{ criterion: string; label: string }> = [
  { criterion: '1_mdd_lt_B2_and_B1', label: '1 最大回撤小于 B2 与 B1' },
  { criterion: '2_calmar_gt_B2', label: '2 Calmar 高于 B2' },
  { criterion: '3_sensitivity_robust', label: '3 敏感性稳健' },
  { criterion: '4_leave_one_out_mdd_lt_B2', label: '4 逐因子删除后回撤仍小于 B2' },
  { criterion: '5_out_of_sample', label: '5 样本外通过' },
]

const V1_LOO_ORDER: ReadonlyArray<{ id: string; nameZh: string }> = [
  { id: 'erp', nameZh: '股债利差 ERP' },
  { id: 'bond_yield_10y_trend', nameZh: '10Y 国债收益率趋势' },
  { id: 'pmi', nameZh: 'PMI' },
  { id: 'ppi_yoy', nameZh: 'PPI 同比' },
  { id: 'margin_sentiment', nameZh: '两融情绪（反向）' },
]

const TICKER_LABELS: Record<string, string> = {
  '510050.SH': '510050 上证 50',
  '510880.SH': '510880 红利',
}

const V2_BOOTSTRAP_ANN_THRESHOLD = -0.01
const V2_BOOTSTRAP_MDD_THRESHOLD = 0

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

/** YYYYMMDD → YYYY-MM-DD */
function fmtDate(d: string | null | undefined): string | null {
  if (!d) return null
  const s = String(d).replace(/-/g, '')
  if (s.length < 8) return String(d)
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
}

/** YYYYMMDD → YYYY-MM */
function fmtMonth(d: string | null | undefined): string | null {
  if (!d) return null
  const s = String(d).replace(/-/g, '')
  if (s.length < 6) return null
  return `${s.slice(0, 4)}-${s.slice(4, 6)}`
}

function monthRange(start: string | null | undefined, end: string | null | undefined): string | null {
  const a = fmtMonth(start)
  const b = fmtMonth(end)
  return a && b ? `${a} ~ ${b}` : null
}

interface RunRow {
  run_id: string
  group_id: string
  segment: string
  variant: string
  strategy: string
  ts_code: string
  start_date: string
  end_date: string
  spec_version: string
  is_in_sample: number
  created_at: string
}

function findRun(
  db: Database.Database,
  groupId: string,
  segment: string,
  variant: string,
  strategy: string,
  tsCode?: string,
): RunRow | undefined {
  if (!tableExists(db, 'backtest_run')) return undefined
  const sql = `SELECT run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, spec_version, is_in_sample, created_at
                 FROM backtest_run
                WHERE group_id = ? AND segment = ? AND variant = ? AND strategy = ?${tsCode ? ' AND ts_code = ?' : ''}
                ORDER BY run_id LIMIT 1`
  const args = tsCode ? [groupId, segment, variant, strategy, tsCode] : [groupId, segment, variant, strategy]
  return db.prepare(sql).get(...args) as RunRow | undefined
}

const METRIC_COLUMNS: ReadonlyArray<[keyof MetricSet, string]> = [
  ['annReturn', 'annReturn'],
  ['mdd', 'mdd'],
  ['calmar', 'calmar'],
  ['sharpe', 'sharpe'],
  ['monthlyWinRate', 'monthlyWinRate'],
  ['avgPosition', 'avgPosition'],
  ['annualTurnover', 'annualTurnover'],
  ['costDrag', 'costDrag'],
]

function emptyMetricSet(): MetricSet {
  return {
    annReturn: null,
    mdd: null,
    calmar: null,
    sharpe: null,
    monthlyWinRate: null,
    avgPosition: null,
    annualTurnover: null,
    costDrag: null,
  }
}

function loadMetricSet(db: Database.Database, runId: string): MetricSet {
  const out = emptyMetricSet()
  if (!tableExists(db, 'backtest_result')) return out
  const rows = db
    .prepare(`SELECT metric, value FROM backtest_result WHERE run_id = ? AND period = ''`)
    .all(runId) as Array<{ metric: string; value: number | null }>
  const byMetric = new Map(rows.map((r) => [r.metric, r.value] as const))
  for (const [key, metric] of METRIC_COLUMNS) {
    const v = byMetric.get(metric)
    out[key] = v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v)
  }
  return out
}

function loadRunMetrics(
  db: Database.Database,
  groupId: string,
  segment: string,
  variant: string,
  strategy: string,
  tsCode?: string,
): MetricSet | null {
  const run = findRun(db, groupId, segment, variant, strategy, tsCode)
  return run ? loadMetricSet(db, run.run_id) : null
}

function loadMonthlyReturns(db: Database.Database, runId: string): Map<string, number> {
  const out = new Map<string, number>()
  if (!tableExists(db, 'backtest_result')) return out
  const rows = db
    .prepare(`SELECT period, value FROM backtest_result WHERE run_id = ? AND metric = 'monthly_return' ORDER BY period`)
    .all(runId) as Array<{ period: string; value: number | null }>
  for (const r of rows) {
    if (r.value === null || r.value === undefined || !Number.isFinite(Number(r.value))) continue
    out.set(String(r.period), Number(r.value))
  }
  return out
}

interface CurveInput {
  label: string
  role: string
  returns: Map<string, number>
}

/** 月末净值（逐月复利，起点 1）与月末回撤（相对历史最高净值，含起点 1） */
function buildCurve(inputs: CurveInput[]): CurveView | null {
  const months = Array.from(new Set(inputs.flatMap((i) => Array.from(i.returns.keys())))).sort()
  if (!months.length) return null
  const series: CurveSeriesView[] = inputs.map((inp) => {
    let nav = 1
    let peak = 1
    let started = false
    const navs: Array<number | null> = []
    const dds: Array<number | null> = []
    for (const m of months) {
      const r = inp.returns.get(m)
      if (r !== undefined) {
        nav *= 1 + r
        started = true
      }
      if (!started) {
        navs.push(null)
        dds.push(null)
        continue
      }
      navs.push(nav)
      if (nav > peak) peak = nav
      dds.push(nav / peak - 1)
    }
    return { label: inp.label, role: inp.role, nav: navs, dd: dds }
  })
  return { months, series }
}

function curveFor(
  db: Database.Database,
  groupId: string,
  segment: string,
  variant: string,
  defs: ReadonlyArray<{ strategy: string; label: string; role: string }>,
  tsCode?: string,
): CurveView | null {
  const inputs: CurveInput[] = []
  for (const d of defs) {
    const run = findRun(db, groupId, segment, variant, d.strategy, tsCode)
    if (!run) continue
    inputs.push({ label: d.label, role: d.role, returns: loadMonthlyReturns(db, run.run_id) })
  }
  return inputs.length ? buildCurve(inputs) : null
}

function parseSignedPp(raw: string): number | null {
  const t = raw.trim().replace(/−/g, '-').replace(/\s+/g, '')
  const m = /^([+-]?\d+(?:\.\d+)?)pp$/i.exec(t)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n / 100 : null
}

interface BootstrapView {
  annLow: number | null
  annHigh: number | null
  mddLow: number | null
  mddHigh: number | null
  pointAnnDiff: number | null
  pointMddDiff: number | null
  annThreshold: number
  mddThreshold: number
  annMargin: number | null
}

/** 自 v2_4_bootstrap 判定 detail 解析 90% CI（pp → 小数）；点估计由主段 candidate − B2 指标计算 */
function parseV2Bootstrap(detail: string | undefined, candidate: MetricSet | null, b2: MetricSet | null): BootstrapView | null {
  if (!detail) return null
  const annM = /年化差[^[]*\[\s*([^,，]+?)\s*[,，]\s*([^\]]+?)\s*\]/.exec(detail)
  const mddM = /回撤差[^[]*\[\s*([^,，]+?)\s*[,，]\s*([^\]]+?)\s*\]/.exec(detail)
  if (!annM || !mddM) return null
  const annLow = parseSignedPp(annM[1])
  const annHigh = parseSignedPp(annM[2])
  const mddLow = parseSignedPp(mddM[1])
  const mddHigh = parseSignedPp(mddM[2])
  if (annLow === null || annHigh === null || mddLow === null || mddHigh === null) return null
  const pointAnnDiff =
    candidate && b2 && candidate.annReturn !== null && b2.annReturn !== null ? candidate.annReturn - b2.annReturn : null
  const pointMddDiff = candidate && b2 && candidate.mdd !== null && b2.mdd !== null ? candidate.mdd - b2.mdd : null
  return {
    annLow,
    annHigh,
    mddLow,
    mddHigh,
    pointAnnDiff,
    pointMddDiff,
    annThreshold: V2_BOOTSTRAP_ANN_THRESHOLD,
    mddThreshold: V2_BOOTSTRAP_MDD_THRESHOLD,
    annMargin: annLow - V2_BOOTSTRAP_ANN_THRESHOLD,
  }
}

function passesMddAndCalmar(cand: MetricSet | null, control: MetricSet | null): boolean {
  if (!cand || !control) return false
  if (cand.mdd === null || control.mdd === null || cand.calmar === null || control.calmar === null) return false
  return cand.mdd < control.mdd && cand.calmar > control.calmar
}

function emptyV2(): V2BacktestView {
  return {
    found: false,
    groupId: null,
    createdAt: null,
    windowStart: null,
    windowEnd: null,
    tsCode: null,
    passed: false,
    passedCount: 0,
    total: V2_CRITERION_ORDER.length,
    verdictNote: null,
    criteria: V2_CRITERION_ORDER.map((c) => ({ criterion: c, label: V2_CRITERION_LABELS[c] ?? c, passed: null, detail: '' })),
    metrics: null,
    curve: null,
    sensitivity: [],
    bootstrap: null,
    tickerSwitch: [],
    extended: null,
    extendedWindow: null,
  }
}

export function loadV2Backtest(db: Database.Database): V2BacktestView {
  if (!tableExists(db, 'backtest_judgement')) return emptyV2()
  const head = db
    .prepare(
      `SELECT group_id, passed, detail, created_at FROM backtest_judgement
        WHERE criterion = 'v2_battery_passed'
        ORDER BY created_at DESC, group_id DESC LIMIT 1`,
    )
    .get() as { group_id: string; passed: number; detail: string | null; created_at: string } | undefined
  if (!head) return emptyV2()

  const groupId = head.group_id
  const jRows = tableExists(db, 'backtest_judgement')
    ? (db
        .prepare(`SELECT criterion, passed, detail FROM backtest_judgement WHERE group_id = ? AND criterion LIKE 'v2_%'`)
        .all(groupId) as Array<{ criterion: string; passed: number; detail: string | null }>)
    : []
  const jBy = new Map(jRows.map((r) => [r.criterion, r] as const))
  const criteria: BacktestCriterionView[] = V2_CRITERION_ORDER.map((c) => {
    const r = jBy.get(c)
    return {
      criterion: c,
      label: V2_CRITERION_LABELS[c] ?? c,
      passed: r ? r.passed === 1 : null,
      detail: r?.detail ?? '',
    }
  })
  const passedCount = criteria.filter((c) => c.passed === true).length

  const run = tableExists(db, 'backtest_run')
    ? findRun(db, groupId, V2_MAIN_SEG, 'baseline', 'candidate', V2_MAIN_TS)
    : undefined
  const mainDefs = [
    { strategy: 'candidate', label: '候选', role: 'candidate' },
    { strategy: 'B1', label: 'B1 买入持有', role: 'B1' },
    { strategy: 'B2', label: 'B2 固定五成', role: 'B2' },
    { strategy: 'B3', label: 'B3 均线择时', role: 'B3' },
  ]
  const mCandidate = loadRunMetrics(db, groupId, V2_MAIN_SEG, 'baseline', 'candidate', V2_MAIN_TS)
  const mB1 = loadRunMetrics(db, groupId, V2_MAIN_SEG, 'baseline', 'B1', V2_MAIN_TS)
  const mB2 = loadRunMetrics(db, groupId, V2_MAIN_SEG, 'baseline', 'B2', V2_MAIN_TS)
  const mB3 = loadRunMetrics(db, groupId, V2_MAIN_SEG, 'baseline', 'B3', V2_MAIN_TS)
  const metrics =
    mCandidate && mB1 && mB2 && mB3 ? { candidate: mCandidate, B1: mB1, B2: mB2, B3: mB3 } : null
  const curve = curveFor(db, groupId, V2_MAIN_SEG, 'baseline', mainDefs, V2_MAIN_TS)

  const sensitivity: V2SensitivityView[] = []
  V2_SENSITIVITY_DEFS.forEach((def, idx) => {
    const cand = loadRunMetrics(db, groupId, V2_MAIN_SEG, def.id, 'candidate', V2_MAIN_TS)
    const b2 = loadRunMetrics(db, groupId, V2_MAIN_SEG, def.id, 'B2', V2_MAIN_TS)
    if (!cand && !b2) return
    sensitivity.push({
      id: def.id,
      label: def.label,
      rank: idx + 1,
      candidateMdd: cand?.mdd ?? null,
      candidateCalmar: cand?.calmar ?? null,
      b2Mdd: b2?.mdd ?? null,
      b2Calmar: b2?.calmar ?? null,
      passed: passesMddAndCalmar(cand, b2),
    })
  })

  const bootstrap = parseV2Bootstrap(jBy.get('v2_4_bootstrap')?.detail ?? undefined, mCandidate, mB2)

  const tickerSwitch: V2TickerSwitchView[] = []
  for (const tsCode of ['510050.SH', '510880.SH']) {
    const variant = `ticker:${tsCode}`
    const cand = loadRunMetrics(db, groupId, V2_MAIN_SEG, variant, 'candidate', tsCode)
    const b1 = loadRunMetrics(db, groupId, V2_MAIN_SEG, variant, 'B1', tsCode)
    const b2 = loadRunMetrics(db, groupId, V2_MAIN_SEG, variant, 'B2', tsCode)
    if (!cand && !b1 && !b2) continue
    const mddLt =
      cand?.mdd !== null &&
      cand?.mdd !== undefined &&
      b2?.mdd !== null &&
      b2?.mdd !== undefined &&
      b1?.mdd !== null &&
      b1?.mdd !== undefined &&
      cand.mdd < b2.mdd &&
      cand.mdd < b1.mdd
    const calmarGt =
      cand?.calmar !== null &&
      cand?.calmar !== undefined &&
      b2?.calmar !== null &&
      b2?.calmar !== undefined &&
      cand.calmar > b2.calmar
    tickerSwitch.push({
      tsCode,
      label: TICKER_LABELS[tsCode] ?? tsCode,
      candidateMdd: cand?.mdd ?? null,
      candidateCalmar: cand?.calmar ?? null,
      b2Mdd: b2?.mdd ?? null,
      b2Calmar: b2?.calmar ?? null,
      b1Mdd: b1?.mdd ?? null,
      passed: Boolean(mddLt && calmarGt),
    })
  }

  const extCandRun = tableExists(db, 'backtest_run')
    ? findRun(db, groupId, V2_EXT_SEG, 'baseline', 'candidate', V2_MAIN_TS)
    : undefined
  const extCand = loadRunMetrics(db, groupId, V2_EXT_SEG, 'baseline', 'candidate', V2_MAIN_TS)
  const extB1 = loadRunMetrics(db, groupId, V2_EXT_SEG, 'baseline', 'B1', V2_MAIN_TS)
  const extB2 = loadRunMetrics(db, groupId, V2_EXT_SEG, 'baseline', 'B2', V2_MAIN_TS)
  const extended = extCand && extB1 && extB2 ? { candidate: extCand, B1: extB1, B2: extB2 } : null

  return {
    found: true,
    groupId,
    createdAt: head.created_at ?? null,
    windowStart: fmtDate(run?.start_date),
    windowEnd: fmtDate(run?.end_date),
    tsCode: run?.ts_code ?? null,
    passed: head.passed === 1,
    passedCount,
    total: criteria.length,
    verdictNote: head.detail ?? null,
    criteria,
    metrics,
    curve,
    sensitivity,
    bootstrap,
    tickerSwitch,
    extended,
    extendedWindow: extCandRun ? monthRange(extCandRun.start_date, extCandRun.end_date) : null,
  }
}

function emptyV1(): V1BacktestView {
  return {
    found: false,
    groupId: null,
    createdAt: null,
    windowStart: null,
    windowEnd: null,
    oosStart: null,
    oosEnd: null,
    verdictPassed: null,
    passedCount: 0,
    total: V1_CRITERIA.length,
    verdictNote: null,
    criteria: V1_CRITERIA.map((c) => ({ criterion: c.criterion, label: c.label, passed: null, detail: '' })),
    metrics: null,
    curve: null,
    oosStartMonth: null,
    oosMetrics: null,
    sensitivity: [],
    leaveOneOut: [],
    weightPerturb: null,
  }
}

function parseWeightPerturb(detail: string | undefined): { passed: number; runs: number; required: number } | null {
  if (!detail) return null
  const m = /权重扰动\s*(\d+)\s*\/\s*(\d+)\s*满足（要求\s*≥\s*(\d+)）/.exec(detail)
  if (!m) return null
  return { passed: Number(m[1]), runs: Number(m[2]), required: Number(m[3]) }
}

export function loadV1Backtest(db: Database.Database): V1BacktestView {
  if (!tableExists(db, 'backtest_judgement')) return emptyV1()
  const head = db
    .prepare(
      `SELECT group_id, passed, detail, created_at FROM backtest_judgement
        WHERE segment = 'main5' AND criterion = 'verdict_main_passed'
        ORDER BY created_at DESC, group_id DESC LIMIT 1`,
    )
    .get() as { group_id: string; passed: number; detail: string | null; created_at: string } | undefined
  if (!head) return emptyV1()

  const groupId = head.group_id
  const jRows = db
    .prepare(`SELECT criterion, passed, detail FROM backtest_judgement WHERE group_id = ? AND segment = 'main5'`)
    .all(groupId) as Array<{ criterion: string; passed: number; detail: string | null }>
  const jBy = new Map(jRows.map((r) => [r.criterion, r] as const))
  const criteria: BacktestCriterionView[] = V1_CRITERIA.map((c) => {
    const r = jBy.get(c.criterion)
    return { criterion: c.criterion, label: c.label, passed: r ? r.passed === 1 : null, detail: r?.detail ?? '' }
  })
  const passedCount = criteria.filter((c) => c.passed === true).length

  const mainRun = tableExists(db, 'backtest_run')
    ? findRun(db, groupId, V1_MAIN_SEG, 'baseline', 'main', V2_MAIN_TS)
    : undefined
  const oosRun = tableExists(db, 'backtest_run')
    ? findRun(db, groupId, V1_MAIN_SEG, 'oos', 'main', V2_MAIN_TS)
    : undefined

  const mMain = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'baseline', 'main', V2_MAIN_TS)
  const mB1 = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'baseline', 'B1', V2_MAIN_TS)
  const mB2 = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'baseline', 'B2', V2_MAIN_TS)
  const mB3 = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'baseline', 'B3', V2_MAIN_TS)
  const metrics = mMain && mB1 && mB2 && mB3 ? { main: mMain, B1: mB1, B2: mB2, B3: mB3 } : null

  const roles = [
    { strategy: 'main', label: 'v1 主策略', role: 'main' },
    { strategy: 'B1', label: 'B1 买入持有', role: 'B1' },
    { strategy: 'B2', label: 'B2 固定五成', role: 'B2' },
    { strategy: 'B3', label: 'B3 均线择时', role: 'B3' },
  ]
  const curveInputs: CurveInput[] = []
  for (const r of roles) {
    const inRun = findRun(db, groupId, V1_MAIN_SEG, 'baseline', r.strategy, V2_MAIN_TS)
    const outRun = findRun(db, groupId, V1_MAIN_SEG, 'oos', r.strategy, V2_MAIN_TS)
    if (!inRun && !outRun) continue
    const returns = new Map<string, number>()
    if (inRun) for (const [m, v] of loadMonthlyReturns(db, inRun.run_id)) returns.set(m, v)
    if (outRun) for (const [m, v] of loadMonthlyReturns(db, outRun.run_id)) returns.set(m, v)
    curveInputs.push({ label: r.label, role: r.role, returns })
  }
  const curve = curveInputs.length ? buildCurve(curveInputs) : null

  const oosMain = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'oos', 'main', V2_MAIN_TS)
  const oosB2 = loadRunMetrics(db, groupId, V1_MAIN_SEG, 'oos', 'B2', V2_MAIN_TS)
  const oosMetrics = oosMain && oosB2 ? { main: oosMain, B2: oosB2 } : null

  const sensitivity: V1SensitivityView[] = []
  for (const def of V1_SENSITIVITY_DEFS) {
    const main = loadRunMetrics(db, groupId, V1_MAIN_SEG, def.id, 'main', V2_MAIN_TS)
    const b2 = loadRunMetrics(db, groupId, V1_MAIN_SEG, def.id, 'B2', V2_MAIN_TS)
    if (!main && !b2) continue
    sensitivity.push({
      id: def.id,
      label: def.label,
      mainMdd: main?.mdd ?? null,
      mainCalmar: main?.calmar ?? null,
      b2Mdd: b2?.mdd ?? null,
      b2Calmar: b2?.calmar ?? null,
      passed: passesMddAndCalmar(main, b2),
    })
  }

  const b2BaseMdd = mB2?.mdd ?? null
  const leaveOneOut: V1LooView[] = []
  for (const f of V1_LOO_ORDER) {
    const run = findRun(db, groupId, V1_MAIN_SEG, `loo:${f.id}`, 'main', V2_MAIN_TS)
    if (!run) continue
    const m = loadMetricSet(db, run.run_id)
    leaveOneOut.push({
      removed: f.id,
      removedNameZh: f.nameZh,
      mdd: m.mdd,
      calmar: m.calmar,
      annReturn: m.annReturn,
      passed: m.mdd !== null && b2BaseMdd !== null && m.mdd < b2BaseMdd,
    })
  }

  const weightPerturb = parseWeightPerturb(jBy.get('3_sensitivity_robust')?.detail ?? undefined)

  return {
    found: true,
    groupId,
    createdAt: head.created_at ?? null,
    windowStart: fmtDate(mainRun?.start_date),
    windowEnd: fmtDate(mainRun?.end_date),
    oosStart: fmtDate(oosRun?.start_date),
    oosEnd: fmtDate(oosRun?.end_date),
    verdictPassed: head.passed === 1,
    passedCount,
    total: criteria.length,
    verdictNote: head.detail ?? null,
    criteria,
    metrics,
    curve,
    oosStartMonth: fmtMonth(oosRun?.start_date),
    oosMetrics,
    sensitivity,
    leaveOneOut,
    weightPerturb,
  }
}

export function loadBacktestPage(db: Database.Database, now: Date = new Date()): BacktestViewPayload {
  return {
    generatedAt: nowLocal(now),
    v2: loadV2Backtest(db),
    v1: loadV1Backtest(db),
  }
}
