/** 汇总数据源状态（从 sync_log / source_meta / 派生表读取），供渲染进程占位页展示 */
import type Database from 'better-sqlite3'
import fs from 'fs'
import type { SourceStatus, StatusPayload, SyncLogRow } from '../shared/types'

interface SourceMetaRow {
  source: string
  name_zh: string
  provider: string
  freq: string
  raw_table: string | null
  description: string | null
}

function parseIssues(notes: string | null): string[] {
  if (!notes) return []
  try {
    const obj = JSON.parse(notes) as { issues?: unknown }
    if (Array.isArray(obj.issues)) return obj.issues.map((x) => String(x))
  } catch {
    /* 非 JSON 备注忽略 */
  }
  return []
}

/** 最近一次主同步的备注摘要（message + warnings / issues 前几条；LPR 回退、两融 T−1 等说明在这里） */
function summaryNote(notes: string | null): string | null {
  if (!notes) return null
  try {
    const obj = JSON.parse(notes) as Record<string, unknown>
    const parts: string[] = []
    if (typeof obj.message === 'string' && obj.message.trim()) parts.push(obj.message.trim())
    if (Array.isArray(obj.warnings) && obj.warnings.length) parts.push(obj.warnings.map(String).join('；'))
    if (Array.isArray(obj.issues) && obj.issues.length) parts.push(obj.issues.slice(0, 2).map(String).join('；'))
    if (!parts.length && typeof obj.note === 'string' && obj.note.trim()) parts.push(obj.note.trim())
    return parts.length ? parts.join(' · ') : null
  } catch {
    return null
  }
}

function safeCount(db: Database.Database, sql: string): number {
  try {
    const row = db.prepare(sql).get() as { n?: number } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}

export function buildStatusPayload(
  db: Database.Database,
  dbPath: string,
  opts?: { tokenConfigured?: boolean },
): StatusPayload {
  const meta = db.prepare(`SELECT * FROM source_meta ORDER BY sort_order, source`).all() as SourceMetaRow[]
  const qLatestPrimary = db.prepare(
    `SELECT * FROM sync_log WHERE source = ? AND (api IS NULL OR api NOT LIKE 'validate:%') ORDER BY id DESC LIMIT 1`,
  )
  const qLatestValidation = db.prepare(
    `SELECT * FROM sync_log WHERE source = ? AND api LIKE 'validate:%' ORDER BY id DESC LIMIT 1`,
  )
  const qLastOk = db.prepare(
    `SELECT * FROM sync_log WHERE source = ? AND (api IS NULL OR api NOT LIKE 'validate:%') AND status IN ('ok','warn') ORDER BY id DESC LIMIT 1`,
  )

  const sources: SourceStatus[] = meta.map((m) => {
    const latest = qLatestPrimary.get(m.source) as SyncLogRow | undefined
    const validation = qLatestValidation.get(m.source) as SyncLogRow | undefined
    const lastOk = qLastOk.get(m.source) as SyncLogRow | undefined
    return {
      key: m.source,
      nameZh: m.name_zh,
      provider: m.provider,
      freq: m.freq,
      description: m.description ?? '',
      rawTable: m.raw_table,
      status: latest?.status ?? null,
      lastDate: latest?.last_date ?? null,
      minDate: latest?.min_date ?? null,
      maxDate: latest?.max_date ?? null,
      totalRows: latest?.total_rows ?? null,
      rowCount: latest?.row_count ?? null,
      lastSyncAt: latest?.finished_at ?? latest?.started_at ?? null,
      okAt: lastOk?.finished_at ?? null,
      error: latest?.error ?? null,
      validationStatus: (validation?.status as 'ok' | 'warn' | 'fail' | null | undefined) ?? null,
      validationAt: validation?.finished_at ?? null,
      validationIssues: parseIssues(validation?.notes ?? null),
      note: summaryNote(latest?.notes ?? null),
      api: latest?.api ?? null,
    }
  })

  const recentLogs = db
    .prepare(
      `SELECT * FROM sync_log WHERE api IS NULL OR api NOT LIKE 'validate:%' ORDER BY id DESC LIMIT 30`,
    )
    .all() as SyncLogRow[]

  const lastAny = db.prepare(`SELECT run_id, finished_at, started_at FROM sync_log ORDER BY id DESC LIMIT 1`).get() as
    | { run_id: string; finished_at: string | null; started_at: string }
    | undefined
  const lastPrimary = db
    .prepare(
      `SELECT run_id, finished_at, started_at FROM sync_log WHERE api IS NULL OR api NOT LIKE 'validate:%' ORDER BY id DESC LIMIT 1`,
    )
    .get() as { run_id: string; finished_at: string | null; started_at: string } | undefined

  let dbSizeBytes = 0
  try {
    dbSizeBytes = fs.statSync(dbPath).size
  } catch {
    dbSizeBytes = 0
  }

  const okSources = sources.filter((s) => s.status === 'ok' || s.status === 'warn').length
  const problemSources = sources.filter(
    (s) => s.status === 'failed' || s.status === 'rate_limited' || s.status === 'skipped',
  ).length

  return {
    generatedAt: new Date().toISOString(),
    dbPath,
    dbSizeBytes,
    tokenConfigured:
      opts?.tokenConfigured ?? Boolean(process.env.TUSHARE_TOKEN && process.env.TUSHARE_TOKEN.trim()),
    pythonReady: null,
    sources,
    recentLogs,
    summary: {
      totalSources: sources.length,
      okSources,
      problemSources,
      lastRunId: lastPrimary?.run_id ?? lastAny?.run_id ?? null,
      lastRunAt: lastPrimary?.finished_at ?? lastPrimary?.started_at ?? lastAny?.finished_at ?? lastAny?.started_at ?? null,
      macroIndicators: safeCount(db, `SELECT COUNT(DISTINCT indicator) AS n FROM v_macro_latest`),
      macroRows: safeCount(db, `SELECT COUNT(*) AS n FROM v_macro_latest`),
      factorRows: safeCount(db, `SELECT COUNT(*) AS n FROM factor_wide`),
      limitStatsDays: safeCount(db, `SELECT COUNT(*) AS n FROM limit_stats`),
    },
  }
}
