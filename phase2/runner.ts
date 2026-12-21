/**
 * 阶段二计算层：
 * - seedFactorSpec：把 factor-spec-v1 的冻结参数写入 factor_spec，并按 §5.4 更新 factor_meta；
 * - 面板与分位：factor_value（每个交易日、每个因子的有向原值与滚动分位，带 spec_version 与 params_hash）；
 * - macro_daily_latest：月频/季频指标的 PIT 逐日物化表（前向填充从发布日之后第 1 个交易日起）；
 * - 决策日志：signal_log 只追加（asof_date, strategy, spec_version, params_hash 唯一，重算同版本跳过、新版本追加）。
 */
import type Database from 'better-sqlite3'
import { INDICATOR_REGISTRY } from '../shared/schema'
import { ingestRawRows } from '../scripts/ingest'
import { fmtDateTimeLocal } from '../scripts/util'
import { kthTradingDayAfter, lastTradingDayOfMonth, monthEndDecisionDays } from './calendar'
import { ensurePhase2Schema } from './ddl'
import { buildFactorValues, loadInputs, type FactorValue, type PanelInputs } from './panel'
import { computeSignalSeries, firstNormalDecision, type SignalRow } from './signals'
import { FACTOR_DEFS, SEGMENTS, SPEC_VERSION, baselineParams, factorParamsHash, type RunParams, type SegmentId } from './spec'
import { buildPanel, type Panel } from './panel'
import { computeOverlay } from './signals'
import { canonicalJson, paramsHash } from './spec'

export const FACTOR_META_V1: Array<{
  factorName: string
  nameZh: string
  category: string
  sourceIndicators: string
  direction: string
  calcNote: string
  sortOrder: number
}> = [
  {
    factorName: 'erp', nameZh: '股债利差 ERP', category: '估值/风险溢价',
    sourceIndicators: 'index_dailybasic(000300.SH pe_ttm); bond_yield_10y', direction: '越高越利多',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md；PE 口径为 Tushare 自算滚动市盈率，非中证官方', sortOrder: 10,
  },
  {
    factorName: 'afre_impulse', nameZh: '社融脉冲', category: '信用', sourceIndicators: 'afre_stock_yoy', direction: '越高越利多',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md；2019-11 及以前为首次发布口径，2019-12 起为现行口径', sortOrder: 20,
  },
  {
    factorName: 'pmi', nameZh: 'PMI', category: '增长', sourceIndicators: 'pmi', direction: '越高越利多',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 30,
  },
  {
    factorName: 'ppi_yoy', nameZh: 'PPI 同比', category: '通胀/盈利周期', sourceIndicators: 'ppi_yoy', direction: '越高越利多',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 40,
  },
  {
    factorName: 'bond_yield_10y_trend', nameZh: '10Y 国债收益率趋势', category: '利率/流动性', sourceIndicators: 'bond_yield_10y', direction: '下行越利多',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 50,
  },
  {
    factorName: 'margin_sentiment', nameZh: '两融情绪（反向）', category: '资金/热度', sourceIndicators: 'margin(SSE,SZSE).rzye; daily_info float_mv', direction: '越高越利空（反向）',
    calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 60,
  },
]

/** 写入/更新 factor_spec（六行冻结参数）与 factor_meta（§5.4） */
export function seedFactorSpec(db: Database.Database, now: Date = new Date()): void {
  ensurePhase2Schema(db)
  const frozenAt = fmtDateTimeLocal(now)
  const upsertSpec = db.prepare(
    `INSERT INTO factor_spec (factor_name, spec_version, source_ref, raw_formula, freq, window_n, history_start, availability_rule,
       buffer_k, max_age_value, max_age_unit, status, frozen_at)
     VALUES (@factorName, @specVersion, @sourceRef, @rawFormula, @freq, @windowN, @historyStart, @availabilityRule,
       @bufferK, @maxAgeValue, @maxAgeUnit, 'active', @frozenAt)
     ON CONFLICT(factor_name) DO UPDATE SET
       spec_version = excluded.spec_version, source_ref = excluded.source_ref, raw_formula = excluded.raw_formula,
       freq = excluded.freq, window_n = excluded.window_n, history_start = excluded.history_start,
       availability_rule = excluded.availability_rule, buffer_k = excluded.buffer_k,
       max_age_value = excluded.max_age_value, max_age_unit = excluded.max_age_unit, status = excluded.status`,
  )
  const upsertMeta = db.prepare(
    `INSERT INTO factor_meta (factor_name, name_zh, category, source_indicators, direction, status, calc_note, sort_order)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT(factor_name) DO UPDATE SET
       name_zh = excluded.name_zh, category = excluded.category, source_indicators = excluded.source_indicators,
       direction = excluded.direction, status = excluded.status, calc_note = excluded.calc_note, sort_order = excluded.sort_order`,
  )
  db.transaction(() => {
    for (const m of FACTOR_META_V1) {
      const def = FACTOR_DEFS[m.factorName]
      upsertSpec.run({
        factorName: def.name,
        specVersion: SPEC_VERSION,
        sourceRef: def.sourceRef,
        rawFormula: def.rawFormula,
        freq: def.freq,
        windowN: def.windowN,
        historyStart: def.historyStart,
        availabilityRule: def.availabilityRule,
        bufferK: def.bufferK,
        maxAgeValue: def.maxAgeValue,
        maxAgeUnit: def.maxAgeUnit,
        frozenAt,
      })
      upsertMeta.run(m.factorName, m.nameZh, m.category, m.sourceIndicators, m.direction, m.calcNote, m.sortOrder)
    }
  })()
}

/** 写入 factor_value（六因子、主口径冻结参数；同 spec_version+params_hash 重算即覆盖同版本，其他版本保留） */
export function writeFactorValues(
  db: Database.Database,
  inputs: PanelInputs,
  now: Date = new Date(),
): { rows: number; byFactor: Record<string, number> } {
  ensurePhase2Schema(db)
  const computedAt = fmtDateTimeLocal(now)
  const ins = db.prepare(
    `INSERT OR REPLACE INTO factor_value (trade_date, factor_name, spec_version, params_hash, raw_value, percentile, status, data_date, n_obs, detail, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const byFactor: Record<string, number> = {}
  let total = 0
  db.transaction(() => {
    // 只落六个冻结因子（factor_meta 六行）；流量代理脉冲只用于代理脉冲扩展段与敏感性，在内存里算
    for (const name of Object.keys(FACTOR_DEFS)) {
      if (!FACTOR_META_V1.some((m) => m.factorName === name)) continue
      const def = FACTOR_DEFS[name]
      const values = buildFactorValues(inputs, def)
      const hash = factorParamsHash(SPEC_VERSION, def)
      // 同一版本的旧行以本次重算为准：本次样本之外的旧行清掉（不同 params_hash 的旧版本不动）
      db.prepare(`DELETE FROM factor_value WHERE factor_name = ? AND spec_version = ? AND params_hash = ?`).run(def.name, SPEC_VERSION, hash)
      let n = 0
      for (const d of inputs.days) {
        const v: FactorValue | undefined = values[d]
        if (!v) continue
        ins.run(
          d, def.name, SPEC_VERSION, hash, v.raw, v.percentile, v.status, v.dataDate, v.nObs,
          v.detail ? JSON.stringify(v.detail) : null, computedAt,
        )
        n++
      }
      byFactor[name] = n
      total += n
    }
  })()
  return { rows: total, byFactor }
}

/**
 * macro_daily_latest：每个交易日、每个月频/季频指标取"当日可得（可用日 ≤ 当日）的最新一期"。
 * 可用日 = 发布日之后第 1 个交易日（buffer k=1，主口径）。整表重算（物化表）。
 */
export function buildMacroDailyLatest(db: Database.Database, inputs: PanelInputs): { rows: number; indicators: number } {
  ensurePhase2Schema(db)
  const inds = INDICATOR_REGISTRY.filter((i) => i.freq === 'M' || i.freq === 'Q')
  const raw = db
    .prepare(`SELECT indicator, period, value, publish_date FROM v_macro_latest WHERE value IS NOT NULL`)
    .all() as Array<{ indicator: string; period: string; value: number; publish_date: string | null }>
  const byInd = new Map<string, Array<{ period: string; value: number }>>()
  for (const r of raw) {
    const list = byInd.get(r.indicator) ?? []
    list.push({ period: String(r.period), value: Number(r.value) })
    byInd.set(r.indicator, list)
  }
  const ins = db.prepare(
    `INSERT OR REPLACE INTO macro_daily_latest (trade_date, indicator, period, value, publish_date, publish_date_est, available_date)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  let total = 0
  let count = 0
  db.transaction(() => {
    db.prepare(`DELETE FROM macro_daily_latest`).run()
    for (const meta of inds) {
      const pts = (byInd.get(meta.indicator) ?? []).slice().sort((a, b) => (a.period < b.period ? -1 : 1))
      if (pts.length === 0) continue
      count++
      // 每个观测的发布日与可用日
      const obs = pts
        .map((p) => {
          const rc = inputs.releaseCal[`${meta.releaseSeries}|${p.period}`]
          const pub = rc?.publishDate ?? null
          const available = pub ? kthTradingDayAfter(inputs.days, pub, 1) : null
          return { period: p.period, value: p.value, publishDate: pub, available, isEst: rc?.isEst ?? true }
        })
        .filter((o): o is { period: string; value: number; publishDate: string; available: string; isEst: boolean } => Boolean(o.available && o.publishDate))
      if (obs.length === 0) continue
      for (const d of inputs.days) {
        let latest: (typeof obs)[number] | null = null
        for (let i = obs.length - 1; i >= 0; i--) {
          if (obs[i].available <= d) {
            latest = obs[i]
            break
          }
        }
        if (!latest) continue
        ins.run(d, meta.indicator, latest.period, latest.value, latest.publishDate, latest.isEst ? 1 : 0, latest.available)
        total++
      }
    }
  })()
  return { rows: total, indicators: count }
}

export interface ComputedSignalRow extends SignalRow {
  paramsHash: string
  strategy: string
  specVersion: string
}

export const SIGNAL_STRATEGIES: SegmentId[] = ['ext4', 'main5', 'inc6', 'ext4_proxy']

export interface StrategySignals {
  segment: SegmentId
  params: RunParams
  effectiveStart: string | null
  rows: ComputedSignalRow[]
  decisionsEvaluated: number
}

/**
 * 对一段（固定因子集）从名义首个决策日起算决策日序列：
 * 名义起点 = 该段首个决策日所在月的最后一个交易日；若当日因子窗口未满（如 60 个月窗口敏感性），
 * 有效起点顺延到第一个"可用因子数 ≥ minNormalN"的决策日。
 */
export function computeStrategySignals(
  inputs: PanelInputs,
  fullCal: string[],
  params: RunParams,
  endDate: string,
): { rows: ComputedSignalRow[]; effectiveStart: string | null; panel: ReturnType<typeof buildPanelFast> } {
  const seg = SEGMENTS[params.segment]
  const p: RunParams = { ...params, endDate: params.endDate ?? endDate, decisionEndDate: params.decisionEndDate ?? endDate }
  const decisionsAll = monthEndDecisionDays(fullCal).filter((d) => d <= (p.decisionEndDate as string))
  const nominalStart = lastTradingDayOfMonth(fullCal, seg.firstDecisionMonth)
  const candidates = nominalStart ? decisionsAll.filter((d) => d >= nominalStart) : []
  const panel = buildPanelFast(inputs, p)
  const overlayState = overlayFor(inputs, p)
  const ctx = { overlayState }
  if (candidates.length === 0) return { rows: [], effectiveStart: null, panel }
  const first = firstNormalDecision(panel, p, candidates)
  if (!first) return { rows: [], effectiveStart: null, panel }
  const rows = computeSignalSeries(panel, ctx, p, candidates.filter((d) => d >= first), p.segment).rows
  return { rows: rows.map((r) => ({ ...r, paramsHash: '', specVersion: SPEC_VERSION })), effectiveStart: first, panel }
}

// ---- 面板/叠加状态的小缓存（按因子定义或叠加参数指纹）----

const panelMemo = new WeakMap<PanelInputs, Map<string, Panel>>()
const overlayMemo = new WeakMap<PanelInputs, Map<string, Record<string, boolean>>>()

/** 因子面板（按 factorDefs 定义指纹缓存；同一 inputs 对象内复用） */
export function buildPanelFast(inputs: PanelInputs, params: RunParams): Panel {
  const key = canonicalJson(params.factorDefs)
  let m = panelMemo.get(inputs)
  if (!m) {
    m = new Map()
    panelMemo.set(inputs, m)
  }
  const hit = m.get(key)
  if (hit) return hit
  const panel = buildPanel(inputs, params.factorDefs)
  m.set(key, panel)
  return panel
}

/** 风控叠加状态（按 overlay 参数缓存） */
export function overlayFor(inputs: PanelInputs, params: RunParams): Record<string, boolean> {
  const key = canonicalJson(params.overlay)
  let m = overlayMemo.get(inputs)
  if (!m) {
    m = new Map()
    overlayMemo.set(inputs, m)
  }
  const hit = m.get(key)
  if (hit) return hit
  const state = computeOverlay(inputs.days, inputs.indexClose, params.overlay)
  m.set(key, state)
  return state
}

export interface ComputeLayerResult {
  factorValues: { rows: number; byFactor: Record<string, number> }
  macroDailyLatest: { rows: number; indicators: number }
  signals: Array<{ strategy: string; decisions: number; effectiveStart: string | null; lastDecision: string | null; inserted: number; paramsHash: string }>
}

/** 计算层总入口：种子冻结参数 → factor_value → macro_daily_latest → signal_log（4 个策略，只追加） */
export function computeLayer(db: Database.Database, inputs: PanelInputs, fullCal: string[], endDate: string, now: Date = new Date()): ComputeLayerResult {
  ensurePhase2Schema(db)
  seedFactorSpec(db, now)
  const computedAt = fmtDateTimeLocal(now)
  const factorValues = writeFactorValues(db, inputs, now)
  const macroDailyLatest = buildMacroDailyLatest(db, inputs)

  const insSignal = db.prepare(
    `INSERT OR IGNORE INTO signal_log (asof_date, strategy, spec_version, params_hash, n_available, factor_status, factor_percentile,
       score, m, s, z, grade, grade_position, overlay_state, overlay_factor, carry_used, final_position, data_cutoff, reason, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const signals: ComputeLayerResult['signals'] = []
  for (const seg of SIGNAL_STRATEGIES) {
    const params = baselineParams(seg)
    params.endDate = endDate
    params.decisionEndDate = seg === 'ext4_proxy' ? lastTradingDayOfMonth(fullCal, '2016-12') : endDate
    const res = computeStrategySignals(inputs, fullCal, params, endDate)
    const h = paramsHash(params)
    let inserted = 0
    db.transaction(() => {
      for (const r of res.rows) {
        const info = insSignal.run(
          r.asofDate, seg, SPEC_VERSION, h, r.nAvailable, JSON.stringify(r.factorStatus), JSON.stringify(r.factorPercentile),
          r.score, r.m, r.s, r.z, r.grade, r.gradePosition, r.overlayState ? 1 : 0, r.overlayFactor, r.carryUsed ? 1 : 0,
          r.finalPosition, r.dataCutoff, r.reason, computedAt,
        )
        inserted += info.changes
      }
    })()
    signals.push({
      strategy: seg,
      decisions: res.rows.length,
      effectiveStart: res.effectiveStart,
      lastDecision: res.rows.length ? res.rows[res.rows.length - 1].asofDate : null,
      inserted,
      paramsHash: h,
    })
  }
  return { factorValues, macroDailyLatest, signals }
}
