/**
 * 阶段三面板的主进程只读查询（纯 better-sqlite3，不依赖 electron，测试可直接调用）：
 * - 判定与闸门：当前规格版本最近一次正式回测的 verdict_main_passed → positionMode（缺省 research）
 * - 因子：factor_meta / factor_spec / factor_value 最新快照与历史序列
 * - 信号：signal_log（当前生效策略，六因子增量判定通过时为 inc6，否则 main5）
 * - 宏观：macro_daily_latest / v_bond_yield_daily / raw_index_dailybasic
 * - 数据源状态与决策日志：sync_log / source_meta（复用 buildStatusPayload）
 * 所有函数只读查询，不写库。
 */
import type Database from 'better-sqlite3'
import { buildStatusPayload } from './status'
import {
  bandOf,
  buildCriterion,
  buildReasons,
  computeFreshness,
  computeScoreStats,
  contributionOf,
  factorWindowLabel,
  FACTOR_CANONICAL_META,
  FACTOR_NOTES,
  fmtCompactDate,
  fmtPercentile,
  fmtSigned,
  formatFactorValue,
  GRADE_LABELS,
  parseDetail,
  resolvePositionMode,
  signalOf,
  temperatureOf,
} from '../shared/panel-logic'
import type {
  DataStatusPayload,
  DecisionSnapshot,
  FactorHistoryPoint,
  FactorSnapshot,
  FactorStatus,
  FactorsPayload,
  FreshnessDetail,
  MacroChartSeries,
  MacroPayload,
  MacroSeriesPoint,
  OverviewPayload,
  PositionMode,
  QuickTile,
  RangeYears,
  SignalSummary,
  TrendPoint,
  VerdictCriterion,
  VerdictInfo,
} from '../shared/panel-types'
import type { SyncLogRow } from '../shared/types'

const DEFAULT_SPEC = 'factor-spec-v1'

export const STRATEGY_LABELS: Record<string, string> = {
  inc6: '六因子（含社融脉冲）',
  main5: '五因子主策略',
  ext4: '四因子扩展段',
  ext4_proxy: '代理脉冲扩展段（近似口径）',
}

interface SignalLogDbRow {
  asof_date: string
  strategy: string
  spec_version: string
  n_available: number
  factor_status: string
  factor_percentile: string
  score: number | null
  m: number | null
  s: number | null
  z: number | null
  grade: number | null
  grade_position: number | null
  overlay_state: number
  overlay_factor: number
  carry_used: number
  final_position: number | null
  data_cutoff: string | null
  reason: string | null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 仓位比例（0.56）→ 成（5.6），避免 0.56×10 的浮点毛刺 */
function positionToCheng(pos: number | null): number | null {
  if (pos === null || !Number.isFinite(pos)) return null
  return Math.round(pos * 100) / 10
}

export function localDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function addYearsCompact(compact: string, delta: number): string {
  const y = Number(compact.slice(0, 4))
  const m = Number(compact.slice(4, 6))
  const d = Number(compact.slice(6, 8))
  const dt = new Date(Date.UTC(y + delta, m - 1, d))
  return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

function currentSpecVersion(db: Database.Database): string {
  if (!tableExists(db, 'factor_spec')) return DEFAULT_SPEC
  const row = db.prepare(`SELECT spec_version FROM factor_spec WHERE status = 'active' ORDER BY factor_name LIMIT 1`).get() as
    | { spec_version: string }
    | undefined
  return row?.spec_version ?? DEFAULT_SPEC
}

// ---------------------------------------------------------------------------
// 判定与闸门
// ---------------------------------------------------------------------------
interface VerdictDbRow {
  group_id: string
  passed: number
  detail: string | null
  created_at: string
  spec_version: string | null
}

interface JudgementDbRow {
  criterion: string
  passed: number
  detail: string | null
}

/**
 * 闸门口径（design-spec §5.1 两种模式）：
 * - 找到当前规格版本最近一次正式回测的 verdict_main_passed 且 passed=1 → full；
 * - passed=0、找不到该判定、或最近判定属于旧规格版本 → research（缺省不展示仓位）。
 */
export function loadVerdict(db: Database.Database): VerdictInfo {
  const spec = currentSpecVersion(db)
  if (!tableExists(db, 'backtest_judgement')) {
    return {
      groupId: null,
      createdAt: null,
      specVersion: null,
      found: false,
      passed: null,
      passedCount: 0,
      total: 5,
      criteria: [],
      note: null,
      positionMode: resolvePositionMode(null),
      modeReason: '尚无正式回测判定，按无仓位模式展示',
    }
  }
  const rows = db
    .prepare(
      `SELECT bj.group_id, bj.passed, bj.detail, bj.created_at,
              (SELECT br.spec_version FROM backtest_run br WHERE br.group_id = bj.group_id LIMIT 1) AS spec_version
         FROM backtest_judgement bj
        WHERE bj.segment = 'main5' AND bj.criterion = 'verdict_main_passed'
        ORDER BY bj.created_at DESC, bj.group_id DESC`,
    )
    .all() as VerdictDbRow[]
  const verdict = rows.find((r) => r.spec_version === spec) ?? null
  if (!verdict) {
    return {
      groupId: null,
      createdAt: null,
      specVersion: null,
      found: false,
      passed: null,
      passedCount: 0,
      total: 5,
      criteria: [],
      note: null,
      positionMode: resolvePositionMode(null),
      modeReason: '尚无当前规格版本的正式回测判定，按无仓位模式展示',
    }
  }
  const critRows = db
    .prepare(
      `SELECT criterion, passed, detail FROM backtest_judgement
        WHERE group_id = ? AND segment = 'main5' AND criterion <> 'verdict_main_passed'
        ORDER BY criterion`,
    )
    .all(verdict.group_id) as JudgementDbRow[]
  const criteria: VerdictCriterion[] = critRows.map((r) => buildCriterion(r.criterion, r.detail ?? '', r.passed === 1))
  const passedCount = criteria.filter((c) => c.passed).length
  const passed = verdict.passed === 1
  const positionMode: PositionMode = resolvePositionMode(passed)
  return {
    groupId: verdict.group_id,
    createdAt: verdict.created_at,
    specVersion: verdict.spec_version ?? spec,
    found: true,
    passed,
    passedCount,
    total: criteria.length || 5,
    criteria,
    note: verdict.detail,
    positionMode,
    modeReason: passed ? '正式回测五条判定全部满足' : '正式回测五条判定未全部满足',
  }
}

function hasStrategy(db: Database.Database, strategy: string): boolean {
  if (!tableExists(db, 'signal_log')) return false
  return Boolean(db.prepare(`SELECT 1 FROM signal_log WHERE strategy = ? LIMIT 1`).get(strategy))
}

/** 当前生效策略：增量配对通过且库内有 six 因子信号 → inc6；否则 main5（再退回 ext4） */
export function resolveActiveStrategy(db: Database.Database, verdict: VerdictInfo): string {
  let keepAfre = false
  if (tableExists(db, 'backtest_judgement')) {
    const inc = verdict.groupId
      ? (db
          .prepare(`SELECT passed FROM backtest_judgement WHERE group_id = ? AND segment = 'inc6' AND criterion = 'increment_keep_afre'`)
          .get(verdict.groupId) as { passed: number } | undefined)
      : (db
          .prepare(
            `SELECT passed FROM backtest_judgement WHERE segment = 'inc6' AND criterion = 'increment_keep_afre'
              ORDER BY created_at DESC, group_id DESC LIMIT 1`,
          )
          .get() as { passed: number } | undefined)
    keepAfre = inc?.passed === 1
  }
  if (keepAfre && hasStrategy(db, 'inc6')) return 'inc6'
  if (hasStrategy(db, 'main5')) return 'main5'
  if (hasStrategy(db, 'ext4')) return 'ext4'
  return 'inc6'
}

interface FactorSpecRow {
  factor_name: string
  spec_version: string
  source_ref: string
  raw_formula: string
  freq: 'D' | 'M'
  window_n: number
  history_start: string | null
  availability_rule: string
  max_age_value: number
  max_age_unit: string
}

interface FactorMetaRow {
  factor_name: string
  name_zh: string
  category: string
  source_indicators: string
  direction: string
  status: string
  calc_note: string
  sort_order: number
}

interface FactorValueRow {
  trade_date: string
  factor_name: string
  raw_value: number | null
  percentile: number | null
  status: FactorStatus
  data_date: string | null
  n_obs: number
  detail: string | null
}

function factorNotes(db: Database.Database, name: string): string[] {
  const notes = [...(FACTOR_NOTES[name] ?? [])]
  try {
    if (name === 'afre_impulse' && tableExists(db, 'afre_caliber_diff')) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n, SUM(CASE WHEN crosses_caliber_switch = 1 THEN 1 ELSE 0 END) AS cross_n,
                  MAX(ABS(COALESCE(impulse_first_release_pp, 0) - COALESCE(impulse_current_pp, 0))) AS max_diff
             FROM afre_caliber_diff`,
        )
        .get() as { n: number; cross_n: number | null; max_diff: number | null }
      if (row.n > 0) {
        notes.push(
          `两口径脉冲最多相差 ${(row.max_diff ?? 0).toFixed(1)} 个百分点（${row.n} 个月记录，其中 ${row.cross_n ?? 0} 个月跨口径切换）。`,
        )
      }
    }
    if (name === 'erp' && tableExists(db, 'erp_source_diff')) {
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM erp_source_diff`).get() as { n: number }).n
      if (n > 0) notes.push(`ERP 三源差异记录 ${n} 条（只用于展示与核对，不进打分）。`)
    }
  } catch {
    /* 差异表缺失或列不符时忽略补充注记 */
  }
  return notes
}

/** 在指定评估交易日构建六个因子的快照（无历史序列） */
export function loadFactorSnapshots(db: Database.Database, tradeDate: string, specVersion: string): FactorSnapshot[] {
  const metas = db.prepare(`SELECT * FROM factor_meta ORDER BY sort_order, factor_name`).all() as FactorMetaRow[]
  const specs = new Map(
    (db.prepare(`SELECT * FROM factor_spec`).all() as FactorSpecRow[]).map((s) => [s.factor_name, s] as const),
  )
  const qValue = db.prepare(
    `SELECT trade_date, factor_name, raw_value, percentile, status, data_date, n_obs, detail
       FROM factor_value
      WHERE factor_name = ? AND trade_date = ? AND spec_version = ?
      ORDER BY computed_at DESC LIMIT 1`,
  )
  const weight = metas.length ? 1 / metas.length : 0
  return metas.map((m) => {
    const spec = specs.get(m.factor_name)
    const fv = qValue.get(m.factor_name, tradeDate, specVersion) as FactorValueRow | undefined
    const freq: 'D' | 'M' = spec?.freq ?? 'D'
    const windowN = spec?.window_n ?? 0
    const percentile = fv && fv.status === 'ok' && fv.percentile !== null ? fv.percentile : null
    const status: FactorStatus = fv?.status ?? 'missing'
    const rawValue = fv?.raw_value ?? null
    const detail = parseDetail(fv?.detail ?? null)
    const view = formatFactorValue(m.factor_name, rawValue, detail)
    const band = bandOf(percentile)
    const signal = signalOf(percentile)
    const canon = FACTOR_CANONICAL_META[m.factor_name]
    const nameZh = canon?.nameZh ?? m.name_zh
    const category = canon?.category ?? m.category ?? ''
    const direction = canon?.direction ?? m.direction ?? ''
    const calcNote = canon?.calcNote ?? m.calc_note ?? ''
    return {
      factorName: m.factor_name,
      nameZh,
      category,
      direction,
      directionHint: direction,
      freq,
      windowN,
      windowLabel: factorWindowLabel(freq, windowN),
      historyStart: spec?.history_start ?? null,
      sourceRef: spec?.source_ref ?? m.source_indicators,
      calcNote,
      rawValue,
      percentile,
      status,
      dataDate: fv?.data_date ? fmtCompactDate(fv.data_date) : null,
      tradeDate: fmtCompactDate(tradeDate),
      detail,
      valueText: view.valueText,
      valueUnit: view.valueUnit,
      valueSub: view.valueSub,
      percentileText: fmtPercentile(percentile),
      percentileBand: band?.band ?? null,
      percentileTone: band?.tone ?? 'muted',
      bandLabel: band?.label ?? null,
      signal,
      contribution: contributionOf(percentile),
      weight,
      notes: factorNotes(db, m.factor_name),
    }
  })
}

function latestSignalRow(db: Database.Database, strategy: string, specVersion: string): SignalLogDbRow | null {
  if (!tableExists(db, 'signal_log')) return null
  const row = db
    .prepare(
      `SELECT * FROM signal_log WHERE strategy = ? AND spec_version = ? ORDER BY asof_date DESC LIMIT 1`,
    )
    .get(strategy, specVersion) as SignalLogDbRow | undefined
  if (row) return row
  return (
    (db.prepare(`SELECT * FROM signal_log WHERE strategy = ? ORDER BY asof_date DESC LIMIT 1`).get(strategy) as
      | SignalLogDbRow
      | undefined) ?? null
  )
}

const EMPTY_SIGNAL: SignalSummary = {
  strategy: 'inc6',
  strategyLabel: STRATEGY_LABELS.inc6,
  asofDate: null,
  nAvailable: 0,
  nTotal: 6,
  score: null,
  m: null,
  s: null,
  z: null,
  grade: null,
  gradeLabel: null,
  gradePosition: null,
  overlayState: false,
  overlayFactor: 1,
  carryUsed: false,
  finalPosition: null,
  finalPositionCheng: null,
  dataCutoff: null,
  reason: '',
  temperature: null,
  temperatureTone: 'neutral',
  scorePercentile5y: null,
  scoreMedian5y: null,
  scoreHistoryCount5y: 0,
  nextDecisionDate: null,
}

// ---------------------------------------------------------------------------
// 速览卡（PMI / CPI / 社融同比 / 10Y / ERP / 沪深300 PE 分位）
// ---------------------------------------------------------------------------
interface MacroPeriodRow {
  trade_date: string
  period: string
  value: number | null
}

function latestMacroPeriods(db: Database.Database, indicator: string, limit = 2): Array<{ period: string; value: number }> {
  if (!tableExists(db, 'macro_daily_latest')) return []
  const rows = db
    .prepare(
      `SELECT trade_date, period, value FROM macro_daily_latest
        WHERE indicator = ? AND value IS NOT NULL ORDER BY trade_date DESC LIMIT 600`,
    )
    .all(indicator) as MacroPeriodRow[]
  const seen: Array<{ period: string; value: number }> = []
  const seenSet = new Set<string>()
  for (const r of rows) {
    if (seenSet.has(r.period)) continue
    seenSet.add(r.period)
    seen.push({ period: r.period, value: Number(r.value) })
    if (seen.length >= limit) break
  }
  return seen
}

function bondLatest(db: Database.Database): { date: string; y10y: number; chgBp3m: number | null } | null {
  if (!tableExists(db, 'v_bond_yield_daily')) return null
  const rows = db
    .prepare(`SELECT date, y_10y FROM v_bond_yield_daily WHERE y_10y IS NOT NULL ORDER BY date DESC LIMIT 64`)
    .all() as Array<{ date: string; y_10y: number }>
  if (!rows.length) return null
  const latest = rows[0]
  const chg = rows.length >= 64 ? (latest.y_10y - rows[63].y_10y) * 100 : null
  return { date: latest.date, y10y: latest.y_10y, chgBp3m: chg }
}

function hs300Pe(db: Database.Database): { date: string; pe: number; percentile5y: number | null } | null {
  if (!tableExists(db, 'v_index_dailybasic_latest')) return null
  const latest = db
    .prepare(`SELECT trade_date, pe_ttm FROM v_index_dailybasic_latest WHERE ts_code = '000300.SH' AND pe_ttm IS NOT NULL ORDER BY trade_date DESC LIMIT 1`)
    .get() as { trade_date: string; pe_ttm: number } | undefined
  if (!latest) return null
  let percentile: number | null = null
  try {
    const cutoff = addYearsCompact(latest.trade_date, -5)
    const rows = db
      .prepare(
        `SELECT r.trade_date, r.pe_ttm
           FROM raw_index_dailybasic r
          WHERE r.ts_code = '000300.SH' AND r.trade_date >= ? AND r.pe_ttm IS NOT NULL
            AND r.revision = (SELECT MAX(r2.revision) FROM raw_index_dailybasic r2
                               WHERE r2.ts_code = r.ts_code AND r2.trade_date = r.trade_date)`,
      )
      .all(cutoff) as Array<{ trade_date: string; pe_ttm: number }>
    if (rows.length > 1) {
      const vals = rows.map((r) => r.pe_ttm)
      const stats = computeScoreStats(vals, latest.pe_ttm)
      percentile = stats.percentile
    }
  } catch {
    percentile = null
  }
  return { date: latest.trade_date, pe: latest.pe_ttm, percentile5y: percentile }
}

export function buildQuickTiles(db: Database.Database, factors: FactorSnapshot[]): QuickTile[] {
  const tiles: QuickTile[] = []

  const pmi = latestMacroPeriods(db, 'pmi', 2)
  if (pmi.length) {
    const cur = pmi[0]
    const prev = pmi[1]
    const diff = prev ? cur.value - prev.value : null
    const side = cur.value >= 50 ? '荣枯线上' : '荣枯线下'
    tiles.push({
      key: 'pmi',
      label: 'PMI',
      value: cur.value.toFixed(1),
      unit: '',
      sub: `${side}${diff !== null ? ` · 环比 ${fmtSigned(diff, 1)}` : ''}`,
      tone: cur.value >= 50 ? 'cold' : 'warm',
    })
  }

  const cpi = latestMacroPeriods(db, 'cpi_yoy', 2)
  if (cpi.length) {
    const cur = cpi[0]
    const prev = cpi[1]
    tiles.push({
      key: 'cpi',
      label: 'CPI 同比',
      value: fmtSigned(cur.value, 1),
      unit: '%',
      sub: prev ? `前值 ${fmtSigned(prev.value, 1)}%` : '',
      tone: 'neutral',
    })
  }

  const afre = latestMacroPeriods(db, 'afre_stock_yoy', 2)
  const afreFactor = factors.find((f) => f.factorName === 'afre_impulse')
  if (afre.length) {
    const cur = afre[0]
    const impulse = afreFactor?.rawValue
    tiles.push({
      key: 'afre',
      label: '社融存量同比',
      value: cur.value.toFixed(1),
      unit: '%',
      sub: impulse !== null && impulse !== undefined ? `脉冲 ${fmtSigned(impulse, 1)}pp` : '',
      tone: 'neutral',
    })
  }

  const bond = bondLatest(db)
  if (bond) {
    tiles.push({
      key: 'bond10y',
      label: '10Y 国债',
      value: bond.y10y.toFixed(2),
      unit: '%',
      sub: bond.chgBp3m !== null ? `近 3 月 ${fmtSigned(bond.chgBp3m, 1)}bp` : '',
      tone: 'neutral',
    })
  }

  const erp = factors.find((f) => f.factorName === 'erp')
  if (erp && erp.rawValue !== null) {
    tiles.push({
      key: 'erp',
      label: 'ERP',
      value: erp.rawValue.toFixed(2),
      unit: '%',
      sub: `滚动分位 ${erp.percentileText}`,
      tone: erp.percentileTone,
    })
  }

  const pe = hs300Pe(db)
  if (pe) {
    const band = bandOf(pe.percentile5y)
    tiles.push({
      key: 'hs300pe',
      label: '沪深300 PE(TTM)',
      value: pe.pe.toFixed(2),
      unit: '',
      sub: pe.percentile5y !== null ? `近 5 年分位 ${fmtPercentile(pe.percentile5y)}` : '近 5 年分位 —',
      tone: band?.tone ?? 'neutral',
    })
  }

  return tiles
}

// ---------------------------------------------------------------------------
// 总览
// ---------------------------------------------------------------------------
interface TrendDbRow {
  asof_date: string
  score: number | null
  z: number | null
  grade: number | null
  final_position: number | null
  overlay_state: number
  overlay_factor: number
  carry_used: number
}

export function loadOverview(db: Database.Database, now: Date = new Date()): OverviewPayload {
  const specVersion = currentSpecVersion(db)
  const verdict = loadVerdict(db)
  const strategy = resolveActiveStrategy(db, verdict)
  const strategyLabel = STRATEGY_LABELS[strategy] ?? strategy
  const signalRow = latestSignalRow(db, strategy, specVersion)

  let signal: SignalSummary = { ...EMPTY_SIGNAL, strategy, strategyLabel }
  let factors: FactorSnapshot[] = []
  let trend: TrendPoint[] = []
  let freshnessDetail: FreshnessDetail = { available: 0, total: 6, note: null }

  if (signalRow) {
    factors = loadFactorSnapshots(db, signalRow.asof_date, specVersion)
    // 只展示该策略包含的因子（五因子策略不含社融脉冲；六因子含全部六个）
    const sigPct = parseDetail(signalRow.factor_percentile) ?? {}
    const sigStatus = parseDetail(signalRow.factor_status) ?? {}
    const present = new Set([...Object.keys(sigStatus), ...Object.keys(sigPct)])
    if (present.size) factors = factors.filter((f) => present.has(f.factorName))
    // factor_value 缺失时用 signal_log 当时的因子快照兜底
    factors = factors.map((f) => {
      if (f.percentile !== null) return f
      const p = sigPct[f.factorName]
      if (typeof p === 'number' && Number.isFinite(p)) {
        const band = bandOf(p)
        return {
          ...f,
          percentile: p,
          percentileText: fmtPercentile(p),
          percentileBand: band?.band ?? null,
          percentileTone: band?.tone ?? 'muted',
          bandLabel: band?.label ?? null,
          signal: signalOf(p),
          contribution: contributionOf(p),
        }
      }
      return f
    })

    const history = db
      .prepare(
        `SELECT asof_date, score FROM signal_log
          WHERE strategy = ? AND spec_version = ? AND score IS NOT NULL
          ORDER BY asof_date`,
      )
      .all(strategy, specVersion) as Array<{ asof_date: string; score: number }>
    const cutoff = addYearsCompact(signalRow.asof_date, -5)
    const recent = history.filter((h) => h.asof_date >= cutoff)
    const stats = computeScoreStats(
      recent.map((h) => h.score),
      signalRow.score,
    )
    const temp = temperatureOf(signalRow.z)

    const nextRow = db
      .prepare(
        `SELECT MAX(cal_date) AS d FROM raw_trade_cal
          WHERE exchange = 'SSE' AND is_open = 1
            AND substr(cal_date, 1, 6) = (
              SELECT MIN(substr(cal_date, 1, 6)) FROM raw_trade_cal
               WHERE exchange = 'SSE' AND is_open = 1 AND substr(cal_date, 1, 6) > ?
            )`,
      )
      .get(signalRow.asof_date.slice(0, 6)) as { d: string | null } | undefined

    signal = {
      strategy,
      strategyLabel,
      asofDate: fmtCompactDate(signalRow.asof_date),
      nAvailable: signalRow.n_available,
      nTotal: factors.length || 6,
      score: signalRow.score,
      m: signalRow.m,
      s: signalRow.s,
      z: signalRow.z,
      grade: signalRow.grade,
      gradeLabel: signalRow.grade !== null ? (GRADE_LABELS[signalRow.grade] ?? null) : null,
      gradePosition: signalRow.grade_position,
      overlayState: signalRow.overlay_state === 1,
      overlayFactor: signalRow.overlay_factor,
      carryUsed: signalRow.carry_used === 1,
      finalPosition: signalRow.final_position,
      finalPositionCheng: positionToCheng(signalRow.final_position),
      dataCutoff: signalRow.data_cutoff ? fmtCompactDate(signalRow.data_cutoff) : null,
      reason: signalRow.reason ?? '',
      temperature: temp?.label ?? null,
      temperatureTone: temp?.tone ?? 'neutral',
      scorePercentile5y: stats.percentile,
      scoreMedian5y: stats.median,
      scoreHistoryCount5y: stats.count,
      nextDecisionDate: nextRow?.d ? fmtCompactDate(nextRow.d) : null,
    }

    const trendRows = db
      .prepare(
        `SELECT asof_date, score, z, grade, final_position, overlay_state, overlay_factor, carry_used
           FROM signal_log WHERE strategy = ? AND spec_version = ? ORDER BY asof_date DESC LIMIT 12`,
      )
      .all(strategy, specVersion) as TrendDbRow[]
    trend = trendRows.reverse().map((r) => ({
      asofDate: fmtCompactDate(r.asof_date),
      score: r.score,
      z: r.z,
      grade: r.grade,
      gradeLabel: r.grade !== null ? (GRADE_LABELS[r.grade] ?? null) : null,
      finalPosition: r.final_position,
      finalPositionCheng: positionToCheng(r.final_position),
      overlayState: r.overlay_state === 1,
      overlayFactor: r.overlay_factor,
      carryUsed: r.carry_used === 1,
    }))

    const available = factors.filter((f) => f.status === 'ok' && f.percentile !== null)
    const unavailable = factors.filter((f) => f.status !== 'ok' || f.percentile === null)
    const notes: string[] = []
    const margin = factors.find((f) => f.factorName === 'margin_sentiment')
    if (margin?.dataDate && margin.dataDate < (fmtCompactDate(signalRow.asof_date) as string)) {
      notes.push(`两融数据截至 T−1（${margin.dataDate}）`)
    }
    if (unavailable.length) notes.push(`因子不可用：${unavailable.map((f) => f.nameZh).join('、')}`)
    freshnessDetail = { available: available.length, total: factors.length, note: notes.length ? notes.join(' · ') : null }
  } else {
    factors = loadFactorSnapshots(db, '99999999', specVersion)
    freshnessDetail = { available: 0, total: factors.length || 6, note: '尚无决策信号（signal_log 为空）' }
  }

  const contributions = factors
    .slice()
    .sort((a, b) => Math.abs(b.contribution ?? -1) - Math.abs(a.contribution ?? -1) || (b.percentile ?? 0) - (a.percentile ?? 0))
  const consistency = { long: 0, short: 0, neutral: 0 }
  for (const f of factors) {
    const s = signalOf(f.percentile)
    if (s === 'long') consistency.long++
    else if (s === 'short') consistency.short++
    else if (s === 'neutral') consistency.neutral++
  }

  let dataAsOfCompact: string | null = null
  try {
    const row = db.prepare(`SELECT MAX(trade_date) AS d FROM raw_index_daily WHERE ts_code = '000300.SH'`).get() as
      | { d: string | null }
      | undefined
    dataAsOfCompact = row?.d ?? null
  } catch {
    dataAsOfCompact = null
  }
  if (!dataAsOfCompact && signal.asofDate) dataAsOfCompact = signal.asofDate.replace(/-/g, '')
  const dataAsOf = dataAsOfCompact ? fmtCompactDate(dataAsOfCompact) : null
  const freshness = computeFreshness(dataAsOf, now)

  const specs = tableExists(db, 'factor_spec')
    ? (db.prepare(`SELECT freq, window_n FROM factor_spec`).all() as Array<{ freq: 'D' | 'M'; window_n: number }>)
    : []
  const dWin = specs.find((s) => s.freq === 'D')?.window_n ?? 750
  const mWin = specs.find((s) => s.freq === 'M')?.window_n ?? 36
  const windowSummary = `日频 ${dWin} 个可用观测 · 月频 ${mWin} 个月`
  const reasons = buildReasons(factors)

  return {
    generatedAt: localDateTime(now),
    positionMode: verdict.positionMode,
    specVersion,
    activeStrategy: strategy,
    strategyLabel,
    verdict,
    signal,
    factors,
    contributions,
    consistency,
    freshnessDetail,
    freshness,
    reasons,
    trend,
    quickTiles: buildQuickTiles(db, factors),
    meta: {
      windowSummary,
      evaluationRule: '每月最后一个交易日评估 · 综合分等权',
    },
  }
}

// ---------------------------------------------------------------------------
// 因子详情（含历史序列）
// ---------------------------------------------------------------------------
interface FactorValueHistRow {
  trade_date: string
  factor_name: string
  raw_value: number | null
  percentile: number | null
  status: FactorStatus
  data_date: string | null
  computed_at: string
}

export function loadFactors(db: Database.Database, years: RangeYears): FactorsPayload {
  const specVersion = currentSpecVersion(db)
  const verdict = loadVerdict(db)
  const strategy = resolveActiveStrategy(db, verdict)
  const latest = db
    .prepare(`SELECT MAX(trade_date) AS d FROM factor_value WHERE spec_version = ?`)
    .get(specVersion) as { d: string | null } | undefined
  const latestCompact = latest?.d ?? null
  if (!latestCompact) {
    return { years, latestTradeDate: null, rangeStart: null, strategy, factors: loadFactorSnapshots(db, '99999999', specVersion) }
  }
  const rangeStartCompact = addYearsCompact(latestCompact, -years)
  const rows = db
    .prepare(
      `SELECT trade_date, factor_name, raw_value, percentile, status, data_date, computed_at
         FROM factor_value
        WHERE spec_version = ? AND trade_date >= ?
        ORDER BY trade_date, factor_name, computed_at`,
    )
    .all(specVersion, rangeStartCompact) as FactorValueHistRow[]
  // 同一 (trade_date, factor) 若多版本，保留最后 computed_at（Map 保留第一次插入顺序）
  const dedup = new Map<string, FactorValueHistRow>()
  for (const r of rows) dedup.set(`${r.trade_date}|${r.factor_name}`, r)
  const factors = loadFactorSnapshots(db, latestCompact, specVersion)
  for (const f of factors) {
    const pts: FactorHistoryPoint[] = []
    let lastMonth = ''
    for (const r of dedup.values()) {
      if (r.factor_name !== f.factorName) continue
      const point: FactorHistoryPoint = {
        date: fmtCompactDate(r.trade_date) as string,
        raw: r.raw_value,
        percentile: r.percentile,
        status: r.status,
        dataDate: r.data_date ? fmtCompactDate(r.data_date) : null,
      }
      if (f.freq === 'M') {
        // 月频因子按评估月取每月最后一个交易日一个点（同月后面的点覆盖前面的）
        const ym = r.trade_date.slice(0, 6)
        if (ym === lastMonth && pts.length) pts[pts.length - 1] = point
        else {
          pts.push(point)
          lastMonth = ym
        }
      } else {
        pts.push(point)
      }
    }
    f.history = pts
  }
  return {
    years,
    latestTradeDate: fmtCompactDate(latestCompact),
    rangeStart: fmtCompactDate(rangeStartCompact),
    strategy,
    factors,
  }
}

// ---------------------------------------------------------------------------
// 历史分位与宏观指标
// ---------------------------------------------------------------------------
function compactOfDate(d: string): string {
  return d.replace(/-/g, '')
}

function monthlyFromDaily(rows: Array<{ date: string; value: number | null }>, cutoffCompact: string): MacroSeriesPoint[] {
  const byMonth = new Map<string, MacroSeriesPoint>()
  for (const r of rows) {
    const compact = compactOfDate(r.date)
    if (compact < cutoffCompact || r.value === null || !Number.isFinite(r.value)) continue
    const ym = compact.slice(0, 6)
    byMonth.set(ym, { date: fmtCompactDate(compact) as string, value: r.value })
  }
  return Array.from(byMonth.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, p]) => p)
}

function macroDailySeries(db: Database.Database, indicator: string, cutoffCompact: string): MacroSeriesPoint[] {
  if (!tableExists(db, 'macro_daily_latest')) return []
  const rows = db
    .prepare(`SELECT trade_date AS date, value FROM macro_daily_latest WHERE indicator = ? AND trade_date >= ? ORDER BY trade_date`)
    .all(indicator, cutoffCompact) as Array<{ date: string; value: number | null }>
  return monthlyFromDaily(rows, cutoffCompact)
}

export function loadMacro(db: Database.Database, years: RangeYears): MacroPayload {
  const specVersion = currentSpecVersion(db)
  const verdict = loadVerdict(db)
  const strategy = resolveActiveStrategy(db, verdict)
  let latestCompact = '20261231'
  try {
    const row = db.prepare(`SELECT MAX(trade_date) AS d FROM raw_index_daily WHERE ts_code = '000300.SH'`).get() as
      | { d: string | null }
      | undefined
    if (row?.d) latestCompact = row.d
  } catch {
    /* 保持默认截止 */
  }
  const cutoff = addYearsCompact(latestCompact, -years)
  const charts: MacroChartSeries[] = []

  const addSeries = (
    key: string,
    label: string,
    unit: string,
    hint: string,
    points: MacroSeriesPoint[],
    threshold: number | null,
    thresholdLabel: string | null,
  ): void => {
    const withVal = points.filter((p) => p.value !== null)
    const last = withVal.length ? withVal[withVal.length - 1] : null
    charts.push({ key, label, unit, hint, threshold, thresholdLabel, points, latest: last ? { date: last.date, value: last.value as number } : null })
  }

  addSeries(
    'pmi',
    '制造业 PMI',
    '点',
    '荣枯线 50；发布日后第 1 个交易日可用',
    macroDailySeries(db, 'pmi', cutoff),
    50,
    '荣枯线 50',
  )
  addSeries(
    'cpi_yoy',
    'CPI 同比',
    '%',
    '全国居民消费价格同比；0 轴区分通胀与通缩',
    macroDailySeries(db, 'cpi_yoy', cutoff),
    0,
    '0 轴',
  )

  const m1 = macroDailySeries(db, 'm1_yoy', cutoff)
  const m2 = macroDailySeries(db, 'm2_yoy', cutoff)
  const m2ByMonth = new Map(m2.map((p) => [p.date.slice(0, 7), p.value] as const))
  const scissors: MacroSeriesPoint[] = m1
    .filter((p) => p.value !== null && m2ByMonth.has(p.date.slice(0, 7)))
    .map((p) => ({ date: p.date, value: (p.value as number) - (m2ByMonth.get(p.date.slice(0, 7)) as number) }))
  addSeries('m1_m2', 'M1−M2 剪刀差', 'pp', 'M1 同比 − M2 同比；0 轴区分资金活化强弱', scissors, 0, '0 轴')

  addSeries(
    'afre_stock_yoy',
    '社融存量同比',
    '%',
    '央行社融存量同比；发布日后第 1 个交易日可用',
    macroDailySeries(db, 'afre_stock_yoy', cutoff),
    null,
    null,
  )

  if (tableExists(db, 'v_bond_yield_daily')) {
    const rows = db
      .prepare(`SELECT date, y_10y AS value FROM v_bond_yield_daily WHERE y_10y IS NOT NULL AND date >= ? ORDER BY date`)
      .all(cutoff) as Array<{ date: string; value: number | null }>
    addSeries('bond_10y', '10Y 国债收益率', '%', '中债国债收益率曲线 10 年期', monthlyFromDaily(rows, cutoff), null, null)
  }

  if (tableExists(db, 'raw_index_dailybasic')) {
    const rows = db
      .prepare(
        `SELECT r.trade_date AS date, r.pe_ttm AS value
           FROM raw_index_dailybasic r
          WHERE r.ts_code = '000300.SH' AND r.trade_date >= ? AND r.pe_ttm IS NOT NULL
            AND r.revision = (SELECT MAX(r2.revision) FROM raw_index_dailybasic r2
                               WHERE r2.ts_code = r.ts_code AND r2.trade_date = r.trade_date)
          ORDER BY r.trade_date`,
      )
      .all(cutoff) as Array<{ date: string; value: number | null }>
    addSeries('hs300_pe', '沪深300 PE(TTM)', '倍', 'Tushare 自算滚动市盈率，非中证官方', monthlyFromDaily(rows, cutoff), null, null)
  }

  const factors = (() => {
    const latest = db
      .prepare(`SELECT MAX(trade_date) AS d FROM factor_value WHERE spec_version = ?`)
      .get(specVersion) as { d: string | null } | undefined
    return latest?.d ? loadFactorSnapshots(db, latest.d, specVersion) : []
  })()

  return {
    years,
    rangeStart: fmtCompactDate(cutoff),
    quickTiles: buildQuickTiles(db, factors),
    charts,
  }
}

// ---------------------------------------------------------------------------
// 数据源状态与决策日志
// ---------------------------------------------------------------------------
export function loadDataStatus(
  db: Database.Database,
  dbPath: string,
  opts: { now?: Date; tokenConfigured?: boolean; syncRunning?: boolean } = {},
): DataStatusPayload {
  const now = opts.now ?? new Date()
  const base = buildStatusPayload(db, dbPath, { tokenConfigured: opts.tokenConfigured })
  const sources = base.sources.map((s) => ({
    key: s.key,
    nameZh: s.nameZh,
    provider: s.provider,
    freq: s.freq,
    description: s.description,
    rawTable: s.rawTable,
    status: s.status,
    lastDate: s.lastDate,
    minDate: s.minDate,
    maxDate: s.maxDate,
    totalRows: s.totalRows,
    rowCount: s.rowCount,
    lastSyncAt: s.lastSyncAt,
    okAt: s.okAt,
    error: s.error,
    validationStatus: s.validationStatus,
    validationAt: s.validationAt,
    validationIssues: s.validationIssues,
    note: s.note ?? null,
    api: s.api ?? null,
  }))
  const countStatus = (pred: (s: (typeof sources)[number]) => boolean): number => sources.filter(pred).length
  const okSources = countStatus((s) => s.status === 'ok')
  const warnSources = countStatus((s) => s.status === 'warn')
  const failedSources = countStatus((s) => s.status === 'failed' || s.status === 'rate_limited')
  const otherSources = sources.length - okSources - warnSources - failedSources
  const runningFromDb = countStatus((s) => s.status === 'running') > 0

  const verdict = loadVerdict(db)
  const strategy = resolveActiveStrategy(db, verdict)
  const strategyLabel = STRATEGY_LABELS[strategy] ?? strategy
  const specVersion = currentSpecVersion(db)

  // 名称与顺序
  const metas = tableExists(db, 'factor_meta')
    ? (db.prepare(`SELECT factor_name, name_zh FROM factor_meta ORDER BY sort_order`).all() as Array<{ factor_name: string; name_zh: string }>)
    : []
  const nameZh = new Map(metas.map((m) => [m.factor_name, FACTOR_CANONICAL_META[m.factor_name]?.nameZh ?? m.name_zh] as const))
  const order = new Map(metas.map((m, i) => [m.factor_name, i] as const))

  // 沪深300 收盘（事后收益参考）
  const closes: Array<{ trade_date: string; close: number }> = []
  try {
    if (tableExists(db, 'raw_index_daily')) {
      const rows = db
        .prepare(
          `SELECT r.trade_date, r.close FROM raw_index_daily r
            WHERE r.ts_code = '000300.SH' AND r.close IS NOT NULL
              AND r.revision = (SELECT MAX(r2.revision) FROM raw_index_daily r2
                                  WHERE r2.ts_code = r.ts_code AND r2.trade_date = r.trade_date)
            ORDER BY r.trade_date`,
        )
        .all() as Array<{ trade_date: string; close: number }>
      closes.push(...rows)
    }
  } catch {
    /* 无行情时事后收益留空 */
  }
  const latestClose = closes.length ? closes[closes.length - 1] : null
  const closeOnOrAfter = (compactDate: string): number | null => {
    if (!closes.length) return null
    // 二分查找第一个 >= compactDate 的交易日收盘
    let lo = 0
    let hi = closes.length - 1
    let ans: number | null = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (closes[mid].trade_date >= compactDate) {
        ans = closes[mid].close
        hi = mid - 1
      } else lo = mid + 1
    }
    return ans
  }

  let decisionLog: DecisionSnapshot[] = []
  if (tableExists(db, 'signal_log')) {
    const rows = db
      .prepare(
        `SELECT * FROM signal_log WHERE strategy = ? AND spec_version = ? ORDER BY asof_date DESC LIMIT 24`,
      )
      .all(strategy, specVersion) as SignalLogDbRow[]
    decisionLog = rows.map((r) => {
      const pctMap = parseDetail(r.factor_percentile) ?? {}
      const statusMap = parseDetail(r.factor_status) ?? {}
      const factors = Object.keys({ ...pctMap, ...statusMap })
        .map((name) => ({
          factorName: name,
          nameZh: nameZh.get(name) ?? name,
          percentile: typeof pctMap[name] === 'number' ? (pctMap[name] as number) : null,
          status: typeof statusMap[name] === 'string' ? (statusMap[name] as string) : 'missing',
        }))
        .sort((a, b) => (order.get(a.factorName) ?? 99) - (order.get(b.factorName) ?? 99))
      const startClose = closeOnOrAfter(r.asof_date)
      const postReturnPct =
        startClose && latestClose && startClose > 0 ? (latestClose.close / startClose - 1) * 100 : null
      return {
        asofDate: fmtCompactDate(r.asof_date) as string,
        strategy: r.strategy,
        nAvailable: r.n_available,
        score: r.score,
        m: r.m,
        s: r.s,
        z: r.z,
        grade: r.grade,
        gradeLabel: r.grade !== null ? (GRADE_LABELS[r.grade] ?? null) : null,
        gradePosition: r.grade_position,
        finalPosition: r.final_position,
        overlayState: r.overlay_state === 1,
        overlayFactor: r.overlay_factor,
        carryUsed: r.carry_used === 1,
        dataCutoff: r.data_cutoff ? fmtCompactDate(r.data_cutoff) : null,
        reason: r.reason ?? '',
        factors,
        postReturnPct,
      }
    })
  }

  return {
    generatedAt: localDateTime(now),
    dbPath,
    dbSizeBytes: base.dbSizeBytes,
    tokenConfigured: base.tokenConfigured,
    summary: {
      totalSources: sources.length,
      okSources,
      warnSources,
      failedSources,
      otherSources,
      lastRunAt: base.summary.lastRunAt,
      lastRunId: base.summary.lastRunId,
      running: Boolean(opts.syncRunning) || runningFromDb,
    },
    sources,
    recentLogs: base.recentLogs,
    strategy,
    strategyLabel,
    positionMode: verdict.positionMode,
    decisionLog,
  }
}
