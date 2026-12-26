/**
 * 阶段三「面板 MVP」的数据契约：主进程 IPC 只读查询返回给渲染进程的结构。
 * 纯类型，不依赖 Node / Electron / DOM，可被 electron、src、tests 共用。
 */
import type { SyncLogRow } from './types'

export type PositionMode = 'research' | 'full'
export type FactorStatus = 'ok' | 'stale' | 'window_unfull' | 'missing'
export type SignalKind = 'long' | 'short' | 'neutral'
/** 因子分位五档方向词（design-spec D9 / §2.1；冷/热只留给综合分温度标签） */
export type DirectionLabel = '强利空' | '利空' | '中性' | '利多' | '强利多'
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
  /** 五档方向色带：1 强利空(0–20) … 3 中性(40–60) … 5 强利多(80–100) */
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
  effect: DirectionLabel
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

// ---------------------------------------------------------------------------
// 阶段四：回测结果页（§5.5）与景气时钟（§5.6）只读 IPC 数据契约
// ---------------------------------------------------------------------------
export interface MetricSet {
  annReturn: number | null
  mdd: number | null
  calmar: number | null
  sharpe: number | null
  monthlyWinRate: number | null
  avgPosition: number | null
  annualTurnover: number | null
  costDrag: number | null
}

export interface CurveSeriesView {
  label: string
  /** 图例角色：candidate / B2 / B1 / B3 / main */
  role: string
  nav: Array<number | null>
  /** 月末回撤（0 或负的小数） */
  dd: Array<number | null>
}

export interface CurveView {
  months: string[]
  series: CurveSeriesView[]
}

export interface V2SensitivityView {
  id: string
  label: string
  rank: number
  candidateMdd: number | null
  candidateCalmar: number | null
  b2Mdd: number | null
  b2Calmar: number | null
  passed: boolean
}

export interface V2TickerSwitchView {
  tsCode: string
  label: string
  candidateMdd: number | null
  candidateCalmar: number | null
  b2Mdd: number | null
  b2Calmar: number | null
  b1Mdd: number | null
  passed: boolean
}

export interface V1SensitivityView {
  id: string
  label: string
  mainMdd: number | null
  mainCalmar: number | null
  b2Mdd: number | null
  b2Calmar: number | null
  passed: boolean
}

export interface V1LooView {
  removed: string
  removedNameZh: string
  mdd: number | null
  calmar: number | null
  annReturn: number | null
  passed: boolean
}

export interface BacktestCriterionView {
  criterion: string
  label: string
  passed: boolean | null
  detail: string
}

export interface V2BacktestView {
  found: boolean
  groupId: string | null
  createdAt: string | null
  windowStart: string | null
  windowEnd: string | null
  tsCode: string | null
  passed: boolean
  passedCount: number
  total: number
  verdictNote: string | null
  criteria: BacktestCriterionView[]
  metrics: { candidate: MetricSet; B1: MetricSet; B2: MetricSet; B3: MetricSet } | null
  curve: CurveView | null
  sensitivity: V2SensitivityView[]
  bootstrap: {
    annLow: number | null
    annHigh: number | null
    mddLow: number | null
    mddHigh: number | null
    pointAnnDiff: number | null
    pointMddDiff: number | null
    annThreshold: number
    mddThreshold: number
    annMargin: number | null
  } | null
  tickerSwitch: V2TickerSwitchView[]
  extended: { candidate: MetricSet; B1: MetricSet; B2: MetricSet } | null
  /** 扩展段窗口（只报告，不进判定），如 2009-07 ~ 2023-12 */
  extendedWindow: string | null
}

export interface V1BacktestView {
  found: boolean
  groupId: string | null
  createdAt: string | null
  windowStart: string | null
  windowEnd: string | null
  oosStart: string | null
  oosEnd: string | null
  verdictPassed: boolean | null
  passedCount: number
  total: number
  verdictNote: string | null
  criteria: BacktestCriterionView[]
  metrics: { main: MetricSet; B1: MetricSet; B2: MetricSet; B3: MetricSet } | null
  /** 样本内 + 样本外连续月末净值/回撤（样本外区间以 oosStartMonth 标出） */
  curve: CurveView | null
  oosStartMonth: string | null
  oosMetrics: { main: MetricSet; B2: MetricSet } | null
  sensitivity: V1SensitivityView[]
  leaveOneOut: V1LooView[]
  weightPerturb: { passed: number; runs: number; required: number } | null
}

export interface BacktestViewPayload {
  generatedAt: string
  v2: V2BacktestView
  v1: V1BacktestView
}

export interface ClockPoint {
  /** 月份 YYYYMM */
  m: string
  /** 估值日 YYYYMMDD（该月最后一个有行情的交易日；当月为最新数据日） */
  date: string
  pmiPeriod: string
  pmi: number
  ppiPeriod: string
  ppi: number
  cpiPeriod: string
  cpi: number
  /** 后 3 / 6 个月沪深300价格指数收益（月末收盘，不含股息；无数据为 null） */
  r3: number | null
  r6: number | null
}

export interface ClockPayload {
  generatedAt: string
  points: ClockPoint[]
  /** 当前点日期 / 口径 */
  asOf: string | null
  sourceNote: string
  limitations: string
}

// ---------------------------------------------------------------------------
// 市场温度辅助层（item 26 / design-spec §5.8）：独立第 8 个 tab + 总览摘要条
// 9 项分三组，只读描述状态/区域；不产仓位、不进综合分、不碰 v2 冻结/跟踪
// ---------------------------------------------------------------------------
export type MarketTempTone = 'cold' | 'warm' | 'neutral' | 'pending'

export interface MarketTempPoint {
  /** YYYYMMDD（日频）或 YYYY-MM（月频） */
  date: string
  value: number | null
  /** 滚动 5 年中位秩分位（0–100）；窗口不足为 null */
  pct: number | null
}

export interface MarketTempSeries {
  key: string
  label: string
  points: MarketTempPoint[]
}

export interface MarketTempBand {
  from: number
  to: number
  tone: 'cold' | 'warm'
}

export interface MarketTempEpisode {
  /** YYYY-MM（用于在月度/日度序列中对齐） */
  date: string
  value: number | null
  label: string | null
}

export interface MarketTempComponent {
  key: string
  label: string
  value: number | null
  pct: number | null
}

export interface MarketTempCard {
  key: string
  name: string
  groupKey: 'emotion' | 'valuation' | 'position'
  region: string
  regionTone: MarketTempTone
  value: number | null
  unit: string
  pct: number | null
  /** 期限/信用利差卡的第二个数值（期限利差） */
  term: number | null
  termLabel: string | null
  period: string | null
  sem: string
  caveat: string
  episodes: MarketTempEpisode[]
  eventNote: string | null
  /** 披露性注记（仅回购预案潮卡：净增持披露，不作信号）；位于 caveat 之后 */
  disclosure: string | null
  /** 展开图模式：pct=画滚动 5 年分位（0–100）；raw=画原始走势 + 区域阈值色带 */
  mode: 'pct' | 'raw'
  daily: boolean
  bands: MarketTempBand[]
  thresholds: number[]
  series: MarketTempSeries[]
  components: MarketTempComponent[]
  sourceNote: string
  /** 该卡是否属于总览摘要条的 6 个状态点（换手/破净/PB/利差/基金/乖离） */
  summaryLabel: string | null
}

export interface MarketTempGroup {
  key: 'emotion' | 'valuation' | 'position'
  name: string
  items: string[]
}

export interface MarketTempSummaryItem {
  key: string
  label: string
  region: string
  tone: MarketTempTone
}

export type MarketTempCompositeGate = 'on' | 'OFF' | '饱和' | '降权' | '0权'

export interface MarketTempCompositeItem {
  /** 与卡片的 key 对应（break/bias/turnover/pb/sentinel/diverp/spread/newfund/buyback） */
  key: string
  /** 研究口径项 id（T1_turn … T9_buyback） */
  itemKey: string
  name: string
  weight: number
  /** 0–100 冷=高分（当前读数；0 权项为 null） */
  score: number | null
  gate: MarketTempCompositeGate
  /** 是否计入加权分母（门控 OFF / 0权 = false；饱和/降权仍计入） */
  gateOn: boolean
  /** 权重 × 分（计入项）；未计入/无分为 null */
  weighted: number | null
  /** 对综合分的贡献点数 = weighted / totalWeight（计入项之和 = 综合分） */
  share: number | null
  /** 门控/饱和/降权/0权说明（on 时为 null） */
  cond: string | null
  saturated: boolean
  /** 当前读数所属月末（YYYY-MM-DD；T8 滞后为最新完整月） */
  asOf: string | null
}

export interface MarketTempOddsRow {
  horizon: '6m' | '12m'
  label: '6m' | '12m'
  n: number
  p: number | null
  pCi: [number, number] | null
  odds: number | null
  oddsCi: [number, number] | null
  sampleLevel: 'ok' | 'few' | 'event'
  sampleNote: string
}

export interface MarketTempValueBet {
  band: [number, number]
  bandLabel: string
  rows: MarketTempOddsRow[]
  disclaimer: string
  cutoff: string
  sampleN: string
}

export interface MarketTempCompositeEpisode {
  date: string
  monthEnd: string | null
  score: number | null
  tag: string
  good: boolean
  note: string
}

export interface MarketTempSeparation {
  value: number | null
  bottomMean: number | null
  topMean: number | null
  nBottom: number
  nTop: number
  note: string
}

export interface MarketTempComposite {
  method: 'W_salience'
  score: number
  scoreEqual: number
  label: string
  labelTone: 'cold' | 'warm' | 'neutral'
  /** 最新完整月末（YYYY-MM-DD）；当前读数基准 */
  asOf: string
  band: [number, number]
  totalWeight: number
  activeItems: number
  items: MarketTempCompositeItem[]
  sem: string
  indep: string
  caveat: string
  weightNote: string
  /** 口径注记（月末决策日 · 60个月末分位 · 按月跳档） */
  methodNote: string
  valueBet: MarketTempValueBet
  episodes: MarketTempCompositeEpisode[]
  separation: MarketTempSeparation
}

export interface MarketTempPayload {
  generatedAt: string
  /** 数据最新日期（日频为主；YYYY-MM-DD 或 YYYY-MM） */
  asOf: string | null
  groups: MarketTempGroup[]
  cards: MarketTempCard[]
  summary: MarketTempSummaryItem[]
  /** 市场综合评分 + 值博率（W_salience；只读派生，不产仓位） */
  composite: MarketTempComposite | null
  relationNote: string
  footerNote: string
}
