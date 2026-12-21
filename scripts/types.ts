import type Database from 'better-sqlite3'
import type { TushareClient } from './tushare'
import type { ReleaseResolver } from './release'

export interface SyncOptions {
  full: boolean
  only: string[] | null
  skip: string[]
  limitDays: number
  minIntervalMs: number
  dbPath: string
}

export interface RawTableRef {
  table: string
  keyCols: string[]
  dateCol: string
}

export interface Coverage {
  minDate: string | null
  maxDate: string | null
  totalRows: number | null
  lastDate: string | null
}

export interface SourceContext {
  db: Database.Database
  runId: string
  now: Date
  /** 本数据源开始时间（本地 'YYYY-MM-DD HH:mm:ss'） */
  startedAt: string
  /** 本次运行统一的 macro_raw vintage（本地 ISO 'YYYY-MM-DDTHH:mm:ss'） */
  vintage: string
  token: string | null
  client: TushareClient | null
  opts: SyncOptions
  /** 发布日解析器（估算只升不降、实际优先） */
  release: ReleaseResolver
  log: (msg: string) => void
}

export type RunStatus = 'ok' | 'warn' | 'skipped' | 'rate_limited' | 'failed'

export interface SourceRunResult {
  status: RunStatus
  /** 本次抓取到的行数（raw 或 计算出的记录数） */
  rowCount?: number
  /** 本次写入 raw 表的新增行数（含 revised 追加行） */
  inserted?: number
  /** 本次抓取到的最大数据日期（YYYYMMDD）；没有抓到则为空。库内覆盖日期由同步入口统一计算 */
  fetchedMaxDate?: string | null
  error?: string | null
  notes?: Record<string, unknown> | null
}

export interface ColumnRule {
  col: string
  min?: number
  max?: number
  /** 允许的空值率（0~1），超过则告警 */
  maxNullRate?: number
  label?: string
}

/** 按组（交易所 / 板块）逐日完整性：每个交易日应有的组键必须齐全 */
export interface GroupCompleteness {
  /** 分组列，如 exchange_id、ts_code */
  col: string
  /** 分段定义的应有组键；某日期落在 from <= 日期 的最后一段 */
  expected: Array<{ from: string; keys: string[] }>
  /** 允许最新 N 个交易日不完整（交易所披露不同步是常态），超过才告警 */
  toleranceTradingDays: number
  /** 从哪个日期（YYYYMMDD）开始检查；默认取表内最早日期 */
  startFrom?: string
  label?: string
}

export interface RawCheck {
  table: string
  dateCol: string
  keyCols: string[]
  continuity: 'daily' | 'monthly' | 'quarterly' | 'none'
  /** 日频：按第一主键分组检查（如每只指数/代码各自的交易日连续性） */
  perKey?: boolean
  /** 日频：是否对照 raw_trade_cal（SSE 开市日）检查 */
  calendar?: boolean
  /** 允许尾部落后最近交易日的天数（默认 0） */
  tailTolerance?: number
  /** 允许缺失的交易日数量上限（超过才告警，默认 0） */
  maxMissingTradingDays?: number
  /** 连续性检查起点（YYYY-MM 或 YYYYMMDD），忽略更早的历史缺口 */
  continuityStart?: string
  /** 月频：通常不发布的月份（如 1 月），不计为缺失 */
  ignoreMonths?: number[]
  rules?: ColumnRule[]
  /** 值域/空值规则只统计该日期（含）之后的行（忽略早期历史口径/量纲差异） */
  rulesFrom?: string
  /** 按组逐日完整性 */
  groupCompleteness?: GroupCompleteness
}

export interface MacroCheck {
  indicators: string[]
  continuity: 'M' | 'Q' | 'D'
  continuityStart?: string
  ignoreMonths?: number[]
  /** 合理值域（超过告警） */
  ranges?: Record<string, { min?: number; max?: number }>
  /** 是否检查 publish_date 不早于数据期结束（默认 true） */
  publishCheck?: boolean
  /** 发布滞后（发布日 − 数据期结束日）允许上限（天），超过告警 */
  maxPublishLagDays?: number
}

export interface ValidationConfig {
  raw?: RawCheck[]
  macro?: MacroCheck
  /** 是否检查"本次抓取行数较上次骤降"（全量型数据源默认开启；增量窗口型数据源应设为 false） */
  rowDropCheck?: boolean
}

export interface SourceDef {
  key: string
  /** 写入 sync_log.api 的接口/来源标识 */
  apiName: string
  /** 参与覆盖度统计的 raw 表（第一个为主表）与校验配置 */
  rawTables: RawTableRef[]
  validation?: ValidationConfig
  /** 需要 Tushare Token；没配 Token 时直接记 skipped 并给出一次清晰提示，不再逐源报 failed */
  requiresToken?: boolean
  /** 增量模式下，距上次成功全量超过 N 天就自动改跑全量（用于回补增量窗口之外的缺行） */
  fullRefreshDays?: number
  run: (ctx: SourceContext) => Promise<SourceRunResult>
}
