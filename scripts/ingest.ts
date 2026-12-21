/**
 * 入库层：
 * - raw_<源> 原始表：按代码给定的字段清单建表/加列，append-only（相同值跳过；值变化追加 revision+1，不覆盖历史）；
 *   写入前先过"入库闸门"（行数、空值率、值域、自定义检查），命中则整批不入库并抛 GateError；
 * - macro_raw：低频指标表，append-only vintage（值或发布日变化时追加新 vintage 行）；
 *   发布日不在这里计算，统一由 release.ts 的发布日历解析（估算只升不降、实际优先）；
 * - 覆盖度/最新日期查询（供 sync_log 与校验使用）。
 */
import type Database from 'better-sqlite3'
import type { Coverage, RawTableRef } from './types'
import { approxEqual } from './util'
import { isReleaseUpgrade, releaseSeriesOf, type ReleaseResolver } from './release'

export type Row = Record<string, unknown>

/** 需要按 TEXT 存储的字段（其余按 REAL/NUMERIC） */
const TEXT_FIELD_RE =
  /^(ts_code|trade_date|month|quarter|exchange|exchange_id|cal_date|pretrade_date|date|ts_name|ann_date|publish_date|source_url|title|curve_name|item|unit|period|indicator|vintage|source|ingest_time|.*_code|.*_date|.*_id|.*_name|.*_hint)$/

export function isTextField(name: string): boolean {
  return TEXT_FIELD_RE.test(name)
}

function q(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`
}

export function tableExists(db: Database.Database, table: string): boolean {
  const row = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(table) as
    | { name: string }
    | undefined
  return Boolean(row)
}

export function tableColumns(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${q(table)})`).all() as Array<{ name: string }>
  return rows.map((r) => r.name)
}

/**
 * 动态建表 / 补列。表结构以代码请求的字段清单为准（不用接口返回的 fields，避免上游新增字段改变表结构）；
 * 业务键列 NOT NULL；主键 = 业务键 + revision。
 */
export function ensureRawTable(
  db: Database.Database,
  table: string,
  keyCols: string[],
  fields: string[],
  indexCols?: string[][],
): void {
  for (const f of [...keyCols, ...fields]) {
    if (f === 'source' || f === 'revision' || f === 'ingest_time') {
      throw new Error(`字段名 ${f} 与元数据列冲突（表 ${table}）`)
    }
  }
  if (!tableExists(db, table)) {
    const missing = keyCols.filter((k) => !fields.includes(k))
    if (missing.length) throw new Error(`表 ${table} 的业务键列不在字段清单里：${missing.join(', ')}`)
    const colDefs = fields.map((f) => `${q(f)} ${isTextField(f) ? 'TEXT' : 'REAL'}${keyCols.includes(f) ? ' NOT NULL' : ''}`)
    db.exec(
      `CREATE TABLE ${q(table)} (
      ${colDefs.join(',\n      ')},
      source TEXT NOT NULL,
      revision INTEGER NOT NULL,
      ingest_time TEXT NOT NULL,
      PRIMARY KEY (${[...keyCols, 'revision'].map(q).join(', ')})
    )`,
    )
  } else {
    const existing = new Set(tableColumns(db, table))
    for (const f of fields) {
      if (!existing.has(f)) {
        db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(f)} ${isTextField(f) ? 'TEXT' : 'REAL'}`)
        existing.add(f)
      }
    }
    for (const meta of ['source', 'revision', 'ingest_time']) {
      if (!existing.has(meta)) {
        db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(meta)} ${meta === 'revision' ? 'INTEGER' : 'TEXT'}`)
      }
    }
  }
  for (const cols of indexCols ?? []) {
    const idxName = `idx_${table}_${cols.join('_')}`
    db.exec(`CREATE INDEX IF NOT EXISTS ${q(idxName)} ON ${q(table)} (${cols.map(q).join(', ')})`)
  }
}

function keySig(row: Row, keyCols: string[]): string {
  return keyCols.map((k) => String(row[k] ?? '')).join('\u0001')
}

function bindValue(v: unknown): unknown {
  if (v === undefined || v === null) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v ? 1 : 0
  return v
}

export interface RawGate {
  /** 整批最少行数 */
  minRows?: number
  /** 列 → 允许的最大空值率（按整批行统计，0~1） */
  maxNullRate?: Record<string, number>
  /** 值域规则（按整批行统计；空值不计违规） */
  ranges?: Array<{ col: string; min?: number; max?: number; label?: string }>
  /** 自定义检查：返回违规说明，空数组表示通过 */
  check?: (ctx: { rows: Row[]; toInsert: Row[]; db: Database.Database }) => string[]
  /** 空值率与值域只统计满足条件的行（如宏观接口只看 2010 年以后的现代样本；minRows 仍按整批算） */
  filter?: (row: Row) => boolean
}

/** 入库闸门拒绝：整批没有写入任何行，由同步入口记为 failed */
export class GateError extends Error {
  readonly table: string
  readonly violations: string[]
  constructor(table: string, violations: string[]) {
    super(`入库闸门拒绝 ${table}：${violations.join('；')}`)
    this.name = 'GateError'
    this.table = table
    this.violations = violations
  }
}

export interface RawIngestSpec {
  table: string
  keyCols: string[]
  /** 入库字段（不含 source / revision / ingest_time）。业务键列必须在其内。 */
  fields: string[]
  rows: Row[]
  source: string
  ingestTime: string
  indexCols?: string[][]
  /** 不参与"是否变化"比对的列（如会随附件重新上传而改变的 source_url）。它们仍会写进新行。 */
  skipCompare?: string[]
  gate?: RawGate
}

export interface RawIngestResult {
  fetched: number
  inserted: number
  unchanged: number
  revised: number
  /** 同一批里重复出现的业务键数（后者会成为前者的新 revision） */
  duplicateKeys: number
}

interface PlannedRow {
  row: Row
  revision: number
  prev: Row | null
}

export interface RawPlan {
  toInsert: PlannedRow[]
  unchanged: number
  duplicateKeys: number
}

/** 只计算不写入：本批会有哪些行入库（新键 revision=1；与最新 revision 不同则 revision+1） */
export function planRawRows(db: Database.Database, spec: RawIngestSpec): RawPlan {
  const { table, keyCols, fields, rows } = spec
  const plan: RawPlan = { toInsert: [], unchanged: 0, duplicateKeys: 0 }
  if (fields.length === 0 || keyCols.length === 0) throw new Error(`ingestRawRows: ${table} 缺少字段或主键定义`)
  if (rows.length === 0) return plan

  // 加载本批涉及的已有最新 revision 行（按第一主键查询，走主键自带索引）
  const existing = new Map<string, Row>()
  const fromBatch = new Set<string>()
  const firstKey = keyCols[0]
  const distinctFirst = Array.from(new Set(rows.map((r) => String(r[firstKey] ?? ''))))
  const selStmt = db.prepare(`SELECT * FROM ${q(table)} WHERE ${q(firstKey)} = ?`)
  for (const kv of distinctFirst) {
    const prevRows = selStmt.all(kv) as Row[]
    for (const pr of prevRows) {
      const sid = keySig(pr, keyCols)
      const cur = existing.get(sid)
      if (!cur || Number(pr.revision) > Number(cur.revision)) existing.set(sid, pr)
    }
  }

  const compare = spec.skipCompare?.length ? fields.filter((f) => !spec.skipCompare!.includes(f)) : fields
  for (const row of rows) {
    const sid = keySig(row, keyCols)
    const prev = existing.get(sid)
    if (!prev) {
      plan.toInsert.push({ row, revision: 1, prev: null })
      existing.set(sid, { ...row, revision: 1 })
      fromBatch.add(sid)
      continue
    }
    if (fromBatch.has(sid)) plan.duplicateKeys++
    const same = compare.every((f) => approxEqual(row[f], prev[f]))
    if (same) {
      plan.unchanged++
      continue
    }
    const nextRevision = Number(prev.revision) + 1
    plan.toInsert.push({ row, revision: nextRevision, prev })
    existing.set(sid, { ...row, revision: nextRevision })
    fromBatch.add(sid)
  }
  return plan
}

/** 评估入库闸门，返回违规说明（空数组 = 通过）。空批不检查。 */
export function evaluateGate(db: Database.Database, spec: RawIngestSpec, plan: RawPlan): string[] {
  const gate = spec.gate
  const rows = spec.rows
  if (!gate || rows.length === 0) return []
  const out: string[] = []
  if (gate.minRows !== undefined && rows.length < gate.minRows) {
    out.push(`行数 ${rows.length} 少于下限 ${gate.minRows}`)
  }
  const sample = gate.filter ? rows.filter(gate.filter) : rows
  if (sample.length === 0) return out
  for (const [col, maxRate] of Object.entries(gate.maxNullRate ?? {})) {
    let nulls = 0
    for (const r of sample) if (r[col] === null || r[col] === undefined) nulls++
    const rate = nulls / sample.length
    if (rate > maxRate + 1e-9) out.push(`${col} 空值率 ${(rate * 100).toFixed(1)}% 超过上限 ${(maxRate * 100).toFixed(1)}%`)
  }
  for (const rule of gate.ranges ?? []) {
    let bad = 0
    for (const r of sample) {
      const v = typeof r[rule.col] === 'number' ? (r[rule.col] as number) : null
      if (v !== null && ((rule.min !== undefined && v < rule.min) || (rule.max !== undefined && v > rule.max))) bad++
    }
    if (bad > 0) {
      out.push(`${rule.label ?? rule.col} 有 ${bad}/${sample.length} 行超出合理区间 [${rule.min ?? '-∞'}, ${rule.max ?? '+∞'}]`)
    }
  }
  if (gate.check) out.push(...gate.check({ rows, toInsert: plan.toInsert.map((t) => t.row), db }))
  return out
}

/**
 * append-only 写入 raw 表（单个事务）：
 * - 业务键首次出现 → revision=1；
 * - 与最新 revision 的字段值完全一致 → 跳过（幂等）；
 * - 有任意字段不同 → 追加 revision+1（保留历史，不覆盖）；
 * - 闸门不通过 → 抛 GateError，整批（含建表）回滚。
 */
export function ingestRawRows(db: Database.Database, spec: RawIngestSpec): RawIngestResult {
  const { table, fields, rows, source, ingestTime } = spec
  const result: RawIngestResult = { fetched: rows.length, inserted: 0, unchanged: 0, revised: 0, duplicateKeys: 0 }
  const tx = db.transaction(() => {
    ensureRawTable(db, table, spec.keyCols, fields, spec.indexCols)
    const plan = planRawRows(db, spec)
    const violations = evaluateGate(db, spec, plan)
    if (violations.length) throw new GateError(table, violations)
    result.unchanged = plan.unchanged
    result.duplicateKeys = plan.duplicateKeys
    if (plan.toInsert.length === 0) return
    const insertCols = [...fields, 'source', 'revision', 'ingest_time']
    const insert = db.prepare(
      `INSERT INTO ${q(table)} (${insertCols.map(q).join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
    )
    for (const p of plan.toInsert) {
      insert.run(...fields.map((f) => bindValue(p.row[f])), source, p.revision, ingestTime)
      result.inserted++
      if (p.prev) result.revised++
    }
  })
  tx()
  return result
}

export interface MacroPoint {
  indicator: string
  period: string
  value: number | null | undefined
  unit: string
  freq: 'M' | 'Q' | 'D'
  source: string
  sourceUrl?: string | null
  /** 口径标记（可空）：如社融首次发布口径 / 现行口径 */
  caliber?: string | null
}

export interface MacroIngestResult {
  inserted: number
  unchanged: number
  revised: number
  /** 同一次运行里同一 (indicator, period) 再次出现：后者替换前者（同一 vintage） */
  replaced: number
  skippedNull: number
  /** 指标没有登记发布日规则，未入库 */
  skippedNoRule: number
  /** 解析不出发布日，未入库 */
  skippedNoDate: number
}

/** macro_raw append-only vintage 写入。发布日取自发布日历（估算只升不降、实际优先）。 */
export function ingestMacroPoints(
  db: Database.Database,
  points: MacroPoint[],
  vintage: string,
  ingestTime: string,
  resolver: ReleaseResolver,
): MacroIngestResult {
  const res: MacroIngestResult = {
    inserted: 0,
    unchanged: 0,
    revised: 0,
    replaced: 0,
    skippedNull: 0,
    skippedNoRule: 0,
    skippedNoDate: 0,
  }
  const selLatest = db.prepare(
    `SELECT value, unit, freq, publish_date, publish_date_est, vintage, caliber FROM macro_raw
     WHERE indicator = ? AND period = ? ORDER BY vintage DESC LIMIT 1`,
  )
  const ins = db.prepare(
    `INSERT OR REPLACE INTO macro_raw
      (indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, source_url, ingest_time, caliber)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const tx = db.transaction(() => {
    for (const p of points) {
      if (p.value === null || p.value === undefined || !Number.isFinite(Number(p.value))) {
        res.skippedNull++
        continue
      }
      const series = releaseSeriesOf(p.indicator)
      if (!series) {
        res.skippedNoRule++
        continue
      }
      const resolved = resolver.resolve(series, p.period)
      if (!resolved.publishDate) {
        res.skippedNoDate++
        continue
      }
      const value = Number(p.value)
      const est = resolved.isEst ? 1 : 0
      const latest = selLatest.get(p.indicator, p.period) as
        | { value: number | null; unit: string | null; freq: string; publish_date: string | null; publish_date_est: number; vintage: string; caliber: string | null }
        | undefined
      const caliber = p.caliber ?? null
      if (
        latest &&
        approxEqual(latest.value, value) &&
        latest.unit === p.unit &&
        latest.freq === p.freq &&
        String(latest.publish_date ?? '') === resolved.publishDate &&
        Number(latest.publish_date_est) === est &&
        (latest.caliber ?? null) === caliber
      ) {
        res.unchanged++
        continue
      }
      ins.run(p.indicator, p.period, value, p.unit, p.freq, resolved.publishDate, est, vintage, p.source, p.sourceUrl ?? null, ingestTime, caliber)
      if (!latest) res.inserted++
      else if (latest.vintage === vintage) res.replaced++
      else res.revised++
    }
  })
  tx()
  return res
}

/**
 * 发布日历更新后，把 macro_raw 里发布日可以"升级"的期补成新 vintage（值不变，只变发布日与估算标记）。
 * 估算只升不降、实际优先：已有的实际日不会被估算日覆盖，日期不会回退。
 */
export function refreshMacroPublishDates(
  db: Database.Database,
  vintage: string,
  ingestTime: string,
  resolver: ReleaseResolver,
): { checked: number; upgraded: number } {
  const rows = db
    .prepare(
      `SELECT indicator, period, value, unit, freq, publish_date, publish_date_est, source, source_url, caliber
       FROM v_macro_latest`,
    )
    .all() as Array<{
    indicator: string
    period: string
    value: number | null
    unit: string | null
    freq: string
    publish_date: string | null
    publish_date_est: number
    source: string
    source_url: string | null
    caliber: string | null
  }>
  const ins = db.prepare(
    `INSERT INTO macro_raw
      (indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, source_url, ingest_time, caliber)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  let checked = 0
  let upgraded = 0
  const tx = db.transaction(() => {
    for (const r of rows) {
      const series = releaseSeriesOf(r.indicator)
      if (!series) continue
      checked++
      const resolved = resolver.resolve(series, r.period)
      if (!resolved.publishDate) continue
      if (resolved.publishDate === String(r.publish_date ?? '') && (resolved.isEst ? 1 : 0) === Number(r.publish_date_est)) continue
      if (!isReleaseUpgrade({ publishDate: r.publish_date, isEst: Number(r.publish_date_est) === 1 }, resolved)) continue
      ins.run(
        r.indicator,
        r.period,
        r.value,
        r.unit,
        r.freq,
        resolved.publishDate,
        resolved.isEst ? 1 : 0,
        vintage,
        r.source,
        r.source_url,
        ingestTime,
        r.caliber ?? null,
      )
      upgraded++
    }
  })
  tx()
  return { checked, upgraded }
}

export function latestDateInTable(
  db: Database.Database,
  table: string,
  dateCol: string,
  where?: { sql: string; params?: unknown[] },
): string | null {
  if (!tableExists(db, table)) return null
  const cols = tableColumns(db, table)
  if (!cols.includes(dateCol)) return null
  try {
    const sql = `SELECT MAX(${q(dateCol)}) AS m FROM ${q(table)}${where ? ` WHERE ${where.sql}` : ''}`
    const row = db.prepare(sql).get(...(where?.params ?? [])) as { m: string | null } | undefined
    return row?.m ?? null
  } catch {
    return null
  }
}

/** 统计 raw 表当前有效主键行数与数据日期覆盖范围（按全部 revision 取 min/max，业务键去重计数） */
export function rawCoverage(db: Database.Database, ref: RawTableRef): Coverage {
  const empty: Coverage = { minDate: null, maxDate: null, totalRows: null, lastDate: null }
  if (!tableExists(db, ref.table)) return empty
  const cols = tableColumns(db, ref.table)
  if (!cols.includes(ref.dateCol)) return empty
  const minmax = db
    .prepare(`SELECT MIN(${q(ref.dateCol)}) AS mn, MAX(${q(ref.dateCol)}) AS mx FROM ${q(ref.table)}`)
    .get() as { mn: string | null; mx: string | null }
  let totalRows: number
  if (ref.keyCols.length > 0 && ref.keyCols.every((k) => cols.includes(k))) {
    const pk = ref.keyCols.map(q).join(', ')
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${q(ref.table)} GROUP BY ${pk})`)
      .get() as { n: number }
    totalRows = row.n
  } else {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${q(ref.table)}`).get() as { n: number }
    totalRows = row.n
  }
  return { minDate: minmax.mn ?? null, maxDate: minmax.mx ?? null, totalRows, lastDate: minmax.mx ?? null }
}
