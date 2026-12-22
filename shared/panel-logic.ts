/**
 * 面板纯逻辑（不依赖 Node / Electron / DOM）：闸门与模式、温度/色带/信号分类、
 * 因子展示格式化、判定摘要、仓位刻度尺几何、理由生成、新鲜度。src 组件与测试共用。
 * 常量（Z 边界 ±0.5/±1.5、滞回 ±0.25σ、五档执行仓位）与 phase2/spec.ts（factor-spec-v1 §4）一致；
 * 这里单独留一份是为了让渲染进程不引入 Node 模块。
 */
import type {
  DirectionLabel,
  FactorSnapshot,
  FactorStatus,
  FreshnessInfo,
  PositionMode,
  ReasonItem,
  SignalKind,
  Tone,
  VerdictCriterion,
} from './panel-types'

/** 档位 → 文案（§4.3，只用于展示） */
export const GRADE_LABELS: Record<number, string> = { 1: '1–2 成', 2: '3–4 成', 3: '5 成', 4: '6–7 成', 5: '8–9 成' }
/** 档位 → 回测执行单点（15% / 35% / 50% / 70% / 90%），对应 1.5 / 3.5 / 5 / 7 / 9 成 */
export const GRADE_POSITIONS: Record<number, number> = { 1: 0.15, 2: 0.35, 3: 0.5, 4: 0.7, 5: 0.9 }
/** Z 边界（§4.3）：−1.5、−0.5、0.5、1.5 */
export const Z_BOUNDS: readonly number[] = [-1.5, -0.5, 0.5, 1.5]
/** 滞回宽度（§4.4）：±0.25σ，两侧含等号 */
export const HYSTERESIS_SIGMA = 0.25

export const FACTOR_STATUS_LABEL: Record<FactorStatus, string> = {
  ok: '正常',
  stale: '过期',
  window_unfull: '窗口未满',
  missing: '缺失',
}

/** 因子展示补充说明（数据局限 / 口径，factor-spec §2 §5） */
export const FACTOR_NOTES: Record<string, string[]> = {
  erp: ['PE 口径：Tushare 自算滚动市盈率，非中证官方。', '历史起点 2006-03-01；窗口 750 个可用观测，按中位秩算分位。'],
  bond_yield_10y_trend: ['有向原值 = −(10Y − 63 个可用观测前)，数值越大表示利率下行越多。', '中债收益率按“不晚于当日的最近一条”取值；窗口 750 个可用观测。'],
  margin_sentiment: ['反向因子：融资余额占全 A 流通市值越高越利空（反向）。', '固定滞后 T−1 使用；只用沪深两市，不含北交所；历史起点 2013-01-04。'],
  pmi: ['制造业 PMI 原值，荣枯线 50。', '月频窗口 36 个月；发布日后第 1 个交易日可用。', '“新订单 − 产成品库存”缺口不进 v1。'],
  ppi_yoy: ['官方 PPI 同比原值。', '月频窗口 36 个月；发布日后第 1 个交易日可用。'],
  afre_impulse: ['口径：2019-11 及以前为央行报告首次发布口径，2019-12 起为现行口径；脉冲两端必须同口径。', '历史起点 2016-12；月频窗口 36 个月。'],
}

/**
 * 六个冻结因子的展示元数据（factor-spec-v1 §2.2 / §5.4，与 phase2/runner.ts 的 FACTOR_META_V1 一致）。
 * 库内 factor_meta 若还是阶段一的占位文案（如“待阶段二实现”“需回测标定”），面板以这份为准。
 */
export const FACTOR_CANONICAL_META: Record<string, { nameZh: string; category: string; direction: string; calcNote: string }> = {
  erp: {
    nameZh: '股债利差 ERP',
    category: '估值/风险溢价',
    direction: '越高越利多',
    calcNote: '100 / pe_ttm − y_10y（单位 %）；factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；PE 口径为 Tushare 自算滚动市盈率，非中证官方',
  },
  afre_impulse: {
    nameZh: '社融脉冲',
    category: '信用',
    direction: '越高越利多',
    calcNote: '存量同比(m) − 存量同比(m−12)（单位百分点，两端同口径）；factor-spec-v1：月频 36 个月中位秩分位；2019-11 及以前为首次发布口径，2019-12 起为现行口径',
  },
  pmi: {
    nameZh: 'PMI',
    category: '增长',
    direction: '越高越利多',
    calcNote: '制造业 PMI 原值；factor-spec-v1：月频 36 个月中位秩分位；发布日后第 1 个交易日可用',
  },
  ppi_yoy: {
    nameZh: 'PPI 同比',
    category: '通胀/盈利周期',
    direction: '越高越利多',
    calcNote: 'PPI 同比（单位 %）；factor-spec-v1：月频 36 个月中位秩分位；发布日后第 1 个交易日可用',
  },
  bond_yield_10y_trend: {
    nameZh: '10Y 国债收益率趋势',
    category: '利率/流动性',
    direction: '下行越利多',
    calcNote: '−(y_10y(t) − y_10y(t−63 个可用观测))（单位百分点）；factor-spec-v1：日频 750 个可用观测中位秩分位',
  },
  margin_sentiment: {
    nameZh: '两融情绪（反向）',
    category: '资金/热度',
    direction: '越高越利空（反向）',
    calcNote: '−(沪深融资余额 / 全 A 流通市值)（单位 %）；固定滞后 T−1；factor-spec-v1：日频 750 个可用观测中位秩分位；仅沪深两市，不含北交所',
  },
}

export const CRITERION_LABELS: Record<string, string> = {
  '1_mdd_lt_B2_and_B1': '最大回撤小于 B2 与 B1',
  '2_calmar_gt_B2': 'Calmar 高于 B2',
  '3_sensitivity_robust': '敏感性稳健',
  '4_leave_one_out_mdd_lt_B2': '逐因子删除后回撤小于 B2',
  '5_out_of_sample': '样本外通过',
  verdict_main_passed: '主回测段总判定',
  increment_keep_afre: '六因子增量配对（保留社融）',
}

/** factor-spec-v2 电池五条判定（§4.4）与跟踪判定 */
export const V2_CRITERION_ORDER: readonly string[] = [
  'v2_1_mdd_lt_B2_and_B1',
  'v2_2_calmar_gt_B2',
  'v2_3_sensitivity_robust',
  'v2_4_bootstrap',
  'v2_5_ticker_switch',
]

export const V2_CRITERION_LABELS: Record<string, string> = {
  v2_1_mdd_lt_B2_and_B1: '主段回撤 < B2 且 < B1',
  v2_2_calmar_gt_B2: '主段 Calmar > B2',
  v2_3_sensitivity_robust: '敏感性稳健（10 项）',
  v2_4_bootstrap: 'bootstrap',
  v2_5_ticker_switch: '换标的复核',
  v2_battery_passed: '电池总判定',
  v2_6_forward_track: '跟踪期通过（24 个月）',
  v2_unlock_advice: '解锁建议形态',
}

export const ADVICE_DISCLAIMER =
  '本建议来自 24 个月纸面跟踪（2027-01 至 2028-12）。月度样本点统计效力弱，通过是必要非充分条件。'
export const RESEARCH_NOTE = '候选「固定五成 + MA200 叠加」不进入宏观综合分路径；综合分永远是研究展示，不映射仓位。'

/** 三态下的参考仓位（成）：advice/baseline 的候选或纯 B2；research 不显示 */
export function v2ReferencePositionCheng(layer: 'candidate' | 'b2_fallback', overlayTriggered: boolean): number {
  if (layer === 'b2_fallback') return 5
  return overlayTriggered ? 4 : 5
}

/** v2 电池判定列表右对齐的紧凑数值摘要（从 backtest_judgement.detail 解析） */
export function v2CriterionBrief(criterion: string, passed: boolean | null, detail: string): string {
  if (passed === null) return '—'
  const d = detail ?? ''
  switch (criterion) {
    case 'v2_1_mdd_lt_B2_and_B1': {
      const m = /候选最大回撤 ([\d.]+%)；B2 ([\d.]+%)；B1 ([\d.]+%)/.exec(d)
      return m ? `${m[1]} < B2 ${m[2]} < B1 ${m[3]}` : passed ? '满足' : '未满足'
    }
    case 'v2_2_calmar_gt_B2': {
      const m = /候选 Calmar (\S+?)；B2 (\S+?)（/.exec(d)
      return m ? `${m[1]} ${passed ? '>' : '≤'} ${m[2]}` : passed ? '满足' : '未满足'
    }
    case 'v2_3_sensitivity_robust': {
      const m = /有 (\d+) 项（最多允许 1 项）/.exec(d)
      return m ? `${m[1]} 项不满足（允许 1 项）` : passed ? '满足' : '未满足'
    }
    case 'v2_4_bootstrap': {
      const a = /年化差（候选−B2）90% CI (\[[^\]]+\])/.exec(d)
      const b = /回撤差（候选−B2）90% CI (\[[^\]]+\])/.exec(d)
      return a && b ? `年化 ${a[1]} · 回撤 ${b[1]}` : passed ? '满足' : '未满足'
    }
    case 'v2_5_ticker_switch': {
      if (passed) return '510050 · 510880 均满足'
      const segs = d.split('；')
      const bad = ['510050.SH', '510880.SH'].filter((t) => {
        const s = segs.find((x) => x.includes(t))
        return s ? s.includes('不满足') : false
      })
      return bad.length ? `${bad.join('、')} 不满足` : '换标的不满足'
    }
    default:
      return passed ? '满足' : '未满足'
  }
}

/** 当前定义：候选是否含叠加（b2_fallback 时为纯 B2） */
export function executableLayerLabel(layer: 'candidate' | 'b2_fallback'): string {
  return layer === 'candidate' ? '候选「固定五成 + MA200 叠加」' : '纯固定五成（B2，叠加已移除）'
}

const FACTOR_NAME_SHORT: Record<string, string> = {
  erp: 'ERP',
  bond_yield_10y_trend: '10Y 趋势',
  margin_sentiment: '两融',
  pmi: 'PMI',
  ppi_yoy: 'PPI',
  afre_impulse: '社融脉冲',
}

/** 闸门：只有最近一次正式回测 verdict_main_passed === true 才是完整模式；其余一律无仓位模式 */
export function resolvePositionMode(verdictPassed: boolean | null | undefined): PositionMode {
  return verdictPassed === true ? 'full' : 'research'
}

/** 综合分温度（按 Z 的分布位置；只是位置描述，不对应仓位） */
export function temperatureOf(z: number | null | undefined): { label: string; tone: Tone } | null {
  if (z === null || z === undefined || !Number.isFinite(z)) return null
  if (z >= 1.5) return { label: '极冷', tone: 'cold' }
  if (z >= 0.5) return { label: '偏冷', tone: 'cold' }
  if (z >= -0.5) return { label: '中性', tone: 'neutral' }
  if (z >= -1.5) return { label: '偏热', tone: 'warm' }
  return { label: '极热', tone: 'warm' }
}

/** 分位五档方向词（D9 / design-spec §2.1）：1 强利空(0–20)、2 利空(20–40)、3 中性(40–60)、4 利多(60–80)、5 强利多(80–100)。
 * 只改显示文案；band 与内部 tone（cold=蓝/利多方向、warm=琥珀/利空方向）不变，冷/热只留给综合分 temperatureOf。 */
export function bandOf(percentile: number | null | undefined): { band: number; tone: Tone; label: DirectionLabel } | null {
  if (percentile === null || percentile === undefined || !Number.isFinite(percentile)) return null
  if (percentile >= 80) return { band: 5, tone: 'cold', label: '强利多' }
  if (percentile >= 60) return { band: 4, tone: 'cold', label: '利多' }
  if (percentile >= 40) return { band: 3, tone: 'neutral', label: '中性' }
  if (percentile >= 20) return { band: 2, tone: 'warm', label: '利空' }
  return { band: 1, tone: 'warm', label: '强利空' }
}

/** 方向归类：≥60 利多，<40 利空，其余中性（与五档色带一致） */
export function signalOf(percentile: number | null | undefined): SignalKind | null {
  if (percentile === null || percentile === undefined || !Number.isFinite(percentile)) return null
  if (percentile >= 60) return 'long'
  if (percentile < 40) return 'short'
  return 'neutral'
}

/** 相对中性 50 分位的偏离（因子贡献） */
export function contributionOf(percentile: number | null | undefined): number | null {
  if (percentile === null || percentile === undefined || !Number.isFinite(percentile)) return null
  return percentile - 50
}

export function signalEffect(signal: SignalKind | null): '利多' | '利空' | '中性' {
  if (signal === 'long') return '利多'
  if (signal === 'short') return '利空'
  return '中性'
}

// ---------------------------------------------------------------------------
// 数值与日期格式（设计规范 §3.3：日期 YYYY-MM-DD；分位取整；百分比 1 位小数；负号用 −）
// ---------------------------------------------------------------------------
export function fmtSigned(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—'
  const s = Math.abs(v).toFixed(digits)
  if (Number(s) === 0) return s
  return (v > 0 ? '+' : '−') + s
}

export function fmtCompactDate(d: string | null | undefined): string {
  if (!d) return '—'
  const s = String(d).trim()
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}`
  if (/^\d{4}-\d{2}$/.test(s)) return s
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  return s
}

export function fmtDateTime(s: string | null | undefined): string {
  if (!s) return '—'
  const t = String(s).replace('T', ' ')
  return t.length >= 16 ? t.slice(0, 16) : t
}

export function fmtPercentile(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '—'
  return `${Math.round(p)}%`
}

export function fmtScore(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return '—'
  return s.toFixed(1)
}

export function fmtPctValue(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${fmtSigned(v, digits)}%`
}

export interface FactorValueView {
  valueText: string
  valueUnit: string
  valueSub: string
}

export function parseDetail(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as unknown
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function numOr(v: unknown, fallback: number | null = null): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 因子当前值的人读格式化（按因子口径；单位与数值分开排） */
export function formatFactorValue(factorName: string, rawValue: number | null, detail: Record<string, unknown> | null): FactorValueView {
  if (rawValue === null || rawValue === undefined || !Number.isFinite(rawValue)) {
    return { valueText: '—', valueUnit: '', valueSub: '' }
  }
  const d = detail ?? {}
  switch (factorName) {
    case 'erp': {
      const pe = numOr(d.pe_ttm)
      const y = numOr(d.y_10y)
      return {
        valueText: rawValue.toFixed(2),
        valueUnit: '%',
        valueSub: pe !== null && y !== null ? `PE ${pe.toFixed(2)} · 10Y ${y.toFixed(3)}%` : '100 / PE − 10Y',
      }
    }
    case 'bond_yield_10y_trend': {
      // 有向原值 = −(y − y63)，显示为 10Y 利率近 3 月变动（bp）：−raw × 100
      const bp = -rawValue * 100
      const y = numOr(d.y_10y)
      const y63 = numOr(d.y_10y_t63)
      return {
        valueText: fmtSigned(bp, 1),
        valueUnit: 'bp',
        valueSub: y !== null && y63 !== null ? `10Y ${y.toFixed(3)}% · 63 日前 ${y63.toFixed(3)}%` : '近 3 月变动',
      }
    }
    case 'margin_sentiment': {
      const ratio = numOr(d.ratio_pct, -rawValue)
      const rzye = numOr(d.rzye_yi)
      const mv = numOr(d.float_mv_yi)
      return {
        valueText: (ratio ?? 0).toFixed(2),
        valueUnit: '%',
        valueSub: rzye !== null && mv !== null ? `融资余额 ${(rzye / 10000).toFixed(2)} 万亿 / 流通市值 ${(mv / 10000).toFixed(1)} 万亿` : '融资余额占流通市值',
      }
    }
    case 'pmi': {
      const period = typeof d.period === 'string' ? d.period : null
      return { valueText: rawValue.toFixed(1), valueUnit: '', valueSub: period ? `${period} 期` : '' }
    }
    case 'ppi_yoy': {
      const period = typeof d.period === 'string' ? d.period : null
      return { valueText: rawValue.toFixed(1), valueUnit: '%', valueSub: period ? `${period} 期` : '' }
    }
    case 'afre_impulse': {
      const period = typeof d.period === 'string' ? d.period : null
      return { valueText: fmtSigned(rawValue, 1), valueUnit: 'pp', valueSub: period ? `${period} 期` : '' }
    }
    default:
      return { valueText: rawValue.toFixed(2), valueUnit: '', valueSub: '' }
  }
}

export function factorWindowLabel(freq: 'D' | 'M', windowN: number): string {
  return freq === 'D' ? `${windowN} 个可用观测` : `${windowN} 个月`
}

/** 判定列表的紧凑数值摘要（从 sync_log/backtest_judgement 的 detail 文本解析） */
export function summarizeCriterion(key: string, detail: string, passed: boolean): string {
  const text = (detail ?? '').trim()
  if (!text) return passed ? '满足' : '未满足'
  const cmp = passed ? '≥' : '<'
  switch (key) {
    case '1_mdd_lt_B2_and_B1': {
      const m = /最大回撤\s*([\d.]+%)；B2\s*([\d.]+%)/.exec(text)
      if (m) return `${m[1]} < ${m[2]}`
      break
    }
    case '2_calmar_gt_B2': {
      const m = /Calmar\s*([\d.-]+)；B2\s*([\d.-]+)/.exec(text)
      if (m) return `${m[1]} ${cmp} ${m[2]}`
      break
    }
    case '3_sensitivity_robust': {
      const parts: string[] = []
      const m = /未同时满足第 1、2 条的有\s*(\d+)\s*项（最多允许\s*(\d+)\s*项）/.exec(text)
      const total = /敏感性\s*(\d+)\s*项中/.exec(text)?.[1]
      if (m) parts.push(`${total ?? ''}${total ? ' ' : ''}项中 ${m[1]} 项未满足（允许 ${m[2]} 项）`.replace(/^ /, ''))
      const w = /权重扰动\s*(\d+)\/(\d+)\s*满足（要求\s*≥\s*(\d+)）/.exec(text)
      if (w) parts.push(`权重扰动 ${w[1]}/${w[2]}（要求 ≥ ${w[3]}）`)
      if (parts.length) return parts.join('；')
      break
    }
    case '4_leave_one_out_mdd_lt_B2': {
      const failed: string[] = []
      const re = /去掉\s+([a-z0-9_]+):\s*MDD\s*[\d.]+%\s*≥\s*B2/g
      let m: RegExpExecArray | null
      while ((m = re.exec(text))) failed.push(FACTOR_NAME_SHORT[m[1]] ?? m[1])
      if (failed.length) return `去掉 ${failed.join('、')}后超限`
      if (/去掉/.test(text)) return '各单因子删除后均低于 B2'
      break
    }
    case '5_out_of_sample': {
      const m = /Calmar\s*([\d.-]+)\s*(?:vs|>|<|≥|≤)\s*B2\s*([\d.-]+)/.exec(text)
      if (m) return `Calmar ${m[1]} ${cmp} ${m[2]}`
      break
    }
    case 'increment_keep_afre':
      if (/保留社融/.test(text)) return '保留社融（六因子）'
      if (/降为展示指标/.test(text)) return '社融降为展示指标'
      break
    default:
      break
  }
  return text.length > 34 ? `${text.slice(0, 34)}…` : text
}

export function buildCriterion(key: string, detail: string, passed: boolean): VerdictCriterion {
  return {
    key,
    label: CRITERION_LABELS[key] ?? key,
    passed,
    detail,
    brief: summarizeCriterion(key, detail, passed),
  }
}

// ---------------------------------------------------------------------------
// 仓位刻度尺（完整模式；factor-spec §4.7 + design-spec §5.1）
// 轴 = 0–10 成线性 0–100%；Z 到刻度位置的分段线性映射：
//   Z=−2.5→5%，−1.5→25%，−0.5→45%，0.5→55%，1.5→75%，2.5→95%；超出 ±2.5 截断
// ---------------------------------------------------------------------------
export function zToRulerPos(z: number): number {
  if (!Number.isFinite(z)) return 0.5
  if (z <= -2.5) return 0.05
  if (z >= 2.5) return 0.95
  if (z < -1.5) return 0.05 + (z + 2.5) * 0.2
  if (z < -0.5) return 0.25 + (z + 1.5) * 0.2
  if (z < 0.5) return 0.45 + (z + 0.5) * 0.1
  if (z < 1.5) return 0.55 + (z - 0.5) * 0.2
  return 0.75 + (z - 1.5) * 0.2
}

export interface RulerTier {
  grade: number
  label: string
  /** 档位带（占整条刻度尺的比例 0..1） */
  from: number
  to: number
  labelPos: number
  /** 回测执行单点位置（1.5/3.5/5/7/9 成）与百分比 */
  execPos: number
  execPct: number
  current: boolean
  /** 悬停说明：档位文案 + 综合分区间 + 回测单点 */
  tooltip: string
}

export interface RulerGeometry {
  tiers: RulerTier[]
  thresholds: Array<{ z: number; score: number; pos: number }>
  hysteresisBands: Array<{ from: number; to: number }>
  currentPos: number
  upgrade: { zLine: number; score: number; diff: number; pos: number; toLabel: string } | null
  downgrade: { zLine: number; score: number; diff: number; pos: number; toLabel: string } | null
  current: { grade: number; label: string; from: number; to: number; execPct: number }
}

export interface RulerInput {
  score: number
  z: number
  m: number
  s: number
  grade: number
}

const TIER_GEOMETRY: Array<{ grade: number; from: number; to: number; labelPos: number; execPos: number; execPct: number }> = [
  { grade: 1, from: 0.05, to: 0.25, labelPos: 0.15, execPos: 0.15, execPct: 15 },
  { grade: 2, from: 0.25, to: 0.45, labelPos: 0.35, execPos: 0.35, execPct: 35 },
  { grade: 3, from: 0.45, to: 0.55, labelPos: 0.5, execPos: 0.5, execPct: 50 },
  { grade: 4, from: 0.55, to: 0.75, labelPos: 0.65, execPos: 0.7, execPct: 70 },
  { grade: 5, from: 0.75, to: 0.95, labelPos: 0.85, execPos: 0.9, execPct: 90 },
]

export function buildRulerGeometry(input: RulerInput): RulerGeometry {
  const { score, z, m, s, grade } = input
  const thresholds = Z_BOUNDS.map((zb) => ({ z: zb, score: Math.round(m + zb * s), pos: zToRulerPos(zb) }))
  const scoreAt = (zb: number): number => m + zb * s
  const labels = thresholds.map((t) => String(t.score))

  const tiers: RulerTier[] = TIER_GEOMETRY.map((g) => {
    const cur = g.grade === grade
    let rangeText: string
    if (g.grade === 1) rangeText = `综合分 < ${labels[0]}`
    else if (g.grade === 5) rangeText = `综合分 ≥ ${labels[3]}`
    else rangeText = `综合分 ${labels[g.grade - 2]}–${labels[g.grade - 1]}`
    return {
      grade: g.grade,
      label: GRADE_LABELS[g.grade],
      from: g.from,
      to: g.to,
      labelPos: g.labelPos,
      execPos: g.execPos,
      execPct: g.execPct,
      current: cur,
      tooltip: `${GRADE_LABELS[g.grade]}${cur ? ' · 当前档位' : ''} · ${rangeText} · 回测单点 ${g.execPct}%`,
    }
  })

  const hysteresisBands = Z_BOUNDS.map((zb) => ({
    from: zToRulerPos(zb - HYSTERESIS_SIGMA),
    to: zToRulerPos(zb + HYSTERESIS_SIGMA),
  }))

  let upgrade: RulerGeometry['upgrade'] = null
  if (grade >= 1 && grade < 5) {
    const upperZ = Z_BOUNDS[grade - 1]
    const zLine = upperZ + HYSTERESIS_SIGMA
    const lineScore = scoreAt(zLine)
    upgrade = {
      zLine,
      score: lineScore,
      diff: lineScore - score,
      pos: zToRulerPos(zLine),
      toLabel: GRADE_LABELS[grade + 1],
    }
  }
  let downgrade: RulerGeometry['downgrade'] = null
  if (grade > 1 && grade <= 5) {
    const lowerZ = Z_BOUNDS[grade - 2]
    const zLine = lowerZ - HYSTERESIS_SIGMA
    const lineScore = scoreAt(zLine)
    downgrade = {
      zLine,
      score: lineScore,
      diff: score - lineScore,
      pos: zToRulerPos(zLine),
      toLabel: GRADE_LABELS[grade - 1],
    }
  }
  const curTier = tiers.find((t) => t.current) ?? tiers[2]
  return {
    tiers,
    thresholds,
    hysteresisBands,
    currentPos: zToRulerPos(z),
    upgrade,
    downgrade,
    current: { grade, label: curTier.label, from: curTier.from, to: curTier.to, execPct: curTier.execPct },
  }
}

/** 两种模式下各区域是否渲染（闸门只由 positionMode 决定；模板里对照它做条件渲染） */
export interface OverviewSections {
  positionHero: boolean
  scoreHero: boolean
  ruler: boolean
  shift: boolean
  verdictPanel: boolean
  positionTrend: boolean
  scoreTrend: boolean
  factors: boolean
  quickTiles: boolean
}

export function overviewSections(mode: PositionMode): OverviewSections {
  const full = mode === 'full'
  return {
    positionHero: full,
    scoreHero: !full,
    ruler: full,
    shift: full,
    verdictPanel: !full,
    positionTrend: full,
    scoreTrend: !full,
    factors: true,
    quickTiles: true,
  }
}

/** 无仓位模式禁用词检查：可见文案（除“不给建议仓位”固定句外）不得含可执行口吻 */
export const RESEARCH_FORBIDDEN_WORDS = ['建议', '仓位', '档位', '成'] as const

export function findExecutableWording(text: string): string[] {
  const hit: string[] = []
  for (const w of RESEARCH_FORBIDDEN_WORDS) if (text.includes(w)) hit.push(w)
  return hit
}

/**
 * 无仓位模式下展示 signal_log.reason 前的去执行化处理：去掉“档位 N：执行 X%”等可执行口吻，
 * 保留综合分、Z、支撑因子与风控叠加状态（历史研究记录，不作执行建议）。
 */
export function sanitizeResearchReason(reason: string): string {
  if (!reason) return ''
  return reason
    .replace(/[；;]?\s*档位\s*\d+\s*：\s*执行\s*\d+%（[^）]*）/g, '')
    .replace(/沿用上一档仓位并封顶 50%/g, '沿用上次正常信号并压至上限')
    .replace(/[，,]\s*仓位\s*×\s*([\d.]+)/g, '（系数 ×$1）')
    .replace(/仓位\s*×\s*/g, '系数 ×')
    .trim()
}

// ---------------------------------------------------------------------------
// “为什么”与理由列表
// ---------------------------------------------------------------------------
const SUPPORT_PHRASE: Record<string, string> = {
  erp: '估值',
  bond_yield_10y_trend: '利率下行',
  ppi_yoy: '盈利周期',
  pmi: '景气',
  afre_impulse: '信用扩张',
  margin_sentiment: '两融降温',
}
const PRESSURE_PHRASE: Record<string, string> = {
  erp: '估值',
  bond_yield_10y_trend: '利率上行',
  ppi_yoy: '盈利走弱',
  pmi: '景气',
  afre_impulse: '信用偏弱',
  margin_sentiment: '两融热度',
}

export function buildReasons(factors: FactorSnapshot[]): { lead: string; items: ReasonItem[] } {
  const usable = factors.filter((f) => f.percentile !== null && Number.isFinite(f.percentile))
  const sorted = usable.slice().sort((a, b) => (b.percentile as number) - (a.percentile as number))
  const supports = sorted.filter((f) => (f.percentile as number) >= 60)
  const pressures = sorted
    .filter((f) => (f.percentile as number) < 40)
    .slice()
    .reverse()
  const supportText = supports.length
    ? supports
        .slice(0, 2)
        .map((f) => SUPPORT_PHRASE[f.factorName] ?? f.nameZh)
        .join('与')
    : ''
  const pressureText = pressures.length
    ? pressures
        .slice(0, 2)
        .map((f) => PRESSURE_PHRASE[f.factorName] ?? f.nameZh)
        .join('与')
    : ''
  let lead: string
  if (supportText && pressureText) lead = `${supportText}支撑，${pressureText}压制。`
  else if (supportText) lead = `${supportText}支撑，暂无利空因子。`
  else if (pressureText) lead = `暂无利多因子，${pressureText}压制。`
  else lead = '各因子分位居中，方向不显著。'

  const picked: FactorSnapshot[] = []
  for (const f of sorted.slice(0, 2)) picked.push(f)
  const bottom = sorted[sorted.length - 1]
  if (bottom && !picked.includes(bottom)) picked.push(bottom)

  const toneOf = (f: FactorSnapshot): Tone => {
    const sig = signalOf(f.percentile)
    return sig === 'long' ? 'cold' : sig === 'short' ? 'warm' : 'neutral'
  }
  const items: ReasonItem[] = picked.map((f) => ({
    factorName: f.factorName,
    nameZh: FACTOR_NAME_SHORT[f.factorName] ?? f.nameZh,
    valueText: `${f.valueText}${f.valueUnit}`,
    percentileText: `分位 ${f.percentileText}`,
    tone: toneOf(f),
    effect: bandOf(f.percentile)?.label ?? signalEffect(signalOf(f.percentile)),
  }))
  return { lead, items }
}

// ---------------------------------------------------------------------------
// 综合分自身分布的近 5 年位置（中位秩百分位 + 中位数）
// ---------------------------------------------------------------------------
export function computeScoreStats(scores: number[], latest: number | null): { percentile: number | null; median: number | null; count: number } {
  const vals = scores.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b)
  const n = vals.length
  if (!n) return { percentile: null, median: null, count: 0 }
  const mid = Math.floor(n / 2)
  const median = n % 2 === 0 ? (vals[mid - 1] + vals[mid]) / 2 : vals[mid]
  if (latest === null || !Number.isFinite(latest)) return { percentile: null, median, count: n }
  let less = 0
  let equal = 0
  for (const v of vals) {
    if (v < latest - 1e-9) less++
    else if (Math.abs(v - latest) <= 1e-9) equal++
  }
  const percentile = ((less + 0.5 * equal) / n) * 100
  return { percentile, median, count: n }
}

// ---------------------------------------------------------------------------
// 数据新鲜度（顶栏 + 总览）
// ---------------------------------------------------------------------------
export function computeFreshness(dataAsOf: string | null, now: Date): FreshnessInfo {
  if (!dataAsOf) return { dataAsOf: null, level: 'error', label: '无数据', ageDays: null }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dataAsOf)
  if (!m) return { dataAsOf, level: 'error', label: '无数据', ageDays: null }
  const dUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const nowUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const ageDays = Math.max(0, Math.round((nowUtc - dUtc) / 86400000))
  if (ageDays <= 4) return { dataAsOf, level: 'fresh', label: '新鲜', ageDays }
  if (ageDays <= 10) return { dataAsOf, level: 'stale', label: '偏旧', ageDays }
  return { dataAsOf, level: 'error', label: '过期', ageDays }
}
