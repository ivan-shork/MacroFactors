/**
 * 阶段三「面板 MVP」的数据契约：主进程 IPC 只读查询返回给渲染进程的结构。
 * 纯类型，不依赖 Node / Electron / DOM，可被 electron、src、tests 共用。
 */
import type { SyncLogRow } from './types'

export type PositionMode = 'research' | 'full'
export type FactorStatus = 'ok' | 'stale' | 'window_unfull' | 'missing'
export type SignalKind = 'long' | 'short' | 'neutral'
export type Tone = 'cold' | 'warm' | 'neutral' | 'muted' | 'error'
export type RangeYears = 3 | 5 | 10

export const RANGE_YEARS: readonly RangeYears[] = [3, 5, 10]

export interface VerdictCriterion {
  key: string
  label: string
  passed: boolean
  detail: string
  /** 列表右对齐的紧凑数值摘要（从 detail 解析；解析不到时退回 detail 截断） */
  brief: string
}

export interface VerdictInfo {
  groupId: string | null
  createdAt: string | null
  specVersion: string | null
  found: boolean
  passed: boolean | null
  passedCount: number
  total: number
  criteria: VerdictCriterion[]
  note: string | null
  positionMode: PositionMode
  modeReason: string
}

export interface FactorHistoryPoint {
  /** 评估交易日 YYYY-MM-DD */
  date: string
  raw: number | null
  percentile: number | null
  status: FactorStatus
  /** 底层数据日 YYYY-MM-DD */
  dataDate: string | null
}

export interface FactorSnapshot {
  factorName: string
  nameZh: string
  category: string
  direction: string
  directionHint: string
  freq: 'D' | 'M'
  windowN: number
  /** 窗口展示文案：日频 750 个可用观测 / 月频 36 个月 */
  windowLabel: string
  historyStart: string | null
  sourceRef: string
  calcNote: string
  rawValue: number | null
  percentile: number | null
  status: FactorStatus
  /** 底层数据日 YYYY-MM-DD */
  dataDate: string | null
  /** 评估交易日 YYYY-MM-DD */
  tradeDate: string | null
  detail: Record<string, unknown> | null
  valueText: string
  valueUnit: string
  valueSub: string
  percentileText: string
  /** 五档色带：1 极热(0–20) … 3 中性(40–60) … 5 极冷(80–100) */
  percentileBand: number | null
  percentileTone: Tone
  bandLabel: string | null
  signal: SignalKind | null
  /** 相对中性 50 分位的偏离（分位 − 50） */
  contribution: number | null
  weight: number
  notes: string[]
  history?: FactorHistoryPoint[]
}

export interface FactorsPayload {
  years: RangeYears
  latestTradeDate: string | null
  rangeStart: string | null
  strategy: string
  factors: FactorSnapshot[]
}

export interface SignalSummary {
  strategy: string
  strategyLabel: string
  asofDate: string | null
  nAvailable: number
  nTotal: number
  score: number | null
  m: number | null
  s: number | null
  z: number | null
  grade: number | null
  gradeLabel: string | null
  gradePosition: number | null
  overlayState: boolean
  overlayFactor: number
  carryUsed: boolean
  finalPosition: number | null
  finalPositionCheng: number | null
  dataCutoff: string | null
  reason: string
  temperature: string | null
  temperatureTone: Tone
  scorePercentile5y: number | null
  scoreMedian5y: number | null
  scoreHistoryCount5y: number
  nextDecisionDate: string | null
}

export interface ReasonItem {
  factorName: string
  nameZh: string
  valueText: string
  percentileText: string
  tone: Tone
  effect: '利多' | '利空' | '中性'
}

export interface TrendPoint {
  asofDate: string
  score: number | null
  z: number | null
  grade: number | null
  gradeLabel: string | null
  finalPosition: number | null
  finalPositionCheng: number | null
  overlayState: boolean
  overlayFactor: number
  carryUsed: boolean
}

export interface QuickTile {
  key: string
  label: string
  value: string
  unit: string
  sub: string
  tone: Tone
}

export interface FreshnessInfo {
  dataAsOf: string | null
  level: 'fresh' | 'stale' | 'error'
  label: string
  ageDays: number | null
}

export interface FreshnessDetail {
  available: number
  total: number
  note: string | null
}

export interface OverviewPayload {
  generatedAt: string
  positionMode: PositionMode
  specVersion: string
  activeStrategy: string
  strategyLabel: string
  verdict: VerdictInfo
  signal: SignalSummary
  factors: FactorSnapshot[]
  contributions: FactorSnapshot[]
  consistency: { long: number; short: number; neutral: number }
  freshnessDetail: FreshnessDetail
  freshness: FreshnessInfo
  reasons: { lead: string; items: ReasonItem[] }
  trend: TrendPoint[]
  quickTiles: QuickTile[]
  meta: { windowSummary: string; evaluationRule: string }
}

export interface MacroSeriesPoint {
  date: string
  value: number | null
}

export interface MacroChartSeries {
  key: string
  label: string
  unit: string
  hint: string
  /** 参考线（如 PMI 50 荣枯线、CPI 0 轴） */
  threshold: number | null
  thresholdLabel: string | null
  points: MacroSeriesPoint[]
  latest: { date: string; value: number } | null
}

export interface MacroPayload {
  years: RangeYears
  rangeStart: string | null
  quickTiles: QuickTile[]
  charts: MacroChartSeries[]
}

export interface DecisionFactor {
  factorName: string
  nameZh: string
  percentile: number | null
  status: string
}

export interface DecisionSnapshot {
  asofDate: string
  strategy: string
  nAvailable: number
  score: number | null
  m: number | null
  s: number | null
  z: number | null
  grade: number | null
  gradeLabel: string | null
  gradePosition: number | null
  finalPosition: number | null
  overlayState: boolean
  overlayFactor: number
  carryUsed: boolean
  dataCutoff: string | null
  reason: string
  factors: DecisionFactor[]
  /** 自决策日收盘至最新收盘的沪深300涨跌幅 %（研究参考） */
  postReturnPct: number | null
}

export interface SourceStatusView {
  key: string
  nameZh: string
  provider: string
  freq: string
  description: string
  rawTable: string | null
  status: string | null
  lastDate: string | null
  minDate: string | null
  maxDate: string | null
  totalRows: number | null
  rowCount: number | null
  lastSyncAt: string | null
  okAt: string | null
  error: string | null
  validationStatus: 'ok' | 'warn' | 'fail' | null
  validationAt: string | null
  validationIssues: string[]
  /** 最近一次主同步的备注摘要（如 LPR 回退源说明） */
  note: string | null
  api: string | null
}

export interface DataStatusPayload {
  generatedAt: string
  dbPath: string
  dbSizeBytes: number
  tokenConfigured: boolean
  summary: {
    totalSources: number
    okSources: number
    warnSources: number
    failedSources: number
    otherSources: number
    lastRunAt: string | null
    lastRunId: string | null
    running: boolean
  }
  sources: SourceStatusView[]
  recentLogs: SyncLogRow[]
  strategy: string
  strategyLabel: string
  positionMode: PositionMode
  decisionLog: DecisionSnapshot[]
}

export interface StartSyncResult {
  started: boolean
  rejected?: boolean
  message: string
  runId?: string | null
}

/** factor-spec-v2 §7：panel_state 单行派生缓存（三态） */
export type PanelPositionModeV2 = 'research' | 'baseline_reference' | 'advice'
export type ExecutableLayerV2 = 'candidate' | 'b2_fallback'
export type BatteryStatusV2 = 'not_run' | 'passed' | 'failed'
export type ForwardStatusV2 = 'not_started' | 'running' | 'passed' | 'failed' | 'invalid'

export interface PanelStatePayload {
  position_mode: PanelPositionModeV2
  executable_layer: ExecutableLayerV2
  battery_status: BatteryStatusV2
  forward_status: ForwardStatusV2
  forward_months_done: number
  source_group_id: string | null
  source_campaign_id: string | null
  updated_at: string
}

/** factor-spec-v2 §7/§8：面板三态所需的电池、跟踪与静态参考数据 */
export interface V2CriterionView {
  criterion: string
  label: string
  /** null = 电池尚未运行 */
  passed: boolean | null
  detail: string
}

export interface V2BatteryView {
  groupId: string | null
  createdAt: string | null
  found: boolean
  status: 'not_run' | 'passed' | 'failed'
  passedCount: number
  total: number
  criteria: V2CriterionView[]
  note: string | null
}

export interface V2CurvePoint {
  date: string
  candidate: number | null
  b2: number | null
}

export interface V2ReferencePoint {
  month: string
  b2: number | null
  candidate: number | null
}

export interface V2DecisionRecord {
  asofDate: string
  sleeveBefore: number | null
  sleeveAfter: number | null
  overlayState: boolean
  overlayFactor: number | null
  heldPosition: number | null
  resetCost: number | null
  note: string | null
}

export interface V2ForwardView {
  campaign: {
    campaignId: string
    status: string
    startMonth: string | null
    endMonth: string | null
    signoffAt: string | null
    monthsDone: number
  } | null
  monthsDone: number
  curve: V2CurvePoint[]
  decisions: V2DecisionRecord[]
  trackingJudgements: Array<{ criterion: string; passed: boolean; detail: string }>
}

export interface V2StatusPayload {
  generatedAt: string
  panelState: PanelStatePayload
  battery: V2BatteryView
  reference: { monthly: V2ReferencePoint[]; windowStart: string | null; windowEnd: string | null }
  forward: V2ForwardView
  /** advice 态永久免责声明（§5.4）；非 advice 态为空串 */
  adviceDisclaimer: string
  /** research / baseline_reference 下的统一说明 */
  researchNote: string
}
