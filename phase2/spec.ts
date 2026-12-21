/**
 * factor-spec-v1 的冻结参数（唯一依据：docs/factor-spec-v1.md，含 2026-12-20 修订 1）。
 * 本文件只放常量与纯函数；用 paramsHash（规范化 JSON 的 sha256 前 16 位）标识一组完整参数，
 * factor_spec / factor_value / signal_log / backtest_run 都带 spec_version 与 params_hash，重算不覆盖旧版本。
 */
import crypto from 'crypto'

export const SPEC_VERSION = 'factor-spec-v1'

/** 年化、股息计提、波动率年化统一用 244 个交易日/年（A 股年均交易日约 243） */
export const TRADING_DAYS_PER_YEAR = 244
export const BOOTSTRAP_SEED = 20261220

/** 档位 → 执行仓位（§4.3：15%、35%、50%、70%、90%）；grade 1..5 */
export const GRADE_POSITIONS: readonly number[] = [0.15, 0.35, 0.5, 0.7, 0.9]
/** 档位 → 建议文案（只用于展示） */
export const GRADE_LABELS: Record<number, string> = { 1: '1–2 成', 2: '3–4 成', 3: '5 成', 4: '6–7 成', 5: '8–9 成' }

export type FactorFreq = 'D' | 'M'
export type AvailabilityRule = 'close_t' | 't_minus_1' | 'release_plus_k'
export type AfreVariant = 'spliced' | 'current_2019' | 'current_all' | 'proxy'

export interface FactorDef {
  name: string
  nameZh: string
  category: string
  sourceRef: string
  rawFormula: string
  freq: FactorFreq
  windowN: number
  /** 历史起点：日频 YYYYMMDD；月频 YYYY-MM；null = 不限 */
  historyStart: string | null
  availabilityRule: AvailabilityRule
  bufferK: number
  maxAgeValue: number
  maxAgeUnit: 'trading_days' | 'calendar_days'
  /** 有向原值方向：+1 原始比值越大越利多；−1 反向（如两融比值） */
  direction: 1 | -1
  /** 共用 indicator 元数据（月频指标名） */
  indicator?: string
  releaseSeries?: string
  /** afre 脉冲口径**/
  afreVariant?: AfreVariant
}

export const FACTOR_DEFS: Record<string, FactorDef> = {
  erp: {
    name: 'erp', nameZh: '股债利差 ERP', category: '估值/风险溢价',
    sourceRef: 'v_index_dailybasic_latest(000300.SH pe_ttm); v_bond_yield_daily(y_10y)',
    rawFormula: '100 / pe_ttm − y_10y，单位 %', freq: 'D', windowN: 750, historyStart: '20060301',
    availabilityRule: 'close_t', bufferK: 0, maxAgeValue: 5, maxAgeUnit: 'trading_days', direction: 1,
  },
  bond_yield_10y_trend: {
    name: 'bond_yield_10y_trend', nameZh: '10Y 国债收益率趋势', category: '利率/流动性',
    sourceRef: 'v_bond_yield_daily(y_10y)',
    rawFormula: '−(y_10y(t) − y_10y(t−63 个可用观测))，单位百分点', freq: 'D', windowN: 750, historyStart: '20060301',
    availabilityRule: 'close_t', bufferK: 0, maxAgeValue: 5, maxAgeUnit: 'trading_days', direction: 1,
  },
  margin_sentiment: {
    name: 'margin_sentiment', nameZh: '两融情绪（反向）', category: '资金/热度',
    sourceRef: 'raw_margin(SSE,SZSE rzye); v_daily_info_latest(SH_A,SH_STAR,SZ_MARKET float_mv)',
    rawFormula: '−(沪深融资余额 / 全A流通市值)，单位 %；固定滞后 T−1', freq: 'D', windowN: 750, historyStart: '20130104',
    availabilityRule: 't_minus_1', bufferK: 0, maxAgeValue: 5, maxAgeUnit: 'trading_days', direction: -1,
  },
  pmi: {
    name: 'pmi', nameZh: 'PMI', category: '增长', sourceRef: 'macro_raw(pmi)', rawFormula: '制造业 PMI 原值',
    freq: 'M', windowN: 36, historyStart: '2005-01', availabilityRule: 'release_plus_k', bufferK: 1,
    maxAgeValue: 45, maxAgeUnit: 'calendar_days', direction: 1, indicator: 'pmi', releaseSeries: 'pmi',
  },
  ppi_yoy: {
    name: 'ppi_yoy', nameZh: 'PPI 同比', category: '通胀/盈利周期', sourceRef: 'macro_raw(ppi_yoy)', rawFormula: 'PPI 同比，单位 %',
    freq: 'M', windowN: 36, historyStart: null, availabilityRule: 'release_plus_k', bufferK: 1,
    maxAgeValue: 45, maxAgeUnit: 'calendar_days', direction: 1, indicator: 'ppi_yoy', releaseSeries: 'ppi',
  },
  afre_impulse: {
    name: 'afre_impulse', nameZh: '社融脉冲', category: '信用', sourceRef: 'afre_history_monthly(afre_impulse_at_release_pp ≤ 2019-11; afre_impulse_revised_pp ≥ 2019-12)',
    rawFormula: '存量同比(m) − 存量同比(m−12)，单位百分点；两端同口径', freq: 'M', windowN: 36, historyStart: '2016-12',
    availabilityRule: 'release_plus_k', bufferK: 1, maxAgeValue: 45, maxAgeUnit: 'calendar_days', direction: 1, afreVariant: 'spliced',
  },
  flow_proxy_impulse: {
    name: 'flow_proxy_impulse', nameZh: '流量代理脉冲（近似口径）', category: '信用（代理）',
    sourceRef: 'afre_history_monthly(proxy_impulse_ttm_pp)',
    rawFormula: '近 12 个月社融增量 ÷ 滚动四季度名义 GDP 的 12 个月变化，单位百分点', freq: 'M', windowN: 36, historyStart: null,
    availabilityRule: 'release_plus_k', bufferK: 1, maxAgeValue: 45, maxAgeUnit: 'calendar_days', direction: 1, afreVariant: 'proxy',
  },
}

/** 代理脉冲扩展段的因子定义：历史起点取 2006-06（首个决策日 2009-06 时窗口 2006-06..2009-05 正好 36 个月） */
export function proxyExtensionDef(): FactorDef {
  return { ...FACTOR_DEFS.flow_proxy_impulse, historyStart: '2006-06' }
}

export type SegmentId = 'ext4' | 'main5' | 'inc6' | 'ext4_proxy'

export interface SegmentDef {
  id: SegmentId
  label: string
  factors: string[]
  /** 首个决策日所在月（该月最后一个交易日） */
  firstDecisionMonth: string
  /** 只报告、不设判定 */
  reportOnly: boolean
  /** 固定结束月（代理脉冲扩展段到 2016-12） */
  lastMonth?: string
  /** 正常出信号所需的最少可用因子数：实盘段 5，研究用固定因子集 = 因子总数（须全部可用） */
  minNormalN: number
}

export const SEGMENTS: Record<SegmentId, SegmentDef> = {
  ext4: {
    id: 'ext4', label: '四因子扩展段', factors: ['erp', 'bond_yield_10y_trend', 'pmi', 'ppi_yoy'],
    firstDecisionMonth: '2009-06', reportOnly: true, minNormalN: 4,
  },
  main5: {
    id: 'main5', label: '五因子主回测段', factors: ['erp', 'bond_yield_10y_trend', 'pmi', 'ppi_yoy', 'margin_sentiment'],
    firstDecisionMonth: '2016-02', reportOnly: false, minNormalN: 5,
  },
  inc6: {
    id: 'inc6', label: '六因子增量段', factors: ['erp', 'bond_yield_10y_trend', 'pmi', 'ppi_yoy', 'margin_sentiment', 'afre_impulse'],
    firstDecisionMonth: '2019-12', reportOnly: false, minNormalN: 5,
  },
  ext4_proxy: {
    id: 'ext4_proxy', label: '代理脉冲扩展段（只报告）',
    factors: ['erp', 'bond_yield_10y_trend', 'pmi', 'ppi_yoy', 'flow_proxy_impulse'],
    firstDecisionMonth: '2009-06', reportOnly: true, lastMonth: '2016-12', minNormalN: 5,
  },
}

export interface ThresholdParams {
  /** 内边界 ±inner */
  inner: number
  /** 外边界 ±outer */
  outer: number
  /** 滞回宽度（σ 的倍数），两侧含等号 */
  hysteresis: number
}

export interface OverlayParams {
  /** buffer：收盘 < (1−buffer)×MA 触发、≥MA 解除；five_below：连续 N 日收盘 < MA 才触发、≥MA 解除 */
  mode: 'buffer' | 'five_below'
  maWindow: number
  buffer: number
  fiveBelowDays: number
  /** 触发期间仓位乘数 */
  factor: number
  enabled: boolean
}

/** 一次信号/回测的全部参数（进入 params_hash） */
export interface RunParams {
  specVersion: string
  segment: SegmentId
  factorDefs: FactorDef[]
  /** 权重：null = 等权；否则与 factorDefs 对齐、和为 1 */
  weights: number[] | null
  /** 正常出信号所需的最少可用因子数（实盘段 5；研究固定因子集 = 因子总数） */
  minNormalN: number
  thresholds: ThresholdParams
  lookbackDecisions: number
  /** rolling：近 60 个同 n 决策日的 S 中位数与样本标准差，不足查表；table：始终 m=50、s=28.87/√n */
  standardization: 'rolling' | 'table'
  overlay: OverlayParams
  execution: 'close' | 'open'
  costRate: number
  prelistingDivRate: number
  tsCode: string
  /** 回测截止日（YYYYMMDD，运行日的前一个月末）；null 表示用数据的最后一天 */
  endDate: string | null
  /** 决策日从该月最后一交易日开始（缺省取段定义） */
  decisionStartDate: string | null
  /** 决策日到该日为止（缺省取 endDate） */
  decisionEndDate: string | null
}

/** 各段基线参数（§4、§6） */
export function baselineParams(segment: SegmentId): RunParams {
  const seg = SEGMENTS[segment]
  const defs = seg.factors.map((f) => (f === 'flow_proxy_impulse' ? proxyExtensionDef() : { ...FACTOR_DEFS[f] }))
  return {
    specVersion: SPEC_VERSION,
    segment,
    factorDefs: defs,
    weights: null,
    minNormalN: seg.minNormalN,
    thresholds: { inner: 0.5, outer: 1.5, hysteresis: 0.25 },
    lookbackDecisions: 60,
    standardization: 'rolling',
    overlay: { mode: 'buffer', maWindow: 200, buffer: 0.02, fiveBelowDays: 5, factor: 0.8, enabled: true },
    execution: 'close',
    costRate: 0.001,
    prelistingDivRate: 0.02,
    tsCode: '510300.SH',
    endDate: null,
    decisionStartDate: null,
    decisionEndDate: null,
  }
}

/** 规范化 JSON（键按字典序），用于 paramsHash */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null'
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']'
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson((v as Record<string, unknown>)[k])).join(',') + '}'
  }
  return 'null'
}

/** 参数指纹：完整参数规范化 JSON 的 sha256 前 16 位十六进制 */
export function paramsHash(params: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(params)).digest('hex').slice(0, 16)
}

/** 因子定义指纹：factor_value 的 params_hash（公开的单项原值与分位只取决于它） */
export function factorParamsHash(specVersion: string, def: FactorDef): string {
  return paramsHash({ specVersion, def })
}

/** 查表标准差（§4.2）：n=4 → 14.4，n=5 → 12.9，n=6 → 11.8（即 28.87 / √n 取一位小数）；其余 n 用公式 28.87 / √n */
const TABLE_STD: Record<number, number> = { 4: 14.4, 5: 12.9, 6: 11.8 }
export function tableStd(n: number): number {
  return TABLE_STD[n] ?? 28.87 / Math.sqrt(n)
}

/** 档位边界（Z）：[−outer, −inner, +inner, +outer] */
export function gradeBounds(t: ThresholdParams): number[] {
  return [-t.outer, -t.inner, t.inner, t.outer]
}

/** 由 Z 直接定档（无滞回的阈值口径）：边界含左不含右：k5: Z ≥ outer；k4: inner ≤ Z < outer；… */
export function directGrade(z: number, t: ThresholdParams): number {
  if (z >= t.outer) return 5
  if (z >= t.inner) return 4
  if (z >= -t.inner) return 3
  if (z >= -t.outer) return 2
  return 1
}

/**
 * 滞回（§4.4）：以当前档位自己的边界为准，两侧含等号，一次最多跨一档。
 * - 升一档：Z ≥ 上边界 + hysteresis（当前档位 < 5 时；上边界 = bounds[grade-1]）
 * - 降一档：Z ≤ 下边界 − hysteresis（当前档位 > 1 时；下边界 = bounds[grade-2]）
 */
export function applyHysteresis(prevGrade: number, z: number, t: ThresholdParams): number {
  const b = gradeBounds(t)
  const h = t.hysteresis
  if (prevGrade < 5) {
    const upper = b[prevGrade - 1] // grade 1→b[0]=−outer … grade 4→b[3]=+outer
    if (z >= upper + h) return prevGrade + 1
  }
  if (prevGrade > 1) {
    const lower = b[prevGrade - 2] // grade 2→b[0]=−outer … grade 5→b[3]=+outer
    if (z <= lower - h) return prevGrade - 1
  }
  return prevGrade
}

export function gradePosition(grade: number): number {
  return GRADE_POSITIONS[grade - 1]
}
