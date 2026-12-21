/**
 * ETF 全收益数据与现金腿（factor-spec-v1 §6.1）：
 * - Tushare fund_daily（close/open）+ fund_adj（复权因子）+ fund_basic（上市日 list_date）→ 新 raw 表 raw_fund_daily / raw_fund_adj / raw_fund_basic；
 * - ETF 全收益日收益 r = close(t)×adj(t) ÷ (close(t−1)×adj(t−1)) − 1；
 * - 上市之前用沪深 300 价格指数（000300.SH）的日收益 + 固定股息率（默认 2%/年，按 244 个交易日计提；敏感性 0、3%）；
 * - 现金腿：v_bond_yield_daily 的 y_1y（取不晚于当日的最近一条）按自然日计提，年化 ÷ 365。
 */
import type Database from 'better-sqlite3'
import { ingestRawRows } from '../scripts/ingest'
import { TushareClient, minMaxOf, rowsFrom } from '../scripts/tushare'
import { calendarDayDiff, lastLE } from './calendar'
import { TRADING_DAYS_PER_YEAR } from './spec'

export const ETF_CODES = ['510300.SH', '510050.SH', '510880.SH']
export const MAIN_ETF = '510300.SH'
const INDEX_CODE = '000300.SH'

export const FUND_BASIC_FIELDS = ['ts_code', 'name', 'list_date', 'benchmark', 'fund_type', 'invest_type', 'status']
export const FUND_DAILY_FIELDS = ['ts_code', 'trade_date', 'pre_close', 'open', 'high', 'low', 'close', 'change', 'pct_chg', 'vol', 'amount']
export const FUND_ADJ_FIELDS = ['ts_code', 'trade_date', 'adj_factor']

/** 表结构由代码字段清单决定（与 ingestRawRows 的 append-only 列约定一致） */
export function ensureFundTables(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS raw_fund_basic (
    ts_code TEXT NOT NULL, name TEXT, list_date TEXT, benchmark TEXT, fund_type TEXT, invest_type TEXT, status TEXT,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (ts_code, revision))`)
  db.exec(`CREATE TABLE IF NOT EXISTS raw_fund_daily (
    ts_code TEXT NOT NULL, trade_date TEXT NOT NULL, pre_close REAL, open REAL, high REAL, low REAL, close REAL, change REAL, pct_chg REAL, vol REAL, amount REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (ts_code, trade_date, revision))`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_fund_daily_trade_date ON raw_fund_daily (trade_date)`)
  db.exec(`CREATE TABLE IF NOT EXISTS raw_fund_adj (
    ts_code TEXT NOT NULL, trade_date TEXT NOT NULL, adj_factor REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (ts_code, trade_date, revision))`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_fund_adj_trade_date ON raw_fund_adj (trade_date)`)
}

export interface EtfFetchSummary {
  source: string
  rows: number
  inserted: number
  minDate: string | null
  maxDate: string | null
  revised: number
}

/** 抓取三只 ETF 的 fund_basic / fund_daily / fund_adj 入库（全量拉取 + append-only 修订比对，可重复运行） */
export async function fetchEtfData(
  db: Database.Database,
  opts: { token: string; log?: (m: string) => void; now?: Date; minIntervalMs?: number },
): Promise<EtfFetchSummary[]> {
  ensureFundTables(db)
  const log = opts.log ?? (() => undefined)
  const now = opts.now ?? new Date()
  const ingestTime = now.toISOString()
  const client = new TushareClient({ token: opts.token, minIntervalMs: opts.minIntervalMs ?? 220, log: (m) => log(`[fund] ${m}`) })
  const out: EtfFetchSummary[] = []

  // fund_basic：按 ts_code 逐个查（ts_code 列表参数实测返回 0 行）
  const basicFields = FUND_BASIC_FIELDS
  const basicRows: Array<Record<string, unknown>> = []
  for (const code of ETF_CODES) {
    const r = await client.request('fund_basic', { ts_code: code }, basicFields.join(','))
    basicRows.push(...rowsFrom(r.fields.length ? r.fields : basicFields, r.items))
  }
  if (basicRows.length === 0) throw new Error('fund_basic 没有返回三只 ETF 的基本信息（接口改版或无权限）')
  const bIng = ingestRawRows(db, {
    table: 'raw_fund_basic', keyCols: ['ts_code'], fields: basicFields, rows: basicRows, source: 'tushare:fund_basic', ingestTime,
  })
  out.push({ source: 'fund_basic', rows: basicRows.length, inserted: bIng.inserted, minDate: null, maxDate: null, revised: bIng.revised })

  for (const code of ETF_CODES) {
    // fund_daily：单次上限约 5000 行（510050/510880 全历史超过），按 limit+offset 翻页
    const d = await client.requestAll('fund_daily', { ts_code: code }, FUND_DAILY_FIELDS.join(','), 4000, { maxPages: 8 })
    const dRows = rowsFrom(d.fields.length ? d.fields : FUND_DAILY_FIELDS, d.items)
    const dIng = ingestRawRows(db, {
      table: 'raw_fund_daily', keyCols: ['ts_code', 'trade_date'], fields: FUND_DAILY_FIELDS, rows: dRows, source: 'tushare:fund_daily', ingestTime,
    })
    const dmm = minMaxOf(dRows, 'trade_date')
    out.push({ source: `fund_daily:${code}`, rows: dRows.length, inserted: dIng.inserted, minDate: dmm.min, maxDate: dmm.max, revised: dIng.revised })

    // fund_adj：单次上限约 2600 行，同样翻页
    const a = await client.requestAll('fund_adj', { ts_code: code }, FUND_ADJ_FIELDS.join(','), 1500, { maxPages: 8 })
    const aRows = rowsFrom(a.fields.length ? a.fields : FUND_ADJ_FIELDS, a.items)
    const aIng = ingestRawRows(db, {
      table: 'raw_fund_adj', keyCols: ['ts_code', 'trade_date'], fields: FUND_ADJ_FIELDS, rows: aRows, source: 'tushare:fund_adj', ingestTime,
    })
    const amm = minMaxOf(aRows, 'trade_date')
    out.push({ source: `fund_adj:${code}`, rows: aRows.length, inserted: aIng.inserted, minDate: amm.min, maxDate: amm.max, revised: aIng.revised })
  }
  return out
}

export interface FundData {
  listDates: Record<string, string>
  daily: Record<string, { dates: string[]; open: Array<number | null>; close: Array<number | null> }>
  adj: Record<string, { dates: string[]; adj: number[] }>
}

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name))
}

export function loadFundData(db: Database.Database): FundData {
  const listDates: Record<string, string> = {}
  const daily: FundData['daily'] = {}
  const adj: FundData['adj'] = {}
  if (!hasTable(db, 'raw_fund_basic')) return { listDates, daily, adj }
  for (const r of db.prepare(
    `SELECT ts_code, list_date FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code ORDER BY revision DESC) rn FROM raw_fund_basic r) WHERE rn = 1`,
  ).all() as Array<{ ts_code: string; list_date: string | null }>) {
    if (r.list_date) listDates[r.ts_code] = String(r.list_date).replace(/-/g, '')
  }
  for (const r of db.prepare(
    `SELECT ts_code, trade_date, open, close FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) rn FROM raw_fund_daily r) WHERE rn = 1
     ORDER BY ts_code, trade_date`,
  ).all() as Array<{ ts_code: string; trade_date: string; open: number | null; close: number | null }>) {
    const d = (daily[r.ts_code] ??= { dates: [], open: [], close: [] })
    d.dates.push(String(r.trade_date))
    d.open.push(r.open === null || r.open === undefined ? null : Number(r.open))
    d.close.push(r.close === null || r.close === undefined ? null : Number(r.close))
  }
  for (const r of db.prepare(
    `SELECT ts_code, trade_date, adj_factor FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) rn FROM raw_fund_adj r) WHERE rn = 1
     ORDER BY ts_code, trade_date`,
  ).all() as Array<{ ts_code: string; trade_date: string; adj_factor: number }>) {
    const a = (adj[r.ts_code] ??= { dates: [], adj: [] })
    a.dates.push(String(r.trade_date))
    a.adj.push(Number(r.adj_factor))
  }
  return { listDates, daily, adj }
}

export interface AssetSeries {
  tsCode: string
  /** 与 days 对齐：ret[k] 为第 k 个交易日的收盘→收盘全收益（上市前为沪深 300 价格指数 + 固定股息）；k=0 为 0 */
  ret: number[]
  /** 前一日收盘 → 当日开盘的收益（开盘执行敏感性用） */
  gap: number[]
  /** 当日开盘 → 当日收盘的收益（含上市前股息计提） */
  intra: number[]
  /** 每日收益的来源：etf | index */
  source: string[]
}

/**
 * 组装某只 ETF 的日收益序列（与交易日历 days 对齐，长度 = days.length）。
 * indexClose/indexOpen 是沪深 300 价格指数（000300.SH）的日线，用于 ETF 上市前。
 */
export function buildAssetSeries(
  days: string[],
  fund: FundData,
  tsCode: string,
  divRate: number,
  indexClose: Record<string, number>,
  indexOpen: Record<string, number>,
): AssetSeries {
  const daily = fund.daily[tsCode]
  const adj = fund.adj[tsCode]
  const listDate = fund.listDates[tsCode] ?? '99999999'
  const ret = new Array<number>(days.length).fill(0)
  const gap = new Array<number>(days.length).fill(0)
  const intra = new Array<number>(days.length).fill(0)
  const source = new Array<string>(days.length).fill('index')
  const divPerDay = divRate / TRADING_DAYS_PER_YEAR

  const closeAt = (d: string): number | null => {
    if (!daily) return null
    const i = lastLE(daily.dates, d)
    return i >= 0 && daily.dates[i] === d ? daily.close[i] : null
  }
  const openAt = (d: string): number | null => {
    if (!daily) return null
    const i = lastLE(daily.dates, d)
    return i >= 0 && daily.dates[i] === d ? daily.open[i] : null
  }
  const adjAt = (d: string): number | null => {
    if (!adj) return null
    const i = lastLE(adj.dates, d)
    return i >= 0 ? adj.adj[i] : null
  }

  for (let k = 1; k < days.length; k++) {
    const p = days[k - 1]
    const d = days[k]
    const listed = d >= listDate
    const cP = listed ? closeAt(p) : null
    const cD = listed ? closeAt(d) : null
    const aP = listed && cD !== null ? adjAt(p) : null
    const aD = listed && cD !== null ? adjAt(d) : null
    if (cP !== null && cD !== null && aP !== null && aD !== null && cD > 0 && cP > 0) {
      const trP = cP * aP
      const trD = cD * aD
      const oD = openAt(d) ?? cD
      ret[k] = trD / trP - 1
      gap[k] = (oD * aD) / trP - 1
      intra[k] = cD / oD - 1
      source[k] = 'etf'
    } else {
      const iC = indexClose[d]
      const iO = indexOpen[d]
      const pC = indexClose[p]
      if (iC !== undefined && iO !== undefined && pC !== undefined && iC > 0 && iO > 0 && pC > 0) {
        gap[k] = iO / pC - 1
        intra[k] = iC / iO - 1 + divPerDay
        ret[k] = (1 + gap[k]) * (1 + intra[k]) - 1
      }
      source[k] = 'index'
    }
  }
  return { tsCode, ret, gap, intra, source }
}

/** 现金腿：与 days 对齐；cash[k] 为前一交易日收盘到当日收盘的自然日计提（y_1y 取不晚于前一日的最近一条） */
export function buildCashLeg(days: string[], bondDates: string[], bondY1y: Array<number | null>): number[] {
  const cash = new Array<number>(days.length).fill(0)
  for (let k = 1; k < days.length; k++) {
    const bi = lastLE(bondDates, days[k - 1])
    if (bi < 0) continue
    const y = bondY1y[bi]
    if (y === null || y === undefined || !Number.isFinite(y)) continue
    const daysBetween = calendarDayDiff(days[k - 1], days[k])
    cash[k] = (y / 100 / 365) * daysBetween
  }
  return cash
}

export { INDEX_CODE }
