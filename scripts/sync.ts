/**
 * 同步入口：`npm run sync`（增量） / `npm run sync:full`（全量重抓） / `npm run sync -- reset --source=<key> --confirm`（重置某个源）
 * 由 Electron-as-Node 运行（与 Electron 主进程共用同一 ABI 的 better-sqlite3），无需图形界面。
 *
 * 流程（每个数据源）：
 *   写 running 记录 → 抓取（限速/重试/分页/超时）→ 入库闸门 → 事务写入 raw_*（append-only）→ 写 macro_raw（发布日取发布日历）
 *   → 更新 sync_log（状态/行数/覆盖）→ 运行数据校验（结果也写入 sync_log，api='validate:<table>'）。
 * 任一数据源失败只影响自身：不写入任何新 raw 行（保留旧数据），并在 sync_log 记录 failed/rate_limited 与错误。
 * 全部源跑完后再做两件事：发布日历回填（估算只升不降、实际优先）与跨表关联冒烟。
 *
 * 同步锁：同一时间只允许一个同步进程写库（scripts/lock.ts）。
 */
import fs from 'fs'
import path from 'path'
import { openDb } from '../electron/database'
import { INDICATOR_REGISTRY, SOURCE_REGISTRY } from '../shared/schema'
import type { SyncLogRow } from '../shared/types'
import { freeSources } from './free-sources'
import { GateError, rawCoverage, refreshMacroPublishDates } from './ingest'
import { openGaps } from './gaps'
import { PROJECT_ROOT } from './python'
import { SyncLock } from './lock'
import { ReleaseResolver, backfillRuleReleaseDates, upsertRelease, type ReleaseEntry } from './release'
import { RateLimitError, TushareClient } from './tushare'
import { tushareSources } from './tushare-sources'
import { compactDateTime, fmtDateTimeLocal, normDateCompact, redact } from './util'
import { runSmokeChecks, validateSource, type ValidationResult } from './validate'
import type { SourceContext, SourceDef, SourceRunResult, SyncOptions } from './types'

const ALL_SOURCES: SourceDef[] = [...tushareSources, ...freeSources]

/** 执行顺序：交易日历与发布日历排在前面，后面的宏观源入库时就能解析到实际发布日 */
const SOURCE_ORDER = [
  'trade_cal',
  'cn_schedule',
  'release_calendar',
  'index_dailybasic',
  'index_daily',
  'cn_m',
  'cn_cpi',
  'cn_ppi',
  'cn_pmi',
  'cn_gdp',
  'margin',
  'daily_info',
  'daily_basic',
  'shibor_lpr',
  'limit_stats',
  'bond_china_yield',
  'gy_zjz',
  'pbc_afre',
  'nbs_industrial_profit',
  'sf_month',
]

export function orderedSources(): SourceDef[] {
  const byKey = new Map(ALL_SOURCES.map((s) => [s.key, s] as const))
  const ordered = SOURCE_ORDER.map((k) => byKey.get(k)).filter((s): s is SourceDef => Boolean(s))
  for (const s of ALL_SOURCES) if (!ordered.includes(s)) ordered.push(s)
  return ordered
}

export const NO_TOKEN_MESSAGE =
  '未设置环境变量 TUSHARE_TOKEN：本数据源已跳过（Token 仅从环境变量读取，不会写入数据库或日志）'

export interface SyncCliOptions extends SyncOptions {
  help: boolean
}

export function parseArgs(argv: string[]): SyncCliOptions {
  const opts: SyncCliOptions = {
    full: false,
    only: null,
    skip: [],
    limitDays: 60,
    minIntervalMs: 220,
    dbPath: '',
    help: false,
  }
  for (const a of argv) {
    if (a === '--full') opts.full = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a.startsWith('--only=')) opts.only = a.slice(7).split(',').map((s) => s.trim()).filter(Boolean)
    else if (a.startsWith('--skip=')) opts.skip = a.slice(7).split(',').map((s) => s.trim()).filter(Boolean)
    else if (a.startsWith('--limit-days=')) opts.limitDays = Number(a.slice(13))
    else if (a.startsWith('--min-interval=')) opts.minIntervalMs = Number(a.slice(15))
    else if (a.startsWith('--db=')) opts.dbPath = a.slice(5).trim()
    else opts.help = true
  }
  if (!opts.dbPath) opts.dbPath = (process.env.MACRO_DB_PATH ?? '').trim() || path.join(PROJECT_ROOT, 'data', 'macro.db')
  else opts.dbPath = path.resolve(opts.dbPath)
  if (!Number.isFinite(opts.limitDays) || opts.limitDays < 0) opts.limitDays = 60
  if (!Number.isFinite(opts.minIntervalMs) || opts.minIntervalMs < 0) opts.minIntervalMs = 220
  return opts
}

function printHelp(log: (msg: string) => void): void {
  log(`A股宏观多因子分析系统 · 数据同步

用法: npm run sync -- [选项]
      npm run sync -- reset --source=<数据源> --confirm   重置某个数据源（清空其已入库数据，下次同步重抓）
      npm run sync -- import-calendar --file=<csv>        导入发布日历（data-staging 的 release_calendar_unified.csv，估算只升不降、实际优先）

选项:
  --full                全量重抓（忽略增量起点；相同值仍跳过，不产生重复行）
  --only=a,b,c          仅同步指定数据源
  --skip=a,b,c          跳过指定数据源
  --limit-days=N        涨跌停统计（limit_stats）拉取最近 N 个交易日，默认 60；0 表示跳过
  --min-interval=MS     Tushare 请求最小间隔（毫秒），默认 220
  --db=PATH             指定 SQLite 路径（默认 <项目>/data/macro.db，也可用环境变量 MACRO_DB_PATH）
  --help                显示帮助

数据源（按执行顺序）:
${orderedSources()
  .map((s, i) => `  ${String(i + 1).padStart(2, ' ')}. ${s.key.padEnd(22)} ${SOURCE_REGISTRY.find((m) => m.key === s.key)?.nameZh ?? ''}`)
  .join('\n')}

环境变量:
  TUSHARE_TOKEN         Tushare 数据源需要；免费源不需要。Token 不会写入数据库/日志。
  PYTHON                可选，Python 可执行文件，默认 python（需 pip install -r requirements.txt）
  MACRO_DB_PATH         可选，数据库路径
  TUSHARE_API_URL       可选，Tushare 接口地址，默认 https://api.tushare.pro
`)
}

const STATUS_LABEL: Record<string, string> = {
  ok: '成功',
  warn: '警告',
  skipped: '跳过',
  rate_limited: '限流',
  failed: '失败',
  running: '同步中',
}

const STATUS_SYMBOL: Record<string, string> = {
  ok: '✔',
  warn: '⚠',
  skipped: '↷',
  rate_limited: '⏳',
  failed: '✘',
  running: '…',
}

function classifyError(e: unknown, token: string | null): { status: SourceRunResult['status']; error: string } {
  const msg = e instanceof Error ? e.message : String(e)
  if (e instanceof RateLimitError) return { status: 'rate_limited', error: redact(msg, token) }
  if (e instanceof GateError) return { status: 'failed', error: redact(`入库闸门拒绝，本批未写入：${msg}`, token) }
  return { status: 'failed', error: redact(msg, token) }
}

function noteMessage(notes: Record<string, unknown> | null | undefined): string | null {
  if (!notes) return null
  if (typeof notes.message === 'string' && notes.message) return notes.message
  const warnings = Array.isArray(notes.warnings) ? notes.warnings.map(String) : []
  if (warnings.length) return `警告: ${warnings.slice(0, 2).join('；')}${warnings.length > 2 ? ` 等 ${warnings.length} 条` : ''}`
  return null
}

/** 终端显示宽度对齐（中文占 2 列） */
function dispWidth(s: string): number {
  let w = 0
  for (const ch of s) w += ch.charCodeAt(0) > 0x7f ? 2 : 1
  return w
}
function padDisp(s: string, width: number): string {
  const w = dispWidth(s)
  return w >= width ? s : s + ' '.repeat(width - w)
}
function printTable(log: (msg: string) => void, headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) => Math.max(dispWidth(h), ...rows.map((r) => dispWidth(r[i] ?? ''))))
  log(headers.map((h, i) => padDisp(h, widths[i])).join('  '))
  log(widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) log(r.map((c, i) => padDisp(c ?? '', widths[i])).join('  '))
}

/** 距上次成功全量是否已超过 days 天（没有全量记录也算超过：升级后的第一次运行会做一次全量回补） */
export function needsFullRefresh(db: SourceContext['db'], key: string, days: number, now: Date): boolean {
  const row = db
    .prepare(
      `SELECT started_at FROM sync_log WHERE source = ? AND (api IS NULL OR (api NOT LIKE 'validate:%' AND api NOT LIKE 'reset:%'))
         AND run_mode = 'full' AND status IN ('ok','warn') ORDER BY id DESC LIMIT 1`,
    )
    .get(key) as { started_at: string } | undefined
  if (!row) return true
  const t = Date.parse(String(row.started_at).replace(' ', 'T'))
  return !Number.isFinite(t) || now.getTime() - t > days * 86400000
}

export interface SummaryRow {
  key: string
  nameZh: string
  status: string
  runMode: string
  autoFull: boolean
  rowCount: number
  inserted: number
  totalRows: number | null
  minDate: string | null
  maxDate: string | null
  lastDate: string | null
  fetchedMaxDate: string | null
  validation: string | null
  issues: number
  durationMs: number
}

export interface SyncRunHooks {
  log?: (msg: string) => void
  /** 覆盖数据源清单（测试用） */
  sources?: SourceDef[]
  /** 每个源结束后回调（进度 / 测试断言） */
  onSourceDone?: (summary: SummaryRow) => void
  /** 是否使用同步锁（默认 true） */
  useLock?: boolean
}

export interface SyncRunResult {
  runId: string
  dbPath: string
  summaries: SummaryRow[]
  releaseRefresh: { checked: number; upgraded: number }
  smoke: Array<{ name: string; ok: boolean; value: number | null; detail: string }>
  exitCode: number
}

export async function runSync(opts: SyncOptions, hooks: SyncRunHooks = {}): Promise<SyncRunResult> {
  const log = hooks.log ?? ((m: string) => console.log(m))
  const sources = hooks.sources ?? orderedSources()
  const known = new Set(sources.map((s) => s.key))
  for (const k of [...(opts.only ?? []), ...opts.skip]) {
    if (!known.has(k)) throw new Error(`未知数据源 "${k}"。可用：${Array.from(known).join(', ')}`)
  }
  const selected = sources.filter((s) => (!opts.only || opts.only.includes(s.key)) && !opts.skip.includes(s.key))
  if (selected.length === 0) throw new Error('没有匹配的数据源（检查 --only / --skip）')

  const metaByKey = new Map(SOURCE_REGISTRY.map((m) => [m.key, m]))
  const db = openDb(opts.dbPath)
  try {
    const now = new Date()
    const runId = `run-${compactDateTime(now)}`
    const vintage = fmtDateTimeLocal(now).replace(' ', 'T')
    const token = (process.env.TUSHARE_TOKEN ?? '').trim() || null
    const client = token ? new TushareClient({ token, minIntervalMs: opts.minIntervalMs, log: (m) => log(redact(m, token)) }) : null
    const t0 = Date.now()

    log('============================================================')
    log(' A股宏观多因子分析系统 · 数据同步')
    log(` 运行 ID      : ${runId}`)
    log(` 模式         : ${opts.full ? '全量重抓 (--full)' : '增量'}`)
    log(
      ` 数据源       : ${selected.length} / ${sources.length}${opts.only ? `（--only=${opts.only.join(',')}）` : ''}${opts.skip.length ? `（--skip=${opts.skip.join(',')}）` : ''}`,
    )
    log(` 数据库       : ${opts.dbPath}`)
    log(
      ` Tushare Token: ${token ? '已配置（环境变量 TUSHARE_TOKEN）' : '未配置 —— Tushare 数据源将跳过并记录原因，免费源不受影响（LPR 自动回退 akshare）'}`,
    )
    log(` 涨跌停窗口   : ${opts.limitDays} 个交易日 | 限速间隔 ${opts.minIntervalMs}ms | Python: ${process.env.PYTHON || 'python'}`)
    log('============================================================')

    // 同步锁：另一个同步正在运行时这里会抛错（抛错前不写任何东西，别的进程的 running 行不能动）
    const lock = hooks.useLock === false ? null : SyncLock.acquire(db, runId, now)

    // 拿到锁之后才能清理：此时库里的 running 记录只可能是上一个被杀的进程留下的，标成失败，避免状态页一直显示"同步中"
    if (lock) {
      db.prepare(
        `UPDATE sync_log SET status = 'failed',
           error = COALESCE(error, '同步进程中断（残留的 running 记录已标记为失败）'),
           finished_at = COALESCE(finished_at, ?)
         WHERE status = 'running'`,
      ).run(fmtDateTimeLocal(now))
    }

    const insertRunning = db.prepare(
      `INSERT INTO sync_log (run_id, source, api, started_at, run_mode, row_count, inserted, status)
       VALUES (?, ?, ?, ?, ?, 0, 0, 'running')`,
    )
    const finishLog = db.prepare(
      `UPDATE sync_log SET finished_at = ?, last_date = ?, min_date = ?, max_date = ?, fetched_max_date = ?, row_count = ?, inserted = ?,
              total_rows = ?, status = ?, error = ?, notes = ?, duration_ms = ? WHERE id = ?`,
    )
    const insertExtraLog = db.prepare(
      `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, last_date, min_date, max_date, run_mode, row_count, inserted, total_rows, status, error, notes, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    // 上一次主同步记录：只看该源最近一次重置之后的（重置后重新抓取，行数本来就与重置前不可比）
    const selectPrev = db.prepare(
      `SELECT * FROM sync_log WHERE source = ? AND (api IS NULL OR (api NOT LIKE 'validate:%' AND api NOT LIKE 'reset:%'))
         AND status <> 'running' AND id < ?
         AND id > COALESCE((SELECT MAX(id) FROM sync_log r WHERE r.source = sync_log.source AND r.api LIKE 'reset:%'), 0)
       ORDER BY id DESC LIMIT 1`,
    )
    const release = new ReleaseResolver(db)
    const summaries: SummaryRow[] = []
    let refresh: { checked: number; upgraded: number } = { checked: 0, upgraded: 0 }
    let smoke: Array<{ name: string; ok: boolean; value: number | null; detail: string }> = []

    try {
      for (const def of selected) {
        lock?.heartbeat(db)
        const meta = metaByKey.get(def.key)
        const nameZh = meta?.nameZh ?? def.key
        const startedDate = new Date()
        const startedAt = fmtDateTimeLocal(startedDate)

        // 增量模式下，距上次成功全量太久就自动改跑全量（回补增量窗口之外的缺行）
        let runFull = opts.full
        let autoFull = false
        if (!opts.full && def.fullRefreshDays && needsFullRefresh(db, def.key, def.fullRefreshDays, startedDate)) {
          runFull = true
          autoFull = true
        }
        const ctxOpts: SyncOptions = runFull === opts.full ? opts : { ...opts, full: runFull }
        const runMode = runFull ? 'full' : 'incremental'

        log(`\n▶ [${def.key}] ${nameZh}${autoFull ? '（距上次全量较久，本次自动全量回补）' : ''}`)
        const logId = Number(insertRunning.run(runId, def.key, def.apiName, startedAt, runMode).lastInsertRowid)

        const ctx: SourceContext = {
          db,
          runId,
          now: startedDate,
          startedAt,
          vintage,
          token,
          client,
          opts: ctxOpts,
          release,
          log: (m: string) => log(`    ${redact(m, token)}`),
        }

        let result: SourceRunResult
        try {
          if (def.requiresToken && !token) result = { status: 'skipped', rowCount: 0, inserted: 0, error: NO_TOKEN_MESSAGE }
          else result = await def.run(ctx)
        } catch (e) {
          const c = classifyError(e, token)
          result = { status: c.status, rowCount: 0, inserted: 0, error: c.error }
        }

        const finishedDate = new Date()
        const durationMs = finishedDate.getTime() - startedDate.getTime()
        const primaryRef = def.rawTables[0]
        const cov = primaryRef ? rawCoverage(db, primaryRef) : null
        const rowCount = result.rowCount ?? 0
        const inserted = result.inserted ?? 0
        // last_date 统一取库内覆盖最大日期；本次抓到的最大日期单列 fetched_max_date
        const lastDate = cov?.lastDate ?? null
        finishLog.run(
          fmtDateTimeLocal(finishedDate),
          lastDate,
          cov?.minDate ?? null,
          cov?.maxDate ?? null,
          result.fetchedMaxDate ?? null,
          rowCount,
          inserted,
          cov?.totalRows ?? null,
          result.status,
          result.error ?? null,
          result.notes ? JSON.stringify(result.notes) : null,
          durationMs,
          logId,
        )

        // ---- 数据校验（即便本次失败/跳过，也对库内已有数据做健康检查；不覆盖任何数据）----
        let validationStatus: 'ok' | 'warn' | 'fail' | null = null
        let validationIssues: string[] = []
        let validationSummary: Record<string, unknown> = {}
        if (def.validation) {
          const vt0 = Date.now()
          try {
            const prevRow = selectPrev.get(def.key, logId) as SyncLogRow | undefined
            const vres: ValidationResult = validateSource(db, def.validation, {
              rowCountThisRun: rowCount,
              runStatus: result.status,
              prevLog: prevRow ?? null,
              coverage: cov,
              now: startedDate,
            })
            validationStatus = vres.status
            validationIssues = vres.issues
            validationSummary = vres.summary
          } catch (ve) {
            validationStatus = 'fail'
            validationIssues = [`校验执行异常: ${redact(ve instanceof Error ? ve.message : String(ve), token)}`]
          }
          const vTime = fmtDateTimeLocal(new Date())
          insertExtraLog.run(
            runId,
            def.key,
            `validate:${primaryRef?.table ?? def.key}`,
            vTime,
            vTime,
            cov?.lastDate ?? null,
            cov?.minDate ?? null,
            cov?.maxDate ?? null,
            'validate',
            0,
            0,
            cov?.totalRows ?? null,
            validationStatus,
            null,
            JSON.stringify({ issues: validationIssues, summary: validationSummary }),
            Date.now() - vt0,
          )
        }

        const statusLabel = STATUS_LABEL[result.status] ?? result.status
        const sym = STATUS_SYMBOL[result.status] ?? '•'
        const msg = noteMessage(result.notes)
        log(
          `  ${sym} ${def.key}: ${statusLabel} | 本次 ${rowCount} 行（新增 ${inserted}）| 有效 ${cov?.totalRows ?? '-'} 行 | 覆盖 ${cov?.minDate ?? '-'} ~ ${cov?.maxDate ?? '-'} | 库内最新 ${lastDate ?? '-'} | 校验 ${validationStatus ?? '-'} | ${(durationMs / 1000).toFixed(1)}s`,
        )
        if (result.error) log(`    错误: ${result.error}`)
        if (msg) log(`    说明: ${msg}`)
        for (const iss of validationIssues.slice(0, 8)) log(`    ⚠ 校验: ${iss}`)
        if (validationIssues.length > 8) log(`    ⚠ 校验: … 其余 ${validationIssues.length - 8} 项见 sync_log.notes`)

        const summary: SummaryRow = {
          key: def.key,
          nameZh,
          status: result.status,
          runMode,
          autoFull,
          rowCount,
          inserted,
          totalRows: cov?.totalRows ?? null,
          minDate: cov?.minDate ?? null,
          maxDate: cov?.maxDate ?? null,
          lastDate,
          fetchedMaxDate: result.fetchedMaxDate ?? null,
          validation: validationStatus,
          issues: validationIssues.length,
          durationMs,
        }
        summaries.push(summary)
        hooks.onSourceDone?.(summary)
      }

      // ---- 发布日历回填：规则日补进日历；macro_raw 里可以升级的发布日追加新 vintage（估算只升不降、实际优先）----
      lock?.heartbeat(db)
      const rlAt = fmtDateTimeLocal(new Date())
      const backfill = backfillRuleReleaseDates(db, rlAt)
      refresh = refreshMacroPublishDates(db, vintage, rlAt, release)
      insertExtraLog.run(
        runId,
        'macro_raw',
        'release:refresh',
        rlAt,
        fmtDateTimeLocal(new Date()),
        null,
        null,
        null,
        'release',
        backfill.inserted + backfill.upgraded,
        refresh.upgraded,
        null,
        'ok',
        null,
        JSON.stringify({ message: '发布日历回填完成（估算只升不降、实际优先）', backfill, refresh }),
        0,
      )
      log(`\n✔ 发布日历回填：规则日补录 ${backfill.inserted}、升级 ${backfill.upgraded}；macro_raw 发布日升级 ${refresh.upgraded} / ${refresh.checked}`)

      // ---- 跨表关联冒烟 ----
      smoke = runSmokeChecks(db)
      const smokeBad = smoke.filter((s) => !s.ok)
      const smAt = fmtDateTimeLocal(new Date())
      insertExtraLog.run(
        runId,
        '_joins',
        'validate:joins',
        smAt,
        smAt,
        null,
        null,
        null,
        'validate',
        0,
        0,
        null,
        smokeBad.length ? 'warn' : 'ok',
        null,
        JSON.stringify({ issues: smokeBad.map((s) => `${s.name}: ${s.detail}`), results: smoke }),
        0,
      )
      for (const s of smoke) log(`  ${s.ok ? '✔' : '⚠'} 关联冒烟: ${s.name} = ${s.detail}`)
    } finally {
      lock?.release(db)
    }

    // ---- 汇总 ----
    const totalSec = ((Date.now() - t0) / 1000).toFixed(1)
    const gaps = openGaps(db)
    log('\n============================================================')
    log(` 同步完成：run_id=${runId}，总耗时 ${totalSec}s`)
    printTable(
      log,
      ['数据源', '状态', '模式', '本次行数', '新增', '有效行数', '覆盖区间', '库内最新', '校验', '耗时'],
      summaries.map((s) => [
        s.key,
        STATUS_LABEL[s.status] ?? s.status,
        s.autoFull ? '全量(自动)' : s.runMode === 'full' ? '全量' : '增量',
        String(s.rowCount),
        String(s.inserted),
        s.totalRows === null ? '-' : String(s.totalRows),
        s.minDate && s.maxDate ? `${s.minDate} ~ ${s.maxDate}` : '-',
        s.lastDate ?? '-',
        s.validation ? `${s.validation}${s.issues ? `(${s.issues})` : ''}` : '-',
        `${(s.durationMs / 1000).toFixed(1)}s`,
      ]),
    )
    const count = (st: string): number => summaries.filter((s) => s.status === st).length
    log(`\n 合计：成功 ${count('ok')}，警告 ${count('warn')}，跳过 ${count('skipped')}，限流 ${count('rate_limited')}，失败 ${count('failed')}`)
    const issueSources = summaries.filter((s) => s.validation === 'warn' || s.validation === 'fail')
    if (issueSources.length) {
      log(` 校验有告警的数据源（详情见 sync_log.notes）：${issueSources.map((s) => `${s.key}(${s.issues})`).join('，')}`)
    }
    if (gaps.length) {
      const bySrc: Record<string, number> = {}
      for (const g of gaps) bySrc[g.source] = (bySrc[g.source] ?? 0) + 1
      log(` 待补抓队列（下次增量优先回补）：${Object.entries(bySrc).map(([k, n]) => `${k}(${n})`).join('，')}`)
    }
    log(' 说明：raw 表 append-only（相同值跳过，修订追加 revision+1，不覆盖历史）；入库闸门拒绝或失败的批次不写入；发布日规则：估算只升不降、实际优先。')
    log('============================================================')

    return {
      runId,
      dbPath: opts.dbPath,
      summaries,
      releaseRefresh: refresh,
      smoke,
      exitCode: count('failed') > 0 ? 1 : 0,
    }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// reset：作废某个源已入库的数据（append-only 的正规出口），下次同步重抓
// ---------------------------------------------------------------------------
export interface ResetOptions {
  source: string
  confirm: boolean
  dbPath: string
}

export interface ResetResult {
  source: string
  deleted: Record<string, number>
}

function q(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`
}

export function runReset(opts: ResetOptions): ResetResult {
  const def = orderedSources().find((s) => s.key === opts.source)
  if (!def) throw new Error(`未知数据源 "${opts.source}"。可用：${orderedSources().map((s) => s.key).join(', ')}`)
  if (!opts.confirm) {
    throw new Error(`重置会删除「${opts.source}」已入库的原始数据与派生指标，需加 --confirm 确认后执行`)
  }
  const db = openDb(opts.dbPath)
  try {
    const now = new Date()
    const runId = `reset-${compactDateTime(now)}`
    const lock = SyncLock.acquire(db, runId, now)
    const deleted: Record<string, number> = {}
    try {
      db.transaction(() => {
        for (const ref of def.rawTables) {
          const exists = db
            .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`)
            .get(ref.table) as { name: string } | undefined
          if (!exists) continue
          deleted[ref.table] = db.prepare(`DELETE FROM ${q(ref.table)}`).run().changes
        }
        const meta = INDICATOR_REGISTRY.filter((i) => i.source === def.key)
        if (meta.length) {
          const indicators = Array.from(new Set(meta.map((i) => i.indicator)))
          deleted.macro_raw = db
            .prepare(`DELETE FROM macro_raw WHERE indicator IN (${indicators.map(() => '?').join(',')})`)
            .run(...indicators).changes
          const series = Array.from(new Set(meta.map((i) => i.releaseSeries)))
          // 官方日程（cn_schedule）与央行发布列表的日期不是这个源产生的，保留；文章页内发布时间是，清掉
          deleted.release_calendar = db
            .prepare(`DELETE FROM release_calendar WHERE release_series IN (${series.map(() => '?').join(',')}) AND origin = 'article_page'`)
            .run(...series).changes
        }
        deleted.sync_gap = db.prepare(`DELETE FROM sync_gap WHERE source = ?`).run(def.key).changes
        const at = fmtDateTimeLocal(now)
        db.prepare(
          `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status, notes, duration_ms)
           VALUES (?, ?, ?, ?, ?, 'reset', 0, 0, 'ok', ?, 0)`,
        ).run(runId, def.key, `reset:${def.key}`, at, at, JSON.stringify({ deleted }))
      })()
    } finally {
      lock.release(db)
    }
    return { source: def.key, deleted }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// import-calendar：导入 data-staging/release_calendar_unified.csv（数据分析师备料，真实日优先）
// 只按"估算只升不降、实际优先"合并，不会让已有的发布日回退。
// ---------------------------------------------------------------------------
const ORIGIN_MAP: Record<string, string> = {
  tushare_cn_schedule: 'cn_schedule',
  cn_schedule: 'cn_schedule',
  pbc_money_report: 'pbc_news',
  pbc_stock_report: 'pbc_news',
  pbc_flow_report: 'pbc_news',
  pbc_generic_report: 'pbc_news',
  pbc_money_report_merged: 'pbc_news',
  pbc_news: 'pbc_news',
  nominal_rule: 'rule',
  rule: 'rule',
  placeholder_rule: 'rule',
  'macro.db_raw_nbs_industrial_profit.publish_date': 'db_url_date',
  article_page: 'article_page',
}

/** RFC 4180 CSV 解析（支持双引号包裹、转义引号、字段内换行） */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
      continue
    }
    if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n') {
      row.push(field)
      field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else if (c !== '\r') field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    if (row.length > 1 || row[0] !== '') rows.push(row)
  }
  return rows
}

export interface ImportCalendarResult {
  file: string
  rows: number
  stats: { inserted: number; upgraded: number; kept: number; invalid: number }
  bySeries: Record<string, number>
}

export function runImportReleaseCalendar(file: string, dbPath: string): ImportCalendarResult {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const table = parseCsv(text)
  if (table.length < 2) throw new Error(`发布日历文件没有数据行：${file}`)
  const head = table[0].map((h) => h.trim())
  const col = (name: string): number => head.indexOf(name)
  const need = ['series', 'period', 'publish_date', 'is_actual']
  for (const n of need) if (col(n) < 0) throw new Error(`发布日历文件缺少列 ${n}：${head.join(',')}`)
  const cSrc = col('date_source')
  const cUrl = col('source_url')
  const cTitle = col('source_title')
  const cRule = col('rule_code')
  const cNote = col('note')
  const entries: ReleaseEntry[] = []
  for (const r of table.slice(1)) {
    const series = (r[col('series')] ?? '').trim()
    const period = (r[col('period')] ?? '').trim()
    const date = normDateCompact((r[col('publish_date')] ?? '').trim())
    if (!series || !period || !date) continue
    const rawSource = cSrc >= 0 ? (r[cSrc] ?? '').trim() : ''
    const origin = ORIGIN_MAP[rawSource] ?? rawSource ?? 'rule'
    const evidence = [cUrl >= 0 ? r[cUrl] : '', cTitle >= 0 ? r[cTitle] : '', cRule >= 0 ? r[cRule] : ''].map((x) => (x ?? '').trim()).find(Boolean) ?? null
    const note = [cNote >= 0 ? (r[cNote] ?? '').trim() : '', rawSource ? `来源 ${rawSource}` : ''].filter(Boolean).join('；')
    entries.push({ series, period, publishDate: date, isEst: (r[col('is_actual')] ?? '').trim() !== '1', origin, evidence, note })
  }
  const db = openDb(dbPath)
  try {
    const now = new Date()
    const lock = SyncLock.acquire(db, `import-${compactDateTime(now)}`, now)
    try {
      const stats = upsertRelease(db, entries, fmtDateTimeLocal(now))
      const bySeries: Record<string, number> = {}
      for (const e of entries) bySeries[e.series] = (bySeries[e.series] ?? 0) + 1
      const at = fmtDateTimeLocal(now)
      db.prepare(
        `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status, notes, duration_ms)
         VALUES (?, 'release_calendar', 'import:release_calendar', ?, ?, 'import', ?, ?, 'ok', ?, 0)`,
      ).run(`import-${compactDateTime(now)}`, at, at, entries.length, stats.inserted, JSON.stringify({ file, stats, bySeries }))
      return { file, rows: entries.length, stats, bySeries }
    } finally {
      lock.release(db)
    }
  } finally {
    db.close()
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const defaultDb = (process.env.MACRO_DB_PATH ?? '').trim() || path.join(PROJECT_ROOT, 'data', 'macro.db')
  if (argv[0] === 'import-calendar') {
    let file = ''
    let dbPath = ''
    for (const a of argv.slice(1)) {
      if (a.startsWith('--file=')) file = a.slice(7).trim()
      else if (a.startsWith('--db=')) dbPath = a.slice(5).trim()
    }
    if (!file) {
      console.error('用法: npm run sync -- import-calendar --file=<release_calendar_unified.csv> [--db=PATH]')
      process.exitCode = 2
      return
    }
    const res = runImportReleaseCalendar(path.resolve(file), dbPath ? path.resolve(dbPath) : defaultDb)
    console.log(
      `发布日历导入完成：${res.rows} 行，新增 ${res.stats.inserted}、升级 ${res.stats.upgraded}、保留 ${res.stats.kept}、无效 ${res.stats.invalid}\n` +
        Object.entries(res.bySeries).map(([k, n]) => `  ${k}: ${n}`).join('\n') +
        '\n随后执行 npm run sync 可把 macro_raw 的发布日升级为新 vintage。',
    )
    return
  }
  if (argv[0] === 'reset') {
    let source = ''
    let confirm = false
    let dbPath = ''
    for (const a of argv.slice(1)) {
      if (a.startsWith('--source=')) source = a.slice(9).trim()
      else if (a === '--confirm' || a === '--yes') confirm = true
      else if (a.startsWith('--db=')) dbPath = a.slice(5).trim()
    }
    if (!source) {
      console.error('用法: npm run sync -- reset --source=<数据源> --confirm [--db=PATH]')
      process.exitCode = 2
      return
    }
    const res = runReset({ source, confirm, dbPath: dbPath ? path.resolve(dbPath) : defaultDb })
    console.log(`已重置 ${res.source}：${Object.entries(res.deleted).map(([t, n]) => `${t} ${n} 行`).join('，')}`)
    console.log(`下次同步会重新抓取该数据源。建议随后执行：npm run sync -- --only=${res.source} --full`)
    return
  }
  const opts = parseArgs(argv)
  if (opts.help) {
    printHelp((m) => console.log(m))
    return
  }
  const res = await runSync(opts)
  process.exitCode = res.exitCode
}

// 只有作为入口脚本运行时才执行；被测试 import 时不执行
if (require.main === module) {
  main().catch((e) => {
    console.error('同步异常终止:', e instanceof Error ? e.message : String(e))
    process.exitCode = 1
  })
}
