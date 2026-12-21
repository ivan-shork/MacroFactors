/** 共享类型：主进程、预加载、渲染进程与同步脚本共用（不依赖 Node / Electron） */

/** 一次同步的终态 */
export type SyncStatus = 'ok' | 'warn' | 'failed' | 'rate_limited' | 'skipped'

/** sync_log.status 的全部取值：同步终态 + 运行中；校验行为 ok / warn / fail */
export type SyncLogStatus = SyncStatus | 'running' | 'fail'

export interface SyncLogRow {
  id: number
  run_id: string
  source: string
  api: string | null
  started_at: string
  finished_at: string | null
  /** 库内覆盖的最大数据日期（所有源统一取库内覆盖，不取本次抓取） */
  last_date: string | null
  min_date: string | null
  max_date: string | null
  /** 本次抓取到的最大数据日期（没有抓到则为空） */
  fetched_max_date: string | null
  /** incremental | full */
  run_mode: string | null
  /** 本次抓取到的行数 */
  row_count: number | null
  /** 本次新增到 raw 表的行数（append-only，修订值记为 revision+1） */
  inserted: number | null
  /** 该源 raw 表当前有效主键行数（最新 revision） */
  total_rows: number | null
  status: SyncLogStatus
  error: string | null
  notes: string | null
  duration_ms: number | null
}

export interface SourceStatus {
  key: string
  nameZh: string
  provider: string
  freq: string
  description: string
  rawTable: string | null
  /** 最近一次主同步状态（不含校验行） */
  status: SyncLogStatus | null
  lastDate: string | null
  minDate: string | null
  maxDate: string | null
  totalRows: number | null
  rowCount: number | null
  lastSyncAt: string | null
  okAt: string | null
  error: string | null
  /** 最近一次校验结果（status 为 ok/warn/fail） */
  validationStatus: 'ok' | 'warn' | 'fail' | null
  validationAt: string | null
  validationIssues: string[]
  /** 最近一次主同步的备注摘要（如 LPR 回退源说明）；无备注为 null */
  note?: string | null
  /** 最近一次主同步调用的接口名 */
  api?: string | null
}

export interface StatusPayload {
  generatedAt: string
  dbPath: string
  dbSizeBytes: number
  tokenConfigured: boolean
  pythonReady: boolean | null
  sources: SourceStatus[]
  recentLogs: SyncLogRow[]
  summary: {
    totalSources: number
    okSources: number
    problemSources: number
    lastRunId: string | null
    lastRunAt: string | null
    macroIndicators: number
    macroRows: number
    factorRows: number
    limitStatsDays: number
  }
}

/** 数据源注册信息（用于 UI 占位页与校验、说明） */
export interface SourceMeta {
  key: string
  nameZh: string
  provider: string
  freq: string
  rawTable: string | null
  description: string
  sortOrder: number
}

/** 月频/季频/日频指标元数据 */
export interface IndicatorMeta {
  indicator: string
  nameZh: string
  unit: string
  freq: 'M' | 'Q' | 'D'
  source: string
  category: string
  directionHint: string
  publishRule: string
  notes: string
  sortOrder: number
  /** 发布日程序列：决定发布日规则与 release_calendar 的键 */
  releaseSeries: string
  /** 口径断点（JSON 数组字符串），如 M1 2024-12 换口径 */
  caliberBreaks?: string
}

export interface FactorMeta {
  factorName: string
  nameZh: string
  category: string
  sourceIndicators: string
  direction: string
  status: string
  calcNote: string
  sortOrder: number
}

/** 列级单位元数据 */
export interface ColumnMetaRow {
  tableName: string
  columnName: string
  /** 源单位 */
  unit: string | null
  /** 统一口径单位；为空表示不换算 */
  canonicalUnit: string | null
  /** 统一口径值 = 源值 × multiplier */
  multiplier: number | null
  note: string | null
}

/** 序列元数据（如 daily_info 的板块代码、两融的交易所） */
export interface SeriesMetaRow {
  dataset: string
  seriesKey: string
  role: string | null
  validFrom: string | null
  validTo: string | null
  /** 1 = 口径连续稳定，因子计算可用 */
  isStable: boolean
  note: string | null
}
