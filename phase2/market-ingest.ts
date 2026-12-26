/**
 * 市场温度辅助层（item 26 / A+B 9 项）备料 CSV 入库（只读 data-staging，append-only + revision）：
 * - market-factors/：全A换手率日频、6 指数长历史日线（补上证/中证800及最新日期）；
 * - authoritative-indicators/：破净率日频、沪深300 股息率 ERP 月频、新发偏股基金月频（Tushare 宽口径）、
 *   东财近 3 年精分月频与 Top40（一日售罄事件注记）。
 * 纪律：
 * - 只读 data-staging，不修改；按 manifest.json 的 sha256 与行数校验（存在 manifest 时），哈希不符/行数不符直接报错；
 * - 入库走 scripts/ingest.ts ingestRawRows：相同值跳过、变更追加 revision，不覆盖历史；建表 DDL 见 shared/schema.ts；
 * - 每次导入写 market_import_log 审计（文件、表、行数、写入/未变/修订、sha256、manifest 校验）；
 * - 不改 v1/v2 因子/回测/跟踪账本；仅新增市场温度 raw 表（index_daily 长历史补入既有 raw_index_daily）。
 */
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { ingestRawRows, type Row } from '../scripts/ingest'
import { fmtDateTimeLocal } from '../scripts/util'
import { csvDateCompact, csvNum, parseCsvObjects } from './csv'

export interface MarketImportFileResult {
  file: string
  table: string
  rows: number
  inserted: number
  unchanged: number
  revised: number
  duplicateKeys: number
  sha256: string
  manifestSha256: string | null
  verified: boolean
  /** 文件内同一业务键的重复行数（保留文件靠后一行；避免重跑时逐行比对交替追加 revision） */
  duplicatesDropped: number
}

export interface MarketIngestResult {
  stagingRoot: string
  importedAt: string
  files: MarketImportFileResult[]
  warnings: string[]
}

interface ImportSpec {
  group: 'market-factors' | 'authoritative-indicators'
  file: string
  table: string
  keyCols: string[]
  fields: string[]
  numericCols: string[]
  dateCols?: string[]
  minRows: number
  source: string
}

const SPECS: ImportSpec[] = [
  {
    group: 'market-factors',
    file: 'all_a_turnover_daily_2010_2026.csv',
    table: 'raw_market_turnover',
    keyCols: ['trade_date'],
    fields: [
      'trade_date',
      'sh_a_amount_yi',
      'sh_star_amount_yi',
      'sz_market_amount_yi',
      'total_amount_yi',
      'sh_a_float_mv_yi',
      'sh_star_float_mv_yi',
      'sz_market_float_mv_yi',
      'total_float_mv_yi',
      'total_mv_yi',
      'com_count_total',
      'turnover_float_pct',
      'turnover_total_mv_pct',
      'star_included',
    ],
    numericCols: [
      'sh_a_amount_yi',
      'sh_star_amount_yi',
      'sz_market_amount_yi',
      'total_amount_yi',
      'sh_a_float_mv_yi',
      'sh_star_float_mv_yi',
      'sz_market_float_mv_yi',
      'total_float_mv_yi',
      'total_mv_yi',
      'com_count_total',
      'turnover_float_pct',
      'turnover_total_mv_pct',
      'star_included',
    ],
    dateCols: ['trade_date'],
    minRows: 4000,
    source: 'staging:market-factors:all_a_turnover_daily_2010_2026.csv',
  },
  {
    group: 'market-factors',
    file: 'index_daily_long_history.csv',
    table: 'raw_index_daily',
    keyCols: ['ts_code', 'trade_date'],
    fields: ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
    numericCols: ['open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
    dateCols: ['trade_date'],
    minRows: 34000,
    source: 'staging:market-factors:index_daily_long_history.csv',
  },
  {
    group: 'authoritative-indicators',
    file: 'a_share_below_net_asset_daily_2005_2026.csv',
    table: 'raw_market_below_net_asset',
    keyCols: ['trade_date'],
    fields: ['trade_date', 'below_net_asset', 'total_company', 'below_net_asset_pct', 'close', 'quantile_all_history', 'quantile_recent_10y'],
    numericCols: ['below_net_asset', 'total_company', 'below_net_asset_pct', 'close', 'quantile_all_history', 'quantile_recent_10y'],
    dateCols: ['trade_date'],
    minRows: 5000,
    source: 'staging:authoritative-indicators:a_share_below_net_asset_daily_2005_2026.csv',
  },
  {
    group: 'authoritative-indicators',
    file: 'csi300_dividend_yield_erp_monthly_2010_2026.csv',
    table: 'raw_market_dividend_erp_monthly',
    keyCols: ['month'],
    fields: [
      'month',
      'trade_date',
      'weight_date',
      'dv_w',
      'dv_w_skipnull',
      'dv_mv',
      'w_nonnull',
      'y_gov_10y',
      'erp_dv_w_pct',
      'erp_dv_mv_pct',
    ],
    numericCols: ['dv_w', 'dv_w_skipnull', 'dv_mv', 'w_nonnull', 'y_gov_10y', 'erp_dv_w_pct', 'erp_dv_mv_pct'],
    dateCols: ['trade_date', 'weight_date'],
    minRows: 190,
    source: 'staging:authoritative-indicators:csi300_dividend_yield_erp_monthly_2010_2026.csv',
  },
  {
    group: 'authoritative-indicators',
    file: 'new_fund_monthly_tushare_1998_2026.csv',
    table: 'raw_market_new_fund_monthly',
    keyCols: ['month'],
    fields: [
      'month',
      'n_equity_shareclasses',
      'n_stock',
      'n_mixed',
      'n_with_issue_amount',
      'shares_stock_yi',
      'shares_mixed_yi',
      'shares_equity_yi',
    ],
    numericCols: [
      'n_equity_shareclasses',
      'n_stock',
      'n_mixed',
      'n_with_issue_amount',
      'shares_stock_yi',
      'shares_mixed_yi',
      'shares_equity_yi',
    ],
    minRows: 300,
    source: 'staging:authoritative-indicators:new_fund_monthly_tushare_1998_2026.csv',
  },
  {
    group: 'authoritative-indicators',
    file: 'new_equity_fund_monthly_em_2023_2026.csv',
    table: 'raw_market_new_fund_em_monthly',
    keyCols: ['month'],
    fields: [
      'month',
      'n_equity_funds',
      'n_active',
      'n_index',
      'shares_equity_yi',
      'shares_active_yi',
      'shares_index_yi',
      'n_1day_funds',
      'shares_1day_yi',
      'max_fund_shares_yi',
      'n_missing_shares',
    ],
    numericCols: [
      'n_equity_funds',
      'n_active',
      'n_index',
      'shares_equity_yi',
      'shares_active_yi',
      'shares_index_yi',
      'n_1day_funds',
      'shares_1day_yi',
      'max_fund_shares_yi',
      'n_missing_shares',
    ],
    minRows: 40,
    source: 'staging:authoritative-indicators:new_equity_fund_monthly_em_2023_2026.csv',
  },
  {
    group: 'authoritative-indicators',
    file: 'new_equity_fund_top40_by_shares_em_2023_2026.csv',
    table: 'raw_market_new_fund_em_top',
    keyCols: ['fund_code', 'sub_start'],
    fields: [
      'fund_code',
      'fund_base_name',
      'fund_type',
      'company',
      'sub_start',
      'sub_end',
      'sub_days',
      'is_1day',
      'shares_yi',
      'establish_date',
    ],
    numericCols: ['sub_days', 'is_1day', 'shares_yi'],
    dateCols: ['sub_start', 'sub_end', 'establish_date'],
    minRows: 30,
    source: 'staging:authoritative-indicators:new_equity_fund_top40_by_shares_em_2023_2026.csv',
  },
]

interface ManifestEntry {
  rows?: number
  sha256?: string
}

function loadManifest(group: string, stagingRoot: string): Map<string, ManifestEntry> | null {
  const manifestPath = path.join(stagingRoot, group, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { files?: Array<{ file?: string; rows?: number | string; sha256?: string }> }
    const out = new Map<string, ManifestEntry>()
    for (const f of raw.files ?? []) {
      if (f && typeof f.file === 'string') out.set(f.file, { rows: typeof f.rows === 'number' ? f.rows : undefined, sha256: f.sha256 })
    }
    return out
  } catch (e) {
    throw new Error(`无法解析 manifest.json（${manifestPath}）：${e instanceof Error ? e.message : String(e)}`)
  }
}

function mapRow(spec: ImportSpec, src: Record<string, string>): Row {
  const row: Row = {}
  for (const f of spec.fields) {
    const raw = src[f]
    if (spec.numericCols.includes(f)) row[f] = csvNum(raw)
    else if (spec.dateCols?.includes(f)) row[f] = raw ? csvDateCompact(raw) : null
    else row[f] = raw === undefined || raw === '' ? null : raw
  }
  return row
}

/** 按业务键批内去重：同一键只保留文件中靠后的一行（返回去重后的行与丢弃数） */
export function dedupeRowsByKey<T extends Row>(rows: T[], keyCols: string[]): { rows: T[]; dropped: number } {
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const sig = keyCols.map((k) => String(row[k] ?? '')).join('\u0001')
    byKey.set(sig, row)
  }
  const out = Array.from(byKey.values())
  return { rows: out, dropped: rows.length - out.length }
}

function importOne(
  db: Database.Database,
  stagingRoot: string,
  spec: ImportSpec,
  manifests: Map<string, ManifestEntry> | null,
  now: Date,
  warnings: string[],
): MarketImportFileResult {
  const fullPath = path.join(stagingRoot, spec.group, spec.file)
  if (!fs.existsSync(fullPath)) throw new Error(`缺少备料文件：${fullPath}`)
  const text = fs.readFileSync(fullPath, 'utf8')
  const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex')
  const mf = manifests?.get(spec.file) ?? null
  let verified = false
  if (mf) {
    if (mf.sha256 && mf.sha256 !== sha256) {
      throw new Error(`manifest sha256 不匹配（${spec.file}）：文件 ${sha256.slice(0, 12)}… ≠ manifest ${mf.sha256.slice(0, 12)}…`)
    }
    if (mf.sha256) verified = true
  }
  const rawRows = parseCsvObjects(text)
  if (mf && typeof mf.rows === 'number' && mf.rows !== rawRows.length) {
    throw new Error(`manifest 行数不匹配（${spec.file}）：文件 ${rawRows.length} ≠ manifest ${mf.rows}`)
  }
  const mapped = rawRows.map((r) => mapRow(spec, r))
  const deduped = dedupeRowsByKey(mapped, spec.keyCols)
  const rows = deduped.rows
  const dropped = deduped.dropped
  if (dropped > 0) {
    warnings.push(`${spec.group}/${spec.file}：文件内有 ${dropped} 个重复业务键行，已保留靠后一行并去重（不参与逐行 revision 比对）`)
  }
  if (rows.length < spec.minRows) throw new Error(`${spec.file} 去重后行数 ${rows.length} 少于下限 ${spec.minRows}（疑似截断）`)
  const ingestTime = fmtDateTimeLocal(now)
  const res = ingestRawRows(db, {
    table: spec.table,
    keyCols: spec.keyCols,
    fields: spec.fields,
    rows,
    source: spec.source,
    ingestTime,
    gate: { minRows: spec.minRows },
  })
  const notes = JSON.stringify({
    group: spec.group,
    manifest_rows: mf?.rows ?? null,
    rows_in_file: rawRows.length,
    duplicate_keys_in_file: dropped,
    verified,
    sha256,
    bytes: Buffer.byteLength(text, 'utf8'),
  })
  db.prepare(
    `INSERT INTO market_import_log
      (imported_at, staging_file, target_table, rows, inserted, unchanged, revised, sha256, manifest_sha256, verified, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ingestTime,
    `${spec.group}/${spec.file}`,
    spec.table,
    rows.length,
    res.inserted,
    res.unchanged,
    res.revised,
    sha256,
    mf?.sha256 ?? null,
    verified ? 1 : 0,
    notes,
  )
  return {
    file: `${spec.group}/${spec.file}`,
    table: spec.table,
    rows: rows.length,
    inserted: res.inserted,
    unchanged: res.unchanged,
    revised: res.revised,
    duplicateKeys: res.duplicateKeys,
    sha256,
    manifestSha256: mf?.sha256 ?? null,
    verified,
    duplicatesDropped: dropped,
  }
}

/** 读 data-staging（默认项目根 data-staging）的市场温度备料 CSV 入库（幂等，可重复执行） */
export function ingestMarketStaging(db: Database.Database, stagingRoot: string, now: Date = new Date()): MarketIngestResult {
  const warnings: string[] = []
  const manifests = new Map<string, Map<string, ManifestEntry> | null>()
  for (const spec of SPECS) {
    if (!manifests.has(spec.group)) {
      const m = loadManifest(spec.group, stagingRoot)
      manifests.set(spec.group, m)
      if (!m) warnings.push(`${spec.group}/manifest.json 不存在，${spec.group} 的备料未做 manifest 校验`)
    }
  }
  const files: MarketImportFileResult[] = []
  for (const spec of SPECS) {
    files.push(importOne(db, stagingRoot, spec, manifests.get(spec.group) ?? null, now, warnings))
  }
  return { stagingRoot, importedAt: fmtDateTimeLocal(now), files, warnings }
}
