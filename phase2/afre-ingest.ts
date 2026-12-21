/**
 * 社融历史入库（阶段二第二步；依据 data-staging/README.md 第 5 节与 factor-spec-v1 §2.3、§5.5）：
 * 1. raw_pbc_afre_report：央行统计报告首次发布值的逐篇抽取（afre_pbc_reports.csv），键（期别、报告类型、发布日），
 *    与修订值（raw_pbc_afre_stock/flow、raw_tushare_sf_month）分表存放、互不覆盖；
 * 2. raw_tushare_sf_month：Tushare sf_month 原始修订值（由 npm run sync 的 sf_month 源逐次抓取）；
 * 3. afre_history_monthly：月度历史宽表（afre_history.csv）——首次发布口径与现行口径分列，互不覆盖；
 * 4. afre_caliber_diff：两口径差异记录（§5.5），按主口径规则给出 impulse_used_pp / used_basis / crosses_caliber_switch，
 *    并校验两口径脉冲之差 ≤ 2.0 个百分点；
 * 5. macro_raw 回填 2019 年前：afre_flow 2002-01~2018-12（inc_month_yi）；afre_stock_yoy 2016-01~2018-12（首次发布同比）；
 *    afre_stock 2014-12~2018-12（stock_wanyi_tushare，可得月份）；均带口径标记 caliber。
 *
 * 发布日仍由 release_calendar 解析（ingestMacroPoints 走 ReleaseResolver），不在这里另写。
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { ingestMacroPoints, ingestRawRows, type MacroPoint, type Row } from '../scripts/ingest'
import { ReleaseResolver } from '../scripts/release'
import { fmtDateTimeLocal } from '../scripts/util'
import { csvDateCompact, csvNum, parseCsvObjects } from './csv'
import { ensurePhase2Schema } from './ddl'

export const REPORT_FIELDS = [
  'period', 'report_kind', 'scope', 'report_title', 'publish_date', 'publish_time', 'list_date', 'url', 'list_page',
  'stock_wanyi', 'stock_yoy_pct', 'rmb_loans_stock_wanyi', 'rmb_loans_yoy_pct', 'gov_bonds_stock_wanyi', 'gov_bonds_yoy_pct',
  'flow_month_yi', 'flow_month_yoy_change_yi', 'flow_cum_yi', 'flow_cum_yoy_change_yi', 'm2_wanyi', 'm2_yoy_pct',
  'm1_wanyi', 'm1_yoy_pct', 'parse_status', 'notes', 'first_para', 'fetched_at',
]
const REPORT_NUMERIC = new Set([
  'list_page', 'stock_wanyi', 'stock_yoy_pct', 'rmb_loans_stock_wanyi', 'rmb_loans_yoy_pct', 'gov_bonds_stock_wanyi',
  'gov_bonds_yoy_pct', 'flow_month_yi', 'flow_month_yoy_change_yi', 'flow_cum_yi', 'flow_cum_yoy_change_yi', 'm2_wanyi',
  'm2_yoy_pct', 'm1_wanyi', 'm1_yoy_pct',
])

/** 首次发布口径的原始表（显式类型，键 = 期别 + 报告类型 + 发布日 + revision） */
export function ensureAfreRawTables(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS raw_pbc_afre_report (
    period TEXT NOT NULL, report_kind TEXT NOT NULL, scope TEXT, report_title TEXT, publish_date TEXT NOT NULL,
    publish_time TEXT, list_date TEXT, url TEXT, list_page INTEGER,
    stock_wanyi REAL, stock_yoy_pct REAL, rmb_loans_stock_wanyi REAL, rmb_loans_yoy_pct REAL,
    gov_bonds_stock_wanyi REAL, gov_bonds_yoy_pct REAL, flow_month_yi REAL, flow_month_yoy_change_yi REAL,
    flow_cum_yi REAL, flow_cum_yoy_change_yi REAL, m2_wanyi REAL, m2_yoy_pct REAL, m1_wanyi REAL, m1_yoy_pct REAL,
    parse_status TEXT, notes TEXT, first_para TEXT, fetched_at TEXT,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (period, report_kind, publish_date, revision))`)
  db.exec(`CREATE TABLE IF NOT EXISTS raw_tushare_sf_month (
    month TEXT NOT NULL, inc_month REAL, inc_cumval REAL, stk_endval REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision))`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_pbc_afre_report_publish_date ON raw_pbc_afre_report (publish_date)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_raw_tushare_sf_month_month ON raw_tushare_sf_month (month)`)
}

export interface AfreHistoryRow {
  month: string
  incMonthYi: number | null
  incCumYi: number | null
  stockWanyiTushare: number | null
  stockWanyiAtRelease: number | null
  stockYoyAtReleasePct: number | null
  rmbLoansYoyAtReleasePct: number | null
  govBondsYoyAtReleasePct: number | null
  stockWanyiDb: number | null
  stockYoyDbPct: number | null
  stockYoyTushareLevelsPct: number | null
  stockYoyRevisedPct: number | null
  stockYoyRevisedSource: string | null
  impulseAtReleasePp: number | null
  impulseAtReleaseCaliberMix: number | null
  impulseRevisedPp: number | null
  impulseRecommendedPp: number | null
  impulseRecommendedBasis: string | null
  flowMonthAtReleaseYi: number | null
  flowAtReleaseHow: string | null
  flowCumAtReleaseYi: number | null
  flow12mYi: number | null
  gdpAsOfQuarter: string | null
  gdpTtmAsOfYi: number | null
  gdpAnnualAsOfYi: number | null
  flow12mToGdpTtmPct: number | null
  flow12mToGdpAnnualPct: number | null
  proxyImpulseTtmPp: number | null
  proxyImpulseAnnualPp: number | null
  proxyCaliberValid: number | null
  flowCaliber: string | null
  stockCaliberTushare: string | null
  stockReportCaliber: string | null
  flowReportCaliber: string | null
  flowPublishDate: string | null
  flowPublishDateSource: string | null
  flowPublishDateIsActual: number | null
  stockPublishDate: string | null
  stockPublishDateSource: string | null
  stockPublishDateIsActual: number | null
}

export function readAfreHistoryCsv(file: string): AfreHistoryRow[] {
  const objs = parseCsvObjects(fs.readFileSync(file, 'utf8'))
  return objs.map((r) => ({
    month: r.month,
    incMonthYi: csvNum(r.inc_month_yi),
    incCumYi: csvNum(r.inc_cum_yi),
    stockWanyiTushare: csvNum(r.stock_wanyi_tushare),
    stockWanyiAtRelease: csvNum(r.stock_wanyi_at_release),
    stockYoyAtReleasePct: csvNum(r.stock_yoy_at_release_pct),
    rmbLoansYoyAtReleasePct: csvNum(r.rmb_loans_yoy_at_release_pct),
    govBondsYoyAtReleasePct: csvNum(r.gov_bonds_yoy_at_release_pct),
    stockWanyiDb: csvNum(r.stock_wanyi_db),
    stockYoyDbPct: csvNum(r.stock_yoy_db_pct),
    stockYoyTushareLevelsPct: csvNum(r.stock_yoy_tushare_levels_pct),
    stockYoyRevisedPct: csvNum(r.stock_yoy_revised_pct),
    stockYoyRevisedSource: r.stock_yoy_revised_source || null,
    impulseAtReleasePp: csvNum(r.afre_impulse_at_release_pp),
    impulseAtReleaseCaliberMix: csvNum(r.impulse_at_release_caliber_mix),
    impulseRevisedPp: csvNum(r.afre_impulse_revised_pp),
    impulseRecommendedPp: csvNum(r.afre_impulse_recommended_pp),
    impulseRecommendedBasis: r.afre_impulse_recommended_basis || null,
    flowMonthAtReleaseYi: csvNum(r.flow_month_at_release_yi),
    flowAtReleaseHow: r.flow_at_release_how || null,
    flowCumAtReleaseYi: csvNum(r.flow_cum_at_release_yi),
    flow12mYi: csvNum(r.flow12m_yi),
    gdpAsOfQuarter: r.gdp_asof_quarter || null,
    gdpTtmAsOfYi: csvNum(r.gdp_ttm_asof_yi),
    gdpAnnualAsOfYi: csvNum(r.gdp_annual_asof_yi),
    flow12mToGdpTtmPct: csvNum(r.flow12m_to_gdp_ttm_pct),
    flow12mToGdpAnnualPct: csvNum(r.flow12m_to_gdp_annual_pct),
    proxyImpulseTtmPp: csvNum(r.proxy_impulse_ttm_pp),
    proxyImpulseAnnualPp: csvNum(r.proxy_impulse_annual_pp),
    proxyCaliberValid: csvNum(r.proxy_caliber_valid),
    flowCaliber: r.flow_caliber || null,
    stockCaliberTushare: r.stock_caliber_tushare || null,
    stockReportCaliber: r.stock_report_caliber || null,
    flowReportCaliber: r.flow_report_caliber || null,
    flowPublishDate: csvDateCompact(r.flow_publish_date),
    flowPublishDateSource: r.flow_publish_date_source || null,
    flowPublishDateIsActual: csvNum(r.flow_publish_date_is_actual),
    stockPublishDate: csvDateCompact(r.stock_publish_date),
    stockPublishDateSource: r.stock_publish_date_source || null,
    stockPublishDateIsActual: csvNum(r.stock_publish_date_is_actual),
  }))
}

const HISTORY_COLUMNS = [
  'month', 'inc_month_yi', 'inc_cum_yi', 'stock_wanyi_tushare', 'stock_wanyi_at_release', 'stock_yoy_at_release_pct',
  'rmb_loans_yoy_at_release_pct', 'gov_bonds_yoy_at_release_pct', 'stock_wanyi_db', 'stock_yoy_db_pct',
  'stock_yoy_tushare_levels_pct', 'stock_yoy_revised_pct', 'stock_yoy_revised_source', 'afre_impulse_at_release_pp',
  'impulse_at_release_caliber_mix', 'afre_impulse_revised_pp', 'afre_impulse_recommended_pp', 'afre_impulse_recommended_basis',
  'flow_month_at_release_yi', 'flow_at_release_how', 'flow_cum_at_release_yi', 'flow12m_yi', 'gdp_asof_quarter',
  'gdp_ttm_asof_yi', 'gdp_annual_asof_yi', 'flow12m_to_gdp_ttm_pct', 'flow12m_to_gdp_annual_pct', 'proxy_impulse_ttm_pp',
  'proxy_impulse_annual_pp', 'proxy_caliber_valid', 'flow_caliber', 'stock_caliber_tushare', 'stock_report_caliber',
  'flow_report_caliber', 'flow_publish_date', 'flow_publish_date_source', 'flow_publish_date_is_actual',
  'stock_publish_date', 'stock_publish_date_source', 'stock_publish_date_is_actual',
] as const

export interface AfreCaliberDiffRow {
  month: string
  stockYoyFirstReleasePct: number | null
  stockYoyCurrentPct: number | null
  impulseFirstReleasePp: number | null
  impulseCurrentPp: number | null
  impulseUsedPp: number | null
  usedBasis: 'first_release' | 'current'
  crossesCaliberSwitch: boolean
  note: string | null
}

/** 主口径（拼接）在每个月的取法：2019-11 及以前取首次发布口径，2019-12 起取现行口径 */
export function mainImpulseRule(month: string): { basis: 'first_release' | 'current'; crossesSwitch: boolean } {
  const basis: 'first_release' | 'current' = month <= '2019-11' ? 'first_release' : 'current'
  const crossesSwitch = month >= '2019-12' && month <= '2020-11'
  return { basis, crossesSwitch }
}

export function buildAfreCaliberDiff(rows: AfreHistoryRow[]): { diff: AfreCaliberDiffRow[]; warnings: string[] } {
  const diff: AfreCaliberDiffRow[] = []
  const warnings: string[] = []
  for (const r of rows) {
    if (r.impulseAtReleasePp === null || r.impulseRevisedPp === null) continue
    const rule = mainImpulseRule(r.month)
    const used = rule.basis === 'first_release' ? r.impulseAtReleasePp : r.impulseRevisedPp
    const gap = Math.abs(r.impulseAtReleasePp - r.impulseRevisedPp)
    if (gap > 2.0 + 1e-9) {
      warnings.push(`${r.month} 两口径脉冲相差 ${gap.toFixed(2)} 个百分点，超过 2.0 个百分点`)
    }
    // 校验：impulse_used_pp 等于当月按主口径规则选定的那个值；impulse_used_pp 与备料 recommended 列不一致的月份记入 note（不改变取值）
    const recommended = r.impulseRecommendedPp
    let note: string | null = null
    if (rule.crossesSwitch) note = '首次发布口径脉冲两端跨 2019-12 报告口径切换，不能直接用；按主口径取现行口径'
    else if (gap > 0.05) note = `两口径脉冲相差 ${gap.toFixed(2)} 个百分点；按主口径取${rule.basis === 'first_release' ? '首次发布' : '现行'}口径`
    if (recommended !== null && Math.abs(recommended - used) > 1e-6) {
      // 备料的 recommended 列在两端不跨口径切换时取了首次发布口径；主口径规则（§2.3）是 2019-12 起取现行口径
      note = `${note ? note + '；' : ''}备料 recommended 列 ${recommended} 取首次发布口径，按规格 §2.3「2019-12 起取现行口径」取 ${used}（相差 ${gap.toFixed(2)} 个百分点）`
    }
    diff.push({
      month: r.month,
      stockYoyFirstReleasePct: r.stockYoyAtReleasePct,
      stockYoyCurrentPct: r.stockYoyRevisedPct,
      impulseFirstReleasePp: r.impulseAtReleasePp,
      impulseCurrentPp: r.impulseRevisedPp,
      impulseUsedPp: used,
      usedBasis: rule.basis,
      crossesCaliberSwitch: rule.crossesSwitch,
      note,
    })
  }
  return { diff, warnings }
}

export interface AfreIngestResult {
  reportRows: { fetched: number; inserted: number; unchanged: number; revised: number }
  historyRows: number
  caliberDiffRows: number
  macro: { inserted: number; unchanged: number; revised: number; skippedNull: number; skippedNoRule: number; skippedNoDate: number }
  caliberTagged: number
  warnings: string[]
}

/** 读 data-staging 的 afre_*.csv 入库（幂等，可重复执行） */
export function ingestAfreHistory(db: Database.Database, stagingDir: string, now: Date = new Date()): AfreIngestResult {
  ensurePhase2Schema(db)
  ensureAfreRawTables(db)
  const ingestTime = fmtDateTimeLocal(now)
  const vintage = ingestTime.replace(' ', 'T')
  const warnings: string[] = []

  // 1) 首次发布口径原始表（每篇报告一行）
  const reportFile = path.join(stagingDir, 'afre_pbc_reports.csv')
  const reportObjs = parseCsvObjects(fs.readFileSync(reportFile, 'utf8'))
  const reportRows: Row[] = reportObjs.map((r) => {
    const row: Row = {}
    for (const f of REPORT_FIELDS) {
      const raw = r[f] ?? ''
      if (f === 'publish_date' || f === 'list_date') row[f] = csvDateCompact(raw)
      else if (REPORT_NUMERIC.has(f)) row[f] = csvNum(raw)
      else row[f] = raw === '' ? null : raw
    }
    return row
  })
  const rIng = ingestRawRows(db, {
    table: 'raw_pbc_afre_report',
    keyCols: ['period', 'report_kind', 'publish_date'],
    fields: REPORT_FIELDS,
    rows: reportRows,
    source: 'pbc.gov.cn:afre_report',
    ingestTime,
  })

  // 2) 月度历史宽表 + 3) 口径差异表
  const histRows = readAfreHistoryCsv(path.join(stagingDir, 'afre_history.csv'))
  db.transaction(() => {
    db.prepare(`DELETE FROM afre_history_monthly`).run()
    const ins = db.prepare(
      `INSERT INTO afre_history_monthly (${HISTORY_COLUMNS.map((c) => `"${c}"`).join(', ')})
       VALUES (${HISTORY_COLUMNS.map(() => '?').join(', ')})`,
    )
    for (const r of histRows) {
      ins.run(
        r.month, r.incMonthYi, r.incCumYi, r.stockWanyiTushare, r.stockWanyiAtRelease, r.stockYoyAtReleasePct,
        r.rmbLoansYoyAtReleasePct, r.govBondsYoyAtReleasePct, r.stockWanyiDb, r.stockYoyDbPct, r.stockYoyTushareLevelsPct,
        r.stockYoyRevisedPct, r.stockYoyRevisedSource, r.impulseAtReleasePp, r.impulseAtReleaseCaliberMix, r.impulseRevisedPp,
        r.impulseRecommendedPp, r.impulseRecommendedBasis, r.flowMonthAtReleaseYi, r.flowAtReleaseHow, r.flowCumAtReleaseYi,
        r.flow12mYi, r.gdpAsOfQuarter, r.gdpTtmAsOfYi, r.gdpAnnualAsOfYi, r.flow12mToGdpTtmPct, r.flow12mToGdpAnnualPct,
        r.proxyImpulseTtmPp, r.proxyImpulseAnnualPp, r.proxyCaliberValid, r.flowCaliber, r.stockCaliberTushare,
        r.stockReportCaliber, r.flowReportCaliber, r.flowPublishDate, r.flowPublishDateSource, r.flowPublishDateIsActual,
        r.stockPublishDate, r.stockPublishDateSource, r.stockPublishDateIsActual,
      )
    }
    const { diff, warnings: w } = buildAfreCaliberDiff(histRows)
    warnings.push(...w)
    db.prepare(`DELETE FROM afre_caliber_diff`).run()
    const insD = db.prepare(
      `INSERT INTO afre_caliber_diff (month, stock_yoy_first_release_pct, stock_yoy_current_pct, impulse_first_release_pp,
         impulse_current_pp, impulse_used_pp, used_basis, crosses_caliber_switch, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const d of diff) {
      insD.run(
        d.month, d.stockYoyFirstReleasePct, d.stockYoyCurrentPct, d.impulseFirstReleasePp, d.impulseCurrentPp,
        d.impulseUsedPp, d.usedBasis, d.crossesCaliberSwitch ? 1 : 0, d.note,
      )
    }
  })()

  // 4) macro_raw 回填 2019 年前（发布日由 release_calendar 经 ingestMacroPoints 解析）
  const points: MacroPoint[] = []
  for (const r of histRows) {
    if (r.month >= '2019-01') continue
    if (r.incMonthYi !== null) {
      points.push({
        indicator: 'afre_flow', period: r.month, value: r.incMonthYi, unit: '亿元', freq: 'M', source: 'afre_history',
        caliber: r.flowCaliber ? `tushare_${r.flowCaliber.toLowerCase()}` : null,
      })
    }
    if (r.month >= '2016-01' && r.stockYoyAtReleasePct !== null) {
      points.push({
        indicator: 'afre_stock_yoy', period: r.month, value: r.stockYoyAtReleasePct, unit: '%', freq: 'M', source: 'afre_history',
        caliber: r.stockReportCaliber ? `report_at_release_${r.stockReportCaliber.toLowerCase()}` : 'report_at_release',
      })
    }
    if (r.month >= '2014-12' && r.stockWanyiTushare !== null) {
      points.push({
        indicator: 'afre_stock', period: r.month, value: r.stockWanyiTushare, unit: '万亿元', freq: 'M', source: 'afre_history',
        caliber: r.stockCaliberTushare ? `tushare_${r.stockCaliberTushare.toLowerCase()}` : null,
      })
    }
  }
  const resolver = new ReleaseResolver(db)
  const mres = ingestMacroPoints(db, points, vintage, ingestTime, resolver)
  // 2019 年起库内原有的社融序列（央行年度表修订值 / Tushare）标上现行口径
  const tagged = db
    .prepare(
      `UPDATE macro_raw SET caliber = 'db_official_current' WHERE caliber IS NULL
         AND indicator IN ('afre_flow', 'afre_stock', 'afre_stock_yoy')`,
    )
    .run().changes

  return {
    reportRows: { fetched: rIng.fetched, inserted: rIng.inserted, unchanged: rIng.unchanged, revised: rIng.revised },
    historyRows: histRows.length,
    caliberDiffRows: buildAfreCaliberDiff(histRows).diff.length,
    macro: mres,
    caliberTagged: tagged,
    warnings,
  }
}
