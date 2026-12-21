/**
 * SQLite 数据库初始化（纯 better-sqlite3，不依赖 electron，可被同步脚本复用）。
 * - 新表由 DDL_STATEMENTS 的 CREATE TABLE IF NOT EXISTS 建成当前结构；
 * - 已有库按 PRAGMA user_version 顺序执行 MIGRATIONS（加列、改业务键、日期格式统一），每个迁移一个事务；
 * - 视图每次打开都 DROP + CREATE；
 * - 静态元数据随代码同步进库。
 * 数据库文件由调用方决定：Electron 开发态用 <项目根>/data/macro.db，打包后用 userData；
 * 同步脚本默认同样写 <项目根>/data/macro.db，可用环境变量 MACRO_DB_PATH 覆盖。
 */
import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import {
  COLUMN_META_REGISTRY,
  DDL_STATEMENTS,
  DB_USER_VERSION,
  FACTOR_REGISTRY,
  INDICATOR_REGISTRY,
  RAW_NBS_PROFIT_DDL,
  SCHEMA_VERSION,
  SERIES_META_REGISTRY,
  SOURCE_REGISTRY,
  VIEW_DEFINITIONS,
} from '../shared/schema'

export function openDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
  initSchema(db)
  return db
}

function q(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`
}

export function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`)
    .get(table) as { name: string } | undefined
  return Boolean(row)
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${q(table)})`).all() as Array<{ name: string }>).map((r) => r.name)
}

function addColumnIfMissing(db: Database.Database, table: string, col: string, type: string): void {
  if (tableExists(db, table) && !columnNames(db, table).includes(col)) {
    db.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(col)} ${type}`)
  }
}

function tableSql(db: Database.Database, table: string): string | null {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
    | { sql: string | null }
    | undefined
  return row?.sql ?? null
}

/** 日型日期统一成 YYYYMMDD（'YYYY-MM-DD' → 'YYYYMMDD'）。转换后长度变化，所以重复执行无副作用。 */
function compactColumn(db: Database.Database, table: string, col: string, dayLength: number): void {
  if (!tableExists(db, table) || !columnNames(db, table).includes(col)) return
  // 旧库里是 'YYYY-MM-DD'（10 位）或 'YYYY-MM'（7 位）；转换后长度分别变成 8 和 6，所以条件天然幂等
  db.prepare(
    `UPDATE ${q(table)} SET ${q(col)} = replace(${q(col)}, '-', '') WHERE length(${q(col)}) = ? AND ${q(col)} LIKE '__%-__%'`,
  ).run(dayLength)
}

function unifyDateFormats(db: Database.Database): void {
  compactColumn(db, 'raw_bond_china_yield', 'date', 10)
  compactColumn(db, 'raw_pbc_afre_stock', 'publish_date', 10)
  compactColumn(db, 'raw_pbc_afre_flow', 'publish_date', 10)
  compactColumn(db, 'macro_raw', 'publish_date', 10)
  // macro_raw.period：月频 YYYY-MM 是约定的 period 格式，不动；不定期（freq='D'）由 YYYY-MM-DD 改为 YYYYMMDD
  if (tableExists(db, 'macro_raw') && columnNames(db, 'macro_raw').includes('freq')) {
    db.prepare(`UPDATE macro_raw SET period = replace(period, '-', '') WHERE freq = 'D' AND length(period) = 10`).run()
  }
  // 月频源的 last_date / min_date / max_date 用 'YYYY-MM'（与 macro_raw.period 一致），不做转换
  for (const col of ['last_date', 'min_date', 'max_date', 'fetched_max_date']) {
    compactColumn(db, 'sync_log', col, 10)
  }
}

/** sync_log 里被误压成 'YYYYMM' 的月份恢复成约定的 'YYYY-MM'（6 位只可能是月份，日型日期是 8 位） */
function restoreMonthFormat(db: Database.Database): void {
  if (!tableExists(db, 'sync_log')) return
  for (const col of ['last_date', 'min_date', 'max_date', 'fetched_max_date']) {
    if (!columnNames(db, 'sync_log').includes(col)) continue
    db.prepare(
      `UPDATE sync_log SET ${q(col)} = substr(${q(col)}, 1, 4) || '-' || substr(${q(col)}, 5, 2)
        WHERE ${q(col)} GLOB '[12][0-9][0-9][0-9][0-1][0-9]' AND length(${q(col)}) = 6
          AND CAST(substr(${q(col)}, 5, 2) AS INTEGER) BETWEEN 1 AND 12`,
    ).run()
  }
}

/** 旧表以 (period, publish_date) 做业务键：发布日一修正就留下幽灵键。改名为 _v0 留档，重建。 */
function rebuildNbsProfitIfOldKey(db: Database.Database): boolean {
  const sql = tableSql(db, 'raw_nbs_industrial_profit')
  if (!sql) return false
  if (!/PRIMARY\s+KEY\s*\(\s*period\s*,\s*publish_date\s*,\s*revision\s*\)/i.test(sql)) return false
  db.exec(`DROP TABLE IF EXISTS raw_nbs_industrial_profit_v0`)
  db.exec(`ALTER TABLE raw_nbs_industrial_profit RENAME TO raw_nbs_industrial_profit_v0`)
  db.exec(RAW_NBS_PROFIT_DDL)
  return true
}

/** 过渡结构 (period, source_url, revision) → (period, revision)：文章 URL 与发布日一样是派生属性，不进业务键。 */
function rebuildNbsProfitIfUrlKey(db: Database.Database): boolean {
  const sql = tableSql(db, 'raw_nbs_industrial_profit')
  if (!sql || !/PRIMARY\s+KEY\s*\(\s*period\s*,\s*source_url\s*,\s*revision\s*\)/i.test(sql)) return false
  const cols = columnNames(db, 'raw_nbs_industrial_profit')
  const others = cols.filter((c) => c !== 'period' && c !== 'revision')
  db.exec(`DROP TABLE IF EXISTS raw_nbs_industrial_profit__rebuild`)
  db.exec(RAW_NBS_PROFIT_DDL.replace(/raw_nbs_industrial_profit/g, 'raw_nbs_industrial_profit__rebuild'))
  // SQLite 的 min/max 聚合约定：同一期若有多篇文章，未聚合的列取自 revision 最大的那一行
  db.exec(
    `INSERT INTO raw_nbs_industrial_profit__rebuild (${['period', 'revision', ...others].map(q).join(', ')})
       SELECT period, MAX(revision) AS revision, ${others.map(q).join(', ')}
       FROM raw_nbs_industrial_profit GROUP BY period`,
  )
  db.exec(`DROP TABLE raw_nbs_industrial_profit`)
  db.exec(`ALTER TABLE raw_nbs_industrial_profit__rebuild RENAME TO raw_nbs_industrial_profit`)
  return true
}

interface Migration {
  version: number
  name: string
  up: (db: Database.Database) => void
}

/** 顺序迁移：只往前加，不要改已发布的迁移。 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'A 组：sync_log 增列、发布日历与补抓队列表、利润表业务键、日期统一 YYYYMMDD',
    up: (db) => {
      addColumnIfMissing(db, 'sync_log', 'run_mode', 'TEXT')
      addColumnIfMissing(db, 'sync_log', 'fetched_max_date', 'TEXT')
      addColumnIfMissing(db, 'indicator_meta', 'release_series', 'TEXT')
      addColumnIfMissing(db, 'indicator_meta', 'caliber_breaks', 'TEXT')
      // release_calendar / sync_gap / column_meta / series_meta / raw_archive 是新表，已由 DDL 建好
      rebuildNbsProfitIfOldKey(db)
      unifyDateFormats(db)
    },
  },
  {
    version: 2,
    name: 'sync_log 月份格式：恢复月频源的 YYYY-MM（迁移 1 曾把它压成 YYYYMM）',
    up: (db) => {
      restoreMonthFormat(db)
    },
  },
  {
    version: 3,
    name: '利润表业务键改为 period：文章 URL 与发布日都是派生属性，不进键',
    up: (db) => {
      rebuildNbsProfitIfUrlKey(db)
    },
  },
  {
    version: 4,
    name: 'macro_raw 增 caliber 口径标记列（社融首次发布口径 / 现行口径、Tushare 口径断点）',
    up: (db) => {
      addColumnIfMissing(db, 'macro_raw', 'caliber', 'TEXT')
    },
  },
]

function migrate(db: Database.Database): void {
  let current = Number(db.pragma('user_version', { simple: true })) || 0
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    db.transaction(() => {
      m.up(db)
      db.pragma(`user_version = ${m.version}`)
    })()
    current = m.version
  }
  if (current !== DB_USER_VERSION) {
    throw new Error(`数据库结构版本异常：user_version=${current}，代码期望 ${DB_USER_VERSION}`)
  }
}

export function initSchema(db: Database.Database): void {
  const tx = db.transaction(() => {
    // 先删视图再迁移：迁移里的 ALTER TABLE … RENAME 会校验整库 schema，
    // 视图若引用尚未建出来的动态表（新库里还没同步过的源）会让改名失败。视图每次都会重建，删掉无损。
    for (const v of VIEW_DEFINITIONS) db.exec(`DROP VIEW IF EXISTS ${q(v.name)}`)
    for (const stmt of DDL_STATEMENTS) db.exec(stmt)
    migrate(db)
    for (const v of VIEW_DEFINITIONS) db.exec(v.sql)
    seedMeta(db)
    db.prepare(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)`).run(SCHEMA_VERSION)
    db.prepare(
      `INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('db_user_version', ?)`,
    ).run(String(DB_USER_VERSION))
    db.prepare(
      `INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('initialized_at', COALESCE((SELECT value FROM schema_meta WHERE key='initialized_at'), ?))`,
    ).run(new Date().toISOString())
  })
  tx()
}

/** 静态元数据（数据源 / 指标 / 因子 / 列单位 / 序列）随代码同步进库，便于查询与 UI 展示 */
export function seedMeta(db: Database.Database): void {
  const upsertSource = db.prepare(`
    INSERT INTO source_meta (source, name_zh, provider, freq, raw_table, description, sort_order)
    VALUES (@key, @nameZh, @provider, @freq, @rawTable, @description, @sortOrder)
    ON CONFLICT(source) DO UPDATE SET
      name_zh = excluded.name_zh, provider = excluded.provider, freq = excluded.freq,
      raw_table = excluded.raw_table, description = excluded.description, sort_order = excluded.sort_order
  `)
  for (const s of SOURCE_REGISTRY) upsertSource.run(s)

  const upsertIndicator = db.prepare(`
    INSERT INTO indicator_meta (indicator, name_zh, unit, freq, source, category, direction_hint, publish_rule, notes, sort_order, release_series, caliber_breaks)
    VALUES (@indicator, @nameZh, @unit, @freq, @source, @category, @directionHint, @publishRule, @notes, @sortOrder, @releaseSeries, @caliberBreaks)
    ON CONFLICT(indicator) DO UPDATE SET
      name_zh = excluded.name_zh, unit = excluded.unit, freq = excluded.freq, source = excluded.source,
      category = excluded.category, direction_hint = excluded.direction_hint,
      publish_rule = excluded.publish_rule, notes = excluded.notes, sort_order = excluded.sort_order,
      release_series = excluded.release_series, caliber_breaks = excluded.caliber_breaks
  `)
  for (const i of INDICATOR_REGISTRY) upsertIndicator.run({ caliberBreaks: null, ...i })

  // factor_meta：status 由后续阶段写入，seed 时不覆盖已有 status
  const upsertFactor = db.prepare(`
    INSERT INTO factor_meta (factor_name, name_zh, category, source_indicators, direction, status, calc_note, sort_order)
    VALUES (@factorName, @nameZh, @category, @sourceIndicators, @direction, @status, @calcNote, @sortOrder)
    ON CONFLICT(factor_name) DO UPDATE SET
      name_zh = excluded.name_zh, category = excluded.category,
      source_indicators = excluded.source_indicators, direction = excluded.direction,
      calc_note = excluded.calc_note, sort_order = excluded.sort_order
  `)
  for (const f of FACTOR_REGISTRY) upsertFactor.run(f)

  const upsertColumn = db.prepare(`
    INSERT INTO column_meta (table_name, column_name, unit, canonical_unit, multiplier, note)
    VALUES (@tableName, @columnName, @unit, @canonicalUnit, @multiplier, @note)
    ON CONFLICT(table_name, column_name) DO UPDATE SET
      unit = excluded.unit, canonical_unit = excluded.canonical_unit,
      multiplier = excluded.multiplier, note = excluded.note
  `)
  for (const c of COLUMN_META_REGISTRY) upsertColumn.run(c)

  const upsertSeries = db.prepare(`
    INSERT INTO series_meta (dataset, series_key, role, valid_from, valid_to, is_stable, note)
    VALUES (@dataset, @seriesKey, @role, @validFrom, @validTo, @isStable, @note)
    ON CONFLICT(dataset, series_key) DO UPDATE SET
      role = excluded.role, valid_from = excluded.valid_from, valid_to = excluded.valid_to,
      is_stable = excluded.is_stable, note = excluded.note
  `)
  // SQLite 不能绑定布尔值：is_stable 用 1/0
  for (const s of SERIES_META_REGISTRY) upsertSeries.run({ ...s, isStable: s.isStable ? 1 : 0 })
}
