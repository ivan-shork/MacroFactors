/**
 * raw 原始数据保留策略（阶段四，可选清理命令；不默认删数据）：
 *
 * 保守原则：因子/研究层/回测/跟踪账本所需历史一律保留（受保护表清单见 PROTECTED_TABLES）。
 * 仅对「只服务于涨跌停家数重算、且派生结果已落在 limit_stats」的大表做按交易日窗口裁剪：
 * - raw_daily（个股日线）、raw_stk_limit（涨跌停价）：默认保留最近 250 个交易日（约 1 年；下限 120 日，
 *   覆盖默认 --limit-days=60 与常见手工重算窗口），更早的原始行可删；limit_stats 历史不受影响。
 * - raw_daily_basic（个股每日指标快照，源本身只落最新快照）：默认保留最近 5 个交易日快照。
 * 纪律：
 * - 默认只打印预演计划（dry-run）；必须显式 `--confirm` 才真正删除；
 * - 删除前必须先用 VACUUM INTO 备份到 <数据目录>/backup/macro.db.bak-<时间>-before-prune-raw；
 * - 整个清理在同步锁内事务执行，并把审计行写入 sync_log（source='_ops', api='prune:raw'）；
 * - 不执行 VACUUM（可选另行维护），不触碰受保护表。
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'
import { SyncLock } from '../scripts/lock'

export const DEFAULT_KEEP_DAYS = 250
export const MIN_KEEP_DAYS = 120
export const DEFAULT_DAILY_BASIC_KEEP_DAYS = 5

/** 受保护表（只作说明/守卫断言，清理命令不会对它们执行 DELETE） */
export const PROTECTED_TABLES: readonly string[] = [
  'raw_index_daily',
  'raw_index_dailybasic',
  'raw_bond_china_yield',
  'raw_margin',
  'raw_daily_info',
  'raw_pbc_afre_stock',
  'raw_pbc_afre_flow',
  'raw_pbc_afre_report',
  'afre_history_monthly',
  'afre_caliber_diff',
  'raw_tushare_sf_month',
  'raw_ak_gyzjz',
  'raw_nbs_industrial_profit',
  'raw_cn_m',
  'raw_cn_cpi',
  'raw_cn_ppi',
  'raw_cn_pmi',
  'raw_cn_gdp',
  'raw_cn_schedule',
  'raw_shibor_lpr',
  'raw_fund_basic',
  'raw_fund_daily',
  'raw_fund_adj',
  'raw_trade_cal',
  'release_calendar',
  'macro_raw',
  'macro_daily_latest',
  'factor_spec',
  'factor_meta',
  'factor_value',
  'signal_log',
  'backtest_run',
  'backtest_result',
  'backtest_judgement',
  'forward_track_meta',
  'forward_track_daily',
  'forward_track_decision',
  'panel_state',
  'limit_stats',
  'sync_log',
  'sync_gap',
  'source_meta',
  'indicator_meta',
  'column_meta',
  'series_meta',
  'schema_meta',
  'app_settings',
  'raw_archive',
]

export interface RetentionTablePlan {
  table: string
  policy: string
  totalRows: number
  deleteRows: number
  keepRows: number
  minDate: string | null
  maxDate: string | null
  cutoffDate: string | null
}

export interface RetentionPlan {
  keepTradingDays: number
  dailyBasicKeepDays: number
  tables: RetentionTablePlan[]
  protectedTables: string[]
  note: string
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name))
}

function planRollingTable(db: Database.Database, table: string, keepDays: number, policy: string): RetentionTablePlan {
  if (!tableExists(db, table)) {
    return { table, policy, totalRows: 0, deleteRows: 0, keepRows: 0, minDate: null, maxDate: null, cutoffDate: null }
  }
  const dates = (db.prepare(`SELECT DISTINCT trade_date FROM ${table} ORDER BY trade_date`).all() as Array<{ trade_date: string }>).map(
    (r) => String(r.trade_date),
  )
  const totalRows = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  if (dates.length === 0) {
    return { table, policy, totalRows: 0, deleteRows: 0, keepRows: 0, minDate: null, maxDate: null, cutoffDate: null }
  }
  if (dates.length <= keepDays) {
    return {
      table, policy, totalRows, deleteRows: 0, keepRows: totalRows,
      minDate: dates[0], maxDate: dates[dates.length - 1], cutoffDate: dates[0],
    }
  }
  const cutoffDate = dates[dates.length - keepDays]
  const deleteRows = (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE trade_date < ?`).get(cutoffDate) as { n: number }).n
  return {
    table, policy, totalRows, deleteRows, keepRows: totalRows - deleteRows,
    minDate: dates[0], maxDate: dates[dates.length - 1], cutoffDate,
  }
}

export function defaultPlanOptions(): { keepDays: number; dailyBasicKeepDays: number } {
  return { keepDays: DEFAULT_KEEP_DAYS, dailyBasicKeepDays: DEFAULT_DAILY_BASIC_KEEP_DAYS }
}

export function planRawRetention(
  db: Database.Database,
  opts: { keepDays?: number; dailyBasicKeepDays?: number } = {},
): RetentionPlan {
  const keepTradingDays = Math.floor(opts.keepDays ?? DEFAULT_KEEP_DAYS)
  const dailyBasicKeepDays = Math.floor(opts.dailyBasicKeepDays ?? DEFAULT_DAILY_BASIC_KEEP_DAYS)
  if (!Number.isFinite(keepTradingDays) || keepTradingDays < MIN_KEEP_DAYS) {
    throw new Error(`--keep-days 必须 ≥ ${MIN_KEEP_DAYS}（保守下限：默认 ${DEFAULT_KEEP_DAYS} 个交易日，覆盖涨跌停重算窗口）`)
  }
  if (!Number.isFinite(dailyBasicKeepDays) || dailyBasicKeepDays < 1) {
    throw new Error('--daily-basic-days 必须 ≥ 1')
  }
  const tables: RetentionTablePlan[] = [
    planRollingTable(db, 'raw_daily', keepTradingDays, `保留最近 ${keepTradingDays} 个交易日；派生 limit_stats 历史不受影响`),
    planRollingTable(db, 'raw_stk_limit', keepTradingDays, `保留最近 ${keepTradingDays} 个交易日；派生 limit_stats 历史不受影响`),
    planRollingTable(db, 'raw_daily_basic', dailyBasicKeepDays, `保留最近 ${dailyBasicKeepDays} 个交易日快照（源只用于最新快照核对）`),
  ]
  return {
    keepTradingDays,
    dailyBasicKeepDays,
    tables,
    protectedTables: [...PROTECTED_TABLES],
    note: '因子窗口（日频 750/月频 36 个月）、回测、跟踪账本、发布日历与宏观指标全部依赖受保护表，绝不清理；本命令只裁剪 raw_daily / raw_stk_limit / raw_daily_basic 的过期原始行。',
  }
}

export interface ApplyRetentionOptions {
  confirm: boolean
  keepDays?: number
  dailyBasicKeepDays?: number
  now?: Date
  log?: (m: string) => void
}

export interface ApplyRetentionResult {
  applied: boolean
  backupPath: string | null
  auditLogId: number | null
  deletedByTable: Record<string, number>
  deletedTotal: number
  plan: RetentionPlan
  message: string
}

/** 执行清理：必须显式 confirm=true；先备份 → 锁内事务删除 → 写 sync_log 审计 */
export function applyRawRetention(
  db: Database.Database,
  dbPath: string,
  opts: ApplyRetentionOptions,
): ApplyRetentionResult {
  const now = opts.now ?? new Date()
  const log = opts.log ?? (() => undefined)
  const plan = planRawRetention(db, { keepDays: opts.keepDays, dailyBasicKeepDays: opts.dailyBasicKeepDays })
  if (!opts.confirm) {
    return {
      applied: false,
      backupPath: null,
      auditLogId: null,
      deletedByTable: {},
      deletedTotal: 0,
      plan,
      message: '预演模式（未删除任何数据）：加 --confirm 才会先备份再清理',
    }
  }
  const targets = plan.tables.filter((t) => t.deleteRows > 0 && t.cutoffDate)
  if (targets.length === 0) {
    return {
      applied: false,
      backupPath: null,
      auditLogId: null,
      deletedByTable: {},
      deletedTotal: 0,
      plan,
      message: '无需清理：所有目标表都在保留窗口内',
    }
  }
  // 保护表守卫：任何目标都不得在受保护清单里
  for (const t of targets) {
    if (PROTECTED_TABLES.includes(t.table)) throw new Error(`拒绝清理受保护表 ${t.table}`)
  }

  const runId = `prune-${compactDateTime(now)}`
  const lock = SyncLock.acquire(db, runId, now)
  try {
    // 1) 先备份（VACUUM INTO 生成一致快照；与主库同目录 backup/）
    const backupPath = path.join(path.dirname(dbPath), 'backup', `macro.db.bak-${compactDateTime(now)}-before-prune-raw`)
    fs.mkdirSync(path.dirname(backupPath), { recursive: true })
    const tmpBackup = `${backupPath}.tmp-${process.pid}`
    try {
      if (fs.existsSync(tmpBackup)) fs.rmSync(tmpBackup, { force: true })
      db.exec(`VACUUM INTO '${tmpBackup.replace(/'/g, "''")}'`)
      fs.renameSync(tmpBackup, backupPath)
    } catch (e) {
      try {
        if (fs.existsSync(tmpBackup)) fs.rmSync(tmpBackup, { force: true })
      } catch {
        /* ignore */
      }
      throw new Error(`清理前备份失败（未删除任何数据）：${e instanceof Error ? e.message : String(e)}`)
    }
    log(`已备份：${backupPath}`)

    // 2) 事务内按表删除 + 写审计
    const t0 = Date.now()
    const deletedByTable: Record<string, number> = {}
    let auditLogId: number | null = null
    db.transaction(() => {
      for (const t of targets) {
        const info = db.prepare(`DELETE FROM ${t.table} WHERE trade_date < ?`).run(t.cutoffDate as string)
        deletedByTable[t.table] = info.changes
      }
      const deletedTotal = Object.values(deletedByTable).reduce((a, b) => a + b, 0)
      const at = fmtDateTimeLocal(now)
      const notes = {
        action: 'prune_raw',
        protectedTablesNote: '仅裁剪 raw_daily/raw_stk_limit/raw_daily_basic 过期原始行；因子/回测/跟踪账本/发布日历/宏观等受保护表未触碰',
        keepTradingDays: plan.keepTradingDays,
        dailyBasicKeepDays: plan.dailyBasicKeepDays,
        backup: backupPath,
        cutoffs: Object.fromEntries(targets.map((t) => [t.table, t.cutoffDate])),
        deleted: deletedByTable,
        deletedTotal,
      }
      const info = db
        .prepare(
          `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status, error, notes, duration_ms)
           VALUES (?, '_ops', 'prune:raw', ?, ?, 'maintenance', ?, 0, 'ok', NULL, ?, ?)`,
        )
        .run(runId, at, at, deletedTotal, JSON.stringify(notes), Date.now() - t0)
      auditLogId = Number(info.lastInsertRowid)
    })()
    const deletedTotal = Object.values(deletedByTable).reduce((a, b) => a + b, 0)
    return {
      applied: true,
      backupPath,
      auditLogId,
      deletedByTable,
      deletedTotal,
      plan,
      message: `已清理过期 raw 行 ${deletedTotal} 行（raw_daily/raw_stk_limit/raw_daily_basic）；备份 ${backupPath}；审计 sync_log #${auditLogId}`,
    }
  } finally {
    lock.release(db)
  }
}

export function renderRetentionPlan(plan: RetentionPlan): string {
  const L: string[] = []
  L.push(`raw 数据保留计划（默认保留窗口：raw_daily / raw_stk_limit 最近 ${plan.keepTradingDays} 个交易日；raw_daily_basic 最近 ${plan.dailyBasicKeepDays} 个交易日）`)
  for (const t of plan.tables) {
    L.push(
      `  ${t.table.padEnd(16)} 总计 ${String(t.totalRows).padStart(8)} 行 · 覆盖 ${t.minDate ?? '—'}~${t.maxDate ?? '—'} · 保留截止 ${t.cutoffDate ?? '—'} · 可删 ${String(t.deleteRows).padStart(8)} 行 · ${t.policy}`,
    )
  }
  L.push(`  受保护表 ${plan.protectedTables.length} 张（因子/回测/跟踪账本/发布日历/宏观/元数据）一律不清理`)
  return L.join('\n')
}

