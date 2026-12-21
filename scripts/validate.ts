/**
 * 基础数据校验（结果写入 sync_log，api = 'validate:<table>'）：
 * - 日期连续性：月频/季频期间缺口；日频对照 raw_trade_cal 检查缺失交易日与尾部滞后（支持按主键分组）；
 * - 按组逐日完整性：每个交易日应有的交易所 / 板块必须齐全（两融、daily_info）；
 * - 缺失率：关键列空值率阈值；
 * - 单位/量纲：合理值域规则；
 * - 行数与覆盖区间变化：与上一次成功同步比较，行数骤降或最新日期回退告警；
 * - 月频指标：发布日不早于数据期结束，且发布滞后不超过上限；
 * - 跨表关联冒烟：日期格式统一后，指数估值 × 国债收益率等关联行数不能为 0。
 * 校验只读，不修改任何数据；入库前的把关由 ingest 的闸门负责。
 */
import type Database from 'better-sqlite3'
import type { SyncLogRow } from '../shared/types'
import type { Coverage, GroupCompleteness, MacroCheck, RawCheck, ValidationConfig } from './types'
import { tableColumns, tableExists } from './ingest'
import {
  addDays,
  compactDate,
  dayDiff,
  monthFromIndex,
  monthIndex,
  normDateCompact,
  periodEndDate,
  quarterFromIndex,
  quarterIndex,
} from './util'

export interface ValidationResult {
  status: 'ok' | 'warn' | 'fail'
  issues: string[]
  summary: Record<string, unknown>
}

export interface ValidationContext {
  /** 本次 run 抓取行数 */
  rowCountThisRun: number
  /** 本次 run 状态 */
  runStatus: string
  /** 上一次主同步日志（不含本次） */
  prevLog: SyncLogRow | null
  /** 主 raw 表当前覆盖度 */
  coverage: Coverage | null
  now?: Date
}

function q(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`
}

/** 上交所开市日（YYYYMMDD，升序），截至 upto（含） */
export function openDays(db: Database.Database, upto: string): string[] {
  if (!tableExists(db, 'raw_trade_cal')) return []
  const rows = db
    .prepare(`SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 AND cal_date <= ? ORDER BY cal_date`)
    .all(upto) as Array<{ cal_date: unknown }>
  return rows.map((r) => normDateCompact(String(r.cal_date))).filter((x): x is string => Boolean(x))
}

/** 日频数据"应已可得"的最新日：交易日 18:30 之前运行的，不以当天为准 */
export function expectedUpto(now?: Date): string {
  const d = now ?? new Date()
  const today = compactDate(d)
  const minutes = d.getHours() * 60 + d.getMinutes()
  return minutes < 18 * 60 + 30 ? addDays(today, -1) : today
}

function latestSubquery(rc: RawCheck, cols: string[]): string {
  const keysOk = rc.keyCols.length > 0 && rc.keyCols.every((k) => cols.includes(k))
  const hasRevision = cols.includes('revision')
  if (keysOk && hasRevision) {
    return `(SELECT *, ROW_NUMBER() OVER (PARTITION BY ${rc.keyCols.map(q).join(', ')} ORDER BY revision DESC) AS __rn FROM ${q(rc.table)}) WHERE __rn = 1`
  }
  if (keysOk && !hasRevision) {
    return `(SELECT *, ROW_NUMBER() OVER (PARTITION BY ${rc.keyCols.map(q).join(', ')}) AS __rn FROM ${q(rc.table)}) WHERE __rn = 1`
  }
  return `(SELECT * FROM ${q(rc.table)})`
}

function expectedKeysFor(gc: GroupCompleteness, day: string): string[] {
  let keys: string[] = []
  for (const seg of gc.expected) if (seg.from <= day) keys = seg.keys
  return keys
}

function validateGroupCompleteness(
  db: Database.Database,
  rc: RawCheck,
  gc: GroupCompleteness,
  cols: string[],
  issues: string[],
  summary: Record<string, unknown>,
): void {
  const label = gc.label ?? `${rc.table}.${gc.col}`
  if (!cols.includes(gc.col)) {
    issues.push(`${label}: 缺少分组列 ${gc.col}`)
    return
  }
  const rows = db.prepare(`SELECT ${q(rc.dateCol)} AS d, ${q(gc.col)} AS g FROM ${latestSubquery(rc, cols)}`).all() as Array<{
    d: unknown
    g: unknown
  }>
  const present = new Set<string>()
  const dateSet = new Set<string>()
  for (const r of rows) {
    const d = normDateCompact(String(r.d))
    if (!d) continue
    dateSet.add(d)
    present.add(`${d}|${String(r.g)}`)
  }
  const dates = Array.from(dateSet).sort()
  if (!dates.length) return
  const start = gc.startFrom ?? dates[0]
  const last = dates[dates.length - 1]
  const cal = tableExists(db, 'raw_trade_cal')
    ? openDays(db, last)
    : // 没有交易日历时退化为按表内出现过的日期检查（周末/假期的单边日无法识别）
      dates
  const inRange = cal.filter((c) => c >= start)
  const nCheck = Math.max(0, inRange.length - gc.toleranceTradingDays)
  const missingDays: string[] = []
  const provisional: string[] = []
  for (let i = 0; i < inRange.length; i++) {
    const day = inRange[i]
    const missing = expectedKeysFor(gc, day).filter((k) => !present.has(`${day}|${k}`))
    if (!missing.length) continue
    const rec = `${day} 缺 ${missing.join('/')}`
    if (i < nCheck) missingDays.push(rec)
    else provisional.push(rec)
  }
  const info = summary[rc.table] as Record<string, unknown> | undefined
  if (info) info.completeness = { checkedDays: nCheck, incompleteDays: missingDays.length, provisionalDays: provisional.length }
  if (missingDays.length) {
    issues.push(
      `${label}: ${missingDays.length} 个交易日数据不齐全（${missingDays.slice(0, 4).join('；')}${missingDays.length > 4 ? ' …' : ''}）`,
    )
  }
  if (provisional.length) {
    summary[`${rc.table}.provisional`] = provisional
  }
}

function validateRaw(db: Database.Database, rc: RawCheck, issues: string[], summary: Record<string, unknown>, now?: Date): void {
  const info: Record<string, unknown> = {}
  summary[rc.table] = info
  if (!tableExists(db, rc.table)) {
    issues.push(`${rc.table}: 尚无数据（等待首次成功同步）`)
    return
  }
  const cols = tableColumns(db, rc.table)
  if (!cols.includes(rc.dateCol)) {
    issues.push(`${rc.table}: 缺少日期列 ${rc.dateCol}`)
    return
  }
  const mm = db
    .prepare(`SELECT MIN(${q(rc.dateCol)}) AS mn, MAX(${q(rc.dateCol)}) AS mx, COUNT(*) AS n FROM ${q(rc.table)}`)
    .get() as { mn: string | null; mx: string | null; n: number }
  info.min = mm.mn
  info.max = mm.mx
  info.rows = mm.n

  const latestSub = latestSubquery(rc, cols)

  // ---- 关键列：空值率 / 合理值域 ----
  if (rc.rules && rc.rules.length > 0) {
    const fromSql = rc.rulesFrom ? ` AND ${q(rc.dateCol)} >= ?` : ''
    const ruleParams = rc.rulesFrom ? [rc.rulesFrom] : []
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM ${latestSub}${fromSql}`).get(...ruleParams) as { n: number }).n
    const ruleStats: Record<string, unknown> = {}
    for (const rule of rc.rules) {
      const label = rule.label ?? `${rc.table}.${rule.col}`
      if (!cols.includes(rule.col)) {
        issues.push(`${label}: 规则列不存在（${rc.table} 缺少 ${rule.col}）`)
        continue
      }
      const conds: string[] = []
      if (rule.min !== undefined) conds.push(`${q(rule.col)} < ${Number(rule.min)}`)
      if (rule.max !== undefined) conds.push(`${q(rule.col)} > ${Number(rule.max)}`)
      const badExpr = conds.length ? `(${q(rule.col)} IS NOT NULL AND (${conds.join(' OR ')}))` : '0'
      const agg = db
        .prepare(
          `SELECT SUM(CASE WHEN ${q(rule.col)} IS NULL THEN 1 ELSE 0 END) AS nulls,
                  SUM(CASE WHEN ${badExpr} THEN 1 ELSE 0 END) AS bad
           FROM ${latestSub}${fromSql}`,
        )
        .get(...ruleParams) as { nulls: number | null; bad: number | null }
      const nulls = Number(agg.nulls ?? 0)
      const bad = Number(agg.bad ?? 0)
      const nullRate = total > 0 ? nulls / total : 0
      ruleStats[rule.col] = { total, nulls, nullRate: Number(nullRate.toFixed(4)), bad }
      if (rule.maxNullRate !== undefined && nullRate > rule.maxNullRate + 1e-9) {
        issues.push(`${label}: 空值率 ${(nullRate * 100).toFixed(1)}% 超过阈值 ${(rule.maxNullRate * 100).toFixed(1)}%（${nulls}/${total}）`)
      }
      if (bad > 0) {
        issues.push(`${label}: ${bad}/${total} 行超出合理区间 [${rule.min ?? '-∞'}, ${rule.max ?? '+∞'}]`)
      }
    }
    info.rules = ruleStats
  }

  // ---- 日期连续性 ----
  if (rc.continuity === 'monthly' || rc.continuity === 'quarterly') {
    const vals = (
      db.prepare(`SELECT DISTINCT ${q(rc.dateCol)} AS v FROM ${q(rc.table)} ORDER BY 1`).all() as Array<{ v: unknown }>
    ).map((r) => String(r.v))
    const idxFn = rc.continuity === 'monthly' ? monthIndex : quarterIndex
    const fromFn = rc.continuity === 'monthly' ? monthFromIndex : quarterFromIndex
    const idxs = vals.map((v) => idxFn(v)).filter((x): x is number => x !== null)
    if (idxs.length === 0) {
      issues.push(`${rc.table}: 无法解析${rc.continuity === 'monthly' ? '月' : '季'}频期间取值（示例：${vals.slice(0, 3).join(', ')}）`)
    } else {
      let start = Math.min(...idxs)
      const end = Math.max(...idxs)
      if (rc.continuityStart) {
        const cs = idxFn(rc.continuityStart)
        if (cs !== null) start = Math.max(start, cs)
      }
      const present = new Set(idxs)
      const missing: string[] = []
      for (let i = start; i <= end; i++) {
        if (rc.continuity === 'monthly' && rc.ignoreMonths?.includes((i % 12) + 1)) continue
        if (!present.has(i)) missing.push(fromFn(i))
      }
      info.missingPeriods = missing.length
      if (missing.length > 0) {
        issues.push(
          `${rc.table}: ${rc.continuity === 'monthly' ? '月' : '季'}频缺失 ${missing.length} 期（${missing.slice(0, 6).join(', ')}${
            missing.length > 6 ? ' …' : ''
          }）`,
        )
      }
    }
  } else if (rc.continuity === 'daily' && rc.calendar) {
    if (!tableExists(db, 'raw_trade_cal')) {
      issues.push(`${rc.table}: 缺少 raw_trade_cal，跳过交易日连续性校验`)
    } else {
      // 交易日历包含未来日期，只取"应已可得"的日期，避免把当天未发布的数据误判为落后
      const upto = expectedUpto(now)
      const cal = openDays(db, upto)
      if (cal.length === 0) {
        issues.push(`${rc.table}: raw_trade_cal 无开市日数据，跳过交易日连续性校验`)
      } else {
        const tailTol = rc.tailTolerance ?? 0
        const maxMissing = rc.maxMissingTradingDays ?? 0
        const checkSeries = (label: string, rawDates: string[]): void => {
          const ds = Array.from(new Set(rawDates)).sort()
          if (!ds.length) return
          const first = ds[0]
          const last = ds[ds.length - 1]
          const set = new Set(ds)
          const calIn = cal.filter((c) => c >= first && c <= last)
          const missing = calIn.filter((c) => !set.has(c))
          const later = cal.filter((c) => c > last)
          info[label] = { first, last, count: ds.length, missingTradingDays: missing.length, lagTradingDays: later.length }
          if (missing.length > maxMissing) {
            issues.push(
              `${label}: 区间内缺 ${missing.length} 个交易日（如 ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}）`,
            )
          }
          if (later.length > tailTol) {
            issues.push(
              `${label}: 最新数据 ${last} 落后应已可得的交易日 ${cal[cal.length - 1]}（${later.length} 个交易日，可能数据尚未发布）`,
            )
          }
        }
        if (rc.perKey) {
          const keyCol = rc.keyCols[0]
          const keys = (
            db.prepare(`SELECT DISTINCT ${q(keyCol)} AS k FROM ${q(rc.table)} ORDER BY 1`).all() as Array<{ k: unknown }>
          ).map((r) => String(r.k))
          const stmt = db.prepare(`SELECT DISTINCT ${q(rc.dateCol)} AS d FROM ${q(rc.table)} WHERE ${q(keyCol)} = ?`)
          for (const k of keys) {
            const ds = (stmt.all(k) as Array<{ d: unknown }>)
              .map((r) => normDateCompact(String(r.d)))
              .filter((x): x is string => Boolean(x))
            checkSeries(`${rc.table}[${k}]`, ds)
          }
        } else {
          const ds = (db.prepare(`SELECT DISTINCT ${q(rc.dateCol)} AS d FROM ${q(rc.table)}`).all() as Array<{ d: unknown }>)
            .map((r) => normDateCompact(String(r.d)))
            .filter((x): x is string => Boolean(x))
          checkSeries(rc.table, ds)
        }
      }
    }
  }

  // ---- 按组逐日完整性 ----
  if (rc.groupCompleteness) validateGroupCompleteness(db, rc, rc.groupCompleteness, cols, issues, summary)
}

function validateMacro(db: Database.Database, mc: MacroCheck, issues: string[], summary: Record<string, unknown>): void {
  if (!tableExists(db, 'v_macro_latest')) {
    issues.push('macro_raw: 视图 v_macro_latest 不存在')
    return
  }
  const macroInfo: Record<string, unknown> = {}
  summary.macro = macroInfo
  for (const ind of mc.indicators) {
    const rows = db
      .prepare(`SELECT period, value, publish_date, publish_date_est FROM v_macro_latest WHERE indicator = ? ORDER BY period`)
      .all(ind) as Array<{ period: string; value: number | null; publish_date: string | null; publish_date_est: number }>
    if (rows.length === 0) {
      issues.push(`指标 ${ind}: 尚无数据`)
      continue
    }
    const info: Record<string, unknown> = {
      rows: rows.length,
      min: rows[0].period,
      max: rows[rows.length - 1].period,
      estPublishRatio: Number((rows.filter((r) => Number(r.publish_date_est) === 1).length / rows.length).toFixed(3)),
    }
    macroInfo[ind] = info

    // 期间连续性（仅 M / Q）
    if (mc.continuity === 'M' || mc.continuity === 'Q') {
      const idxFn = mc.continuity === 'M' ? monthIndex : quarterIndex
      const fromFn = mc.continuity === 'M' ? monthFromIndex : quarterFromIndex
      const idxs = rows.map((r) => idxFn(String(r.period))).filter((x): x is number => x !== null)
      if (idxs.length > 0) {
        let start = Math.min(...idxs)
        const end = Math.max(...idxs)
        if (mc.continuityStart) {
          const cs = idxFn(mc.continuityStart)
          if (cs !== null) start = Math.max(start, cs)
        }
        const present = new Set(idxs)
        const missing: string[] = []
        for (let i = start; i <= end; i++) {
          if (mc.continuity === 'M' && mc.ignoreMonths?.includes((i % 12) + 1)) continue
          if (!present.has(i)) missing.push(fromFn(i))
        }
        info.missingPeriods = missing.length
        if (missing.length > 0) {
          issues.push(`指标 ${ind}: 缺失 ${missing.length} 期（${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ' …' : ''}）`)
        }
      }
    }

    // 合理值域（若配置了 continuityStart，仅检查该起点之后的现代样本）
    const range = mc.ranges?.[ind]
    if (range) {
      const scope = mc.continuityStart ? rows.filter((r) => String(r.period) >= (mc.continuityStart as string)) : rows
      const bad = scope.filter(
        (r) =>
          r.value !== null &&
          ((range.min !== undefined && r.value < range.min) || (range.max !== undefined && r.value > range.max)),
      )
      if (bad.length > 0) {
        issues.push(
          `指标 ${ind}: ${bad.length} 个值超出合理区间 [${range.min ?? '-∞'}, ${range.max ?? '+∞'}]（如 ${bad
            .slice(0, 3)
            .map((r) => `${r.period}=${r.value}`)
            .join(', ')}）`,
        )
      }
    }

    // 发布日期（前视风险 + 滞后上限）
    if (mc.publishCheck !== false) {
      const early: string[] = []
      const late: string[] = []
      const noDate = rows.filter((r) => !r.publish_date).length
      for (const r of rows) {
        const end = periodEndDate(String(r.period))
        const pub = normDateCompact(r.publish_date)
        if (!pub || !end) continue
        const lag = dayDiff(end, pub)
        if (lag !== null && lag < 0) early.push(`${r.period}@${pub}`)
        else if (lag !== null && mc.maxPublishLagDays !== undefined && lag > mc.maxPublishLagDays) {
          late.push(`${r.period}@${pub}(滞后${lag}天)`)
        }
      }
      if (early.length > 0) {
        issues.push(`指标 ${ind}: ${early.length} 期发布日期早于数据期结束日（前视风险，如 ${early.slice(0, 3).join(', ')}）`)
      }
      if (late.length > 0) {
        issues.push(`指标 ${ind}: ${late.length} 期发布滞后超过 ${mc.maxPublishLagDays} 天（如 ${late.slice(0, 3).join(', ')}）`)
      }
      if (rows.every((r) => !r.publish_date)) {
        issues.push(`指标 ${ind}: 全部缺少发布日期，无法做 point-in-time 对齐`)
      } else if (noDate > 0) {
        info.noPublishDate = noDate
      }
    }
  }
}

export function validateSource(db: Database.Database, cfg: ValidationConfig, ctx: ValidationContext): ValidationResult {
  const issues: string[] = []
  const summary: Record<string, unknown> = {}
  for (const rc of cfg.raw ?? []) validateRaw(db, rc, issues, summary, ctx.now)
  if (cfg.macro) validateMacro(db, cfg.macro, issues, summary)

  // 与上一次同步对比：行数骤降 / 覆盖回退 / 有效行数减少
  const prev = ctx.prevLog
  const prevWasFull = !prev || prev.run_mode == null || prev.run_mode === 'full'
  if (
    cfg.rowDropCheck !== false &&
    prev &&
    prevWasFull &&
    (ctx.runStatus === 'ok' || ctx.runStatus === 'warn') &&
    ctx.rowCountThisRun > 0
  ) {
    const prevCount = Number(prev.row_count ?? 0)
    if (prevCount >= 50 && ctx.rowCountThisRun < prevCount * 0.5) {
      issues.push(`本次抓取行数 ${ctx.rowCountThisRun} 较上次 ${prevCount} 下降 ${(100 - (ctx.rowCountThisRun / prevCount) * 100).toFixed(0)}%`)
    }
  }
  if (prev && ctx.coverage) {
    if (prev.max_date && ctx.coverage.maxDate && ctx.coverage.maxDate < prev.max_date) {
      issues.push(`覆盖最新日期回退：${prev.max_date} → ${ctx.coverage.maxDate}`)
    }
    if (
      prev.total_rows !== null &&
      prev.total_rows !== undefined &&
      ctx.coverage.totalRows !== null &&
      ctx.coverage.totalRows < prev.total_rows
    ) {
      issues.push(`有效行数下降：${prev.total_rows} → ${ctx.coverage.totalRows}`)
    }
  }

  return { status: issues.length > 0 ? 'warn' : 'ok', issues, summary }
}

export interface SmokeCheck {
  name: string
  sql: string
  /** 结果必须 >= min 且 <= max（缺省不限） */
  min?: number
  max?: number
}

/** 跨表关联冒烟：日期格式统一（YYYYMMDD）后，这些关联的行数不能塌成 0。 */
export const SMOKE_CHECKS: SmokeCheck[] = [
  {
    name: 'ERP 关联：沪深300 估值 × 中债国债 10Y',
    sql: `SELECT COUNT(*) AS n FROM v_index_dailybasic_latest b
           JOIN v_bond_yield_daily y ON y.date = b.trade_date
          WHERE b.ts_code = '000300.SH' AND y.y_10y IS NOT NULL`,
    min: 4000,
  },
  {
    name: '两融 × 市场换手率（流通市值分母）',
    sql: `SELECT COUNT(*) AS n FROM v_margin_sh_sz_daily m
           JOIN v_market_turnover_daily t ON t.trade_date = m.trade_date`,
    min: 3800,
  },
  {
    name: '指数行情 × 指数估值',
    sql: `SELECT COUNT(*) AS n FROM v_index_daily_latest d
           JOIN v_index_dailybasic_latest b ON b.trade_date = d.trade_date AND b.ts_code = d.ts_code`,
    min: 5000,
  },
  {
    name: 'PIT 视图缺 available_date 的比例',
    sql: `SELECT SUM(available_date IS NULL) * 1.0 / COUNT(*) AS n FROM v_macro_pit`,
    max: 0.05,
  },
]

export function runSmokeChecks(db: Database.Database): Array<{ name: string; ok: boolean; value: number | null; detail: string }> {
  return SMOKE_CHECKS.map((c) => {
    try {
      const row = db.prepare(c.sql).get() as { n: number | null } | undefined
      const value = row?.n ?? null
      const ok = value !== null && (c.min === undefined || value >= c.min) && (c.max === undefined || value <= c.max)
      const detail = `${value === null ? '空' : Number(value).toFixed(4)}（要求 ${c.min ?? '-∞'} ~ ${c.max ?? '+∞'}）`
      return { name: c.name, ok, value, detail }
    } catch (e) {
      return { name: c.name, ok: false, value: null, detail: `执行失败: ${e instanceof Error ? e.message : String(e)}` }
    }
  })
}
