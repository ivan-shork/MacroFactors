/**
 * 市场温度辅助层（item 26 / design-spec §5.8）主进程只读数据层（纯 better-sqlite3，不依赖 electron，测试可直接调用）。
 * 9 项分三组（A+B 采纳），全部为真实库内/备料入库数据：
 *  情绪/广度：全A换手率（raw_daily_info 构造 + 2025-07-31 备料补齐）、破净率（Legulegu 日频）；
 *  估值/利差：沪深300 PB（index_dailybasic 5y 分位）、股息率 ERP（沪深300 股息率重建 − 10Y，月频）、期限/信用利差（中债国债 + AAA 中短期票据）；
 *  位置/事件：250日乖离（多指数 BIAS250）、全指 vs 300 背离哨兵、新发偏股基金（Tushare 宽口径月频 + 东财近3年一日售罄事件注记）、回购预案（Tushare repurchase 月频预案金额）。
 * 纪律：只做状态/区域描述；不产仓位、不进综合分、不触碰 v2 冻结/跟踪账本/闸门；所有窗口固定（日频 1250 个有效交易日 / 月频 60 个有效月）。
 * 所有函数只读查询，不写库。
 */
import type Database from 'better-sqlite3'
import type {
  MarketTempCard,
  MarketTempComponent,
  MarketTempEpisode,
  MarketTempGroup,
  MarketTempPayload,
  MarketTempPoint,
  MarketTempSeries,
  MarketTempSummaryItem,
} from '../shared/panel-types'
import {
  biasSeries,
  computeSpreadSeries,
  computeTurnoverSeries,
  DAILY_PCT_WINDOW,
  lastValid,
  MONTHLY_PCT_WINDOW,
  regionToneOf,
  rollingPercentile,
  valueInMonth,
  valueOnDate,
  type ClosePoint,
  type PctPoint,
  type SeriesPoint,
} from '../shared/market-temp-logic'
import {
  computeMarketComposite,
  type MarketCompositeInput,
  type MonthValues,
} from '../shared/market-temp-composite'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

/** YYYYMMDD → YYYY-MM-DD */
function fmtDay(d: string): string {
  const s = String(d ?? '').replace(/-/g, '')
  return s.length >= 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : String(d ?? '')
}

function toPctPoints(points: PctPoint[]): MarketTempPoint[] {
  return points.map((p) => ({ date: p.date, value: p.value, pct: p.pct }))
}

function seriesOf(key: string, label: string, points: MarketTempPoint[]): MarketTempSeries {
  return { key, label, points }
}

function epOf(points: SeriesPoint[], date: string, label: string | null = null): MarketTempEpisode {
  return { date, value: valueOnDate(points, date), label }
}

function epOfMonth(points: SeriesPoint[], month: string, label: string | null = null): MarketTempEpisode {
  return { date: month, value: valueInMonth(points, month), label }
}

function card(
  key: string,
  fields: Omit<MarketTempCard, 'key' | 'regionTone' | 'disclosure'> & { disclosure?: string | null },
): MarketTempCard {
  return { key, ...fields, disclosure: fields.disclosure ?? null, regionTone: regionToneOf(fields.region) }
}

function isPartialMonth(period: string | null, now: Date): boolean {
  if (!period) return false
  return period === `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`
}

/** 读取 raw_daily_info 最新 revision 并构造全A换手率（备料 raw_market_turnover 只作 2025-07-31 缺行/兜底） */
function loadTurnoverSeries(db: Database.Database): PctPoint[] {
  if (!tableExists(db, 'raw_daily_info')) return []
  const dailyRows = db
    .prepare(
      `SELECT trade_date, ts_code, amount, float_mv, total_mv, com_count FROM (
         SELECT trade_date, ts_code, amount, float_mv, total_mv, com_count,
                ROW_NUMBER() OVER (PARTITION BY trade_date, ts_code ORDER BY revision DESC) AS rn
           FROM raw_daily_info
          WHERE ts_code IN ('SH_A','SH_STAR','SZ_MARKET') AND trade_date >= '20100101'
       ) WHERE rn = 1`,
    )
    .all() as Array<{ trade_date: string; ts_code: string; amount: number | null; float_mv: number | null; total_mv: number | null; com_count: number | null }>
  const stagingRows = tableExists(db, 'raw_market_turnover')
    ? (db
        .prepare(
          `SELECT trade_date, total_amount_yi, total_float_mv_yi, total_mv_yi, com_count_total, turnover_float_pct FROM (
             SELECT trade_date, total_amount_yi, total_float_mv_yi, total_mv_yi, com_count_total, turnover_float_pct,
                    ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) AS rn
               FROM raw_market_turnover
           ) WHERE rn = 1`,
        )
        .all() as Array<{
        trade_date: string
        total_amount_yi: number | null
        total_float_mv_yi: number | null
        total_mv_yi: number | null
        com_count_total: number | null
        turnover_float_pct: number | null
      }>)
    : []
  const built = computeTurnoverSeries(dailyRows, stagingRows)
  const display: SeriesPoint[] = built.map((p) => ({ date: fmtDay(p.date), value: p.value }))
  return rollingPercentile(display, DAILY_PCT_WINDOW)
}

function loadBiasAll(db: Database.Database): Map<string, PctPoint[]> {
  const out = new Map<string, PctPoint[]>()
  if (!tableExists(db, 'raw_index_daily')) return out
  const codes = ['000300.SH', '000985.CSI', '399006.SZ', '000905.SH', '000001.SH', '000906.SH']
  for (const code of codes) {
    const rows = db
      .prepare(
        `SELECT trade_date, close FROM (
           SELECT trade_date, close, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) AS rn
             FROM raw_index_daily WHERE ts_code = ? AND close IS NOT NULL
         ) WHERE rn = 1 ORDER BY trade_date`,
      )
      .all(code) as Array<{ trade_date: string; close: number | null }>
    const closes: ClosePoint[] = rows
      .filter((r) => r.close !== null && Number.isFinite(Number(r.close)))
      .map((r) => ({ date: fmtDay(r.trade_date), close: Number(r.close) }))
    const bias = biasSeries(closes)
    out.set(code, rollingPercentile(bias, DAILY_PCT_WINDOW))
  }
  return out
}

function latestPctOf(points: PctPoint[]): { value: number | null; pct: number | null; date: string | null } {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]
    if (p.value !== null && p.value !== undefined && Number.isFinite(p.value)) {
      return { value: p.value, pct: p.pct !== null && Number.isFinite(p.pct) ? p.pct : null, date: p.date }
    }
  }
  return { value: null, pct: null, date: null }
}

/** 复合评分用：按业务键取最新 revision 的日频/月频值（YYYYMMDD / YYYYMM → 数值） */
function compositeInputs(db: Database.Database): MarketCompositeInput | null {
  if (!tableExists(db, 'raw_trade_cal')) return null
  const calendar = (db
    .prepare(`SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 ORDER BY cal_date`)
    .all() as Array<{ cal_date: string }>).map((r) => String(r.cal_date).replace(/-/g, ''))
  if (calendar.length === 0) return null
  const normDay = (d: string | null | undefined): string => String(d ?? '').replace(/-/g, '')
  const normMonth = (m: string | null | undefined): string => String(m ?? '').replace(/-/g, '')

  const latestByDate = (sql: string): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const r of db.prepare(sql).all() as Array<{ d: string; v: number | null }>) {
      if (r.v !== null && Number.isFinite(Number(r.v))) out[normDay(r.d)] = Number(r.v)
    }
    return out
  }

  const turnoverDaily = tableExists(db, 'raw_market_turnover')
    ? latestByDate(
        `SELECT trade_date AS d, turnover_float_pct AS v FROM (
           SELECT trade_date, turnover_float_pct, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
             FROM raw_market_turnover
         ) WHERE rn = 1`,
      )
    : {}
  const belowDaily = tableExists(db, 'raw_market_below_net_asset')
    ? latestByDate(
        `SELECT trade_date AS d, below_net_asset_pct AS v FROM (
           SELECT trade_date, below_net_asset_pct, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
             FROM raw_market_below_net_asset
         ) WHERE rn = 1`,
      )
    : {}
  const pb300Daily = tableExists(db, 'raw_index_dailybasic')
    ? latestByDate(
        `SELECT trade_date AS d, pb AS v FROM (
           SELECT trade_date, pb, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
             FROM raw_index_dailybasic WHERE ts_code = '000300.SH'
         ) WHERE rn = 1`,
      )
    : {}
  const creditDaily: Record<string, number> = {}
  if (tableExists(db, 'raw_bond_china_yield')) {
    const rows = db
      .prepare(
        `SELECT date AS d, curve_name, y_1y FROM (
           SELECT date, curve_name, y_1y, ROW_NUMBER() OVER (PARTITION BY date, curve_name ORDER BY revision DESC) rn
             FROM raw_bond_china_yield
            WHERE curve_name IN ('中债国债收益率曲线','中债中短期票据收益率曲线(AAA)')
         ) WHERE rn = 1`,
      )
      .all() as Array<{ d: string; curve_name: string; y_1y: number | null }>
    const byDate = new Map<string, { gov?: number; aaa?: number }>()
    for (const r of rows) {
      const d = normDay(r.d)
      const y = r.y_1y !== null && Number.isFinite(Number(r.y_1y)) ? Number(r.y_1y) : null
      if (y === null) continue
      const cur = byDate.get(d) ?? {}
      if (r.curve_name === '中债国债收益率曲线') cur.gov = y
      else cur.aaa = y
      byDate.set(d, cur)
    }
    for (const [d, v] of byDate) if (v.gov !== undefined && v.aaa !== undefined) creditDaily[d] = v.aaa - v.gov
  }
  const latestMonth = (table: string, valueCol: string): Record<string, number> => {
    if (!tableExists(db, table)) return {}
    const out: Record<string, number> = {}
    for (const r of db
      .prepare(
        `SELECT month AS m, ${valueCol} AS v FROM (
           SELECT month, ${valueCol}, ROW_NUMBER() OVER (PARTITION BY month ORDER BY revision DESC) rn FROM ${table}
         ) WHERE rn = 1`,
      )
      .all() as Array<{ m: string; v: number | null }>) {
      if (r.v !== null && Number.isFinite(Number(r.v))) out[normMonth(r.m)] = Number(r.v)
    }
    return out
  }
  const erpMonthly = latestMonth('raw_market_dividend_erp_monthly', 'erp_dv_w_pct')
  const newfundMonthly = latestMonth('raw_market_new_fund_monthly', 'shares_equity_yi')

  const closesByCode = (code: string): Record<string, number> => {
    if (!tableExists(db, 'raw_index_daily')) return {}
    return latestByDate(
      `SELECT trade_date AS d, close AS v FROM (
         SELECT trade_date, close, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
           FROM raw_index_daily WHERE ts_code = '${code.replace(/'/g, "''")}'
       ) WHERE rn = 1`,
    )
  }
  const close985Daily = closesByCode('000985.CSI')
  const close300Daily = closesByCode('000300.SH')
  const etfCloseDaily = tableExists(db, 'raw_fund_daily')
    ? latestByDate(
        `SELECT trade_date AS d, close AS v FROM (
           SELECT trade_date, close, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
             FROM raw_fund_daily WHERE ts_code = '510300.SH'
         ) WHERE rn = 1`,
      )
    : {}
  const etfAdjDaily = tableExists(db, 'raw_fund_adj')
    ? latestByDate(
        `SELECT trade_date AS d, adj_factor AS v FROM (
           SELECT trade_date, adj_factor, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) rn
             FROM raw_fund_adj WHERE ts_code = '510300.SH'
         ) WHERE rn = 1`,
      )
    : {}
  let latestDataDate = ''
  const bump = (m: MonthValues | Record<string, number>): void => {
    for (const d of Object.keys(m)) if (d > latestDataDate) latestDataDate = d
  }
  bump(turnoverDaily)
  bump(belowDaily)
  bump(creditDaily)
  bump(pb300Daily)
  bump(close985Daily)
  bump(close300Daily)
  if (!latestDataDate) return null
  return {
    calendar,
    turnoverDaily,
    belowDaily,
    creditDaily,
    pb300Daily,
    close985Daily,
    close300Daily,
    erpMonthly,
    newfundMonthly,
    etfCloseDaily,
    etfAdjDaily,
    latestDataDate,
  }
}

export function loadMarketTemp(db: Database.Database, now: Date = new Date()): MarketTempPayload {
  const cards: MarketTempCard[] = []

  // -------------------------------------------------------------------------
  // 1) 全A换手率（情绪/广度）
  // -------------------------------------------------------------------------
  const turnoverPts = loadTurnoverSeries(db)
  const turnSeries: SeriesPoint[] = turnoverPts.map((p) => ({ date: p.date, value: p.value }))
  const turnLatest = latestPctOf(turnoverPts)
  const turnPct = turnLatest.pct
  const turnRegion = turnPct !== null && turnPct <= 10 ? '冷清' : turnPct !== null && turnPct >= 90 ? '亢奋' : '常温'
  const turnSem =
    turnRegion === '冷清'
      ? `交易热度处于近 5 年低位（分位 ${turnPct?.toFixed(1)}%，≤10%），属冷清（地量）区域。`
      : turnRegion === '亢奋'
        ? `交易热度处于近 5 年高位（分位 ${turnPct?.toFixed(1)}%，≥90%），属亢奋（天量）区域。`
        : `交易热度处于近 5 年中位（分位 ${turnPct !== null ? turnPct.toFixed(1) : '—'}%），不冷清也不亢奋。`
  cards.push(
    card('turnover', {
      name: '全A换手率',
      groupKey: 'emotion',
      region: turnRegion,
      value: turnLatest.value,
      unit: '%',
      pct: turnPct,
      term: null,
      termLabel: null,
      period: turnLatest.date,
      sem: turnSem,
      caveat: '地量＝长期机会非立即买（1 月反而跑输、12 月强）；天量＝短期反向、3 月+动量延续。分位窗口相对、非绝对换手。',
      episodes: [
        epOf(turnSeries, '2012-12-03', '地量'),
        epOf(turnSeries, '2024-09-23', '地量'),
        epOf(turnSeries, '2024-10-08', '天量'),
        epOf(turnSeries, '2021-02-10', '相对高'),
      ],
      eventNote: null,
      mode: 'pct',
      daily: true,
      bands: [
        { from: 0, to: 10, tone: 'cold' },
        { from: 90, to: 100, tone: 'warm' },
      ],
      thresholds: [10, 90],
      series: [seriesOf('turnover', '全A换手率（%）', toPctPoints(turnoverPts))],
      components: [],
      sourceNote:
        '日频真实数据：全A成交额 ÷ 全A流通市值 × 100（沪市 A 股含科创板 + 深市全部 A 股；不含北交所）；2010-01-04 起，2025-07-31 沪市 A 股数据由备料补齐；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: '换手',
    }),
  )

  // -------------------------------------------------------------------------
  // 2) 破净率（情绪/广度）
  // -------------------------------------------------------------------------
  const breakRows = tableExists(db, 'raw_market_below_net_asset')
    ? (db
        .prepare(
          `SELECT trade_date, below_net_asset_pct FROM (
             SELECT trade_date, below_net_asset_pct, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) AS rn
               FROM raw_market_below_net_asset
           ) WHERE rn = 1 ORDER BY trade_date`,
        )
        .all() as Array<{ trade_date: string; below_net_asset_pct: number | null }>)
    : []
  const breakSeriesRaw: SeriesPoint[] = breakRows
    .filter((r) => r.below_net_asset_pct !== null && Number.isFinite(Number(r.below_net_asset_pct)))
    .map((r) => ({ date: fmtDay(r.trade_date), value: Number(r.below_net_asset_pct) }))
  const breakPts = rollingPercentile(breakSeriesRaw, DAILY_PCT_WINDOW)
  const breakLatest = latestPctOf(breakPts)
  const breakRegion = breakLatest.value !== null && breakLatest.value >= 10 ? '偏高·广度出清' : '常温'
  cards.push(
    card('break', {
      name: '破净率',
      groupKey: 'emotion',
      region: breakRegion,
      value: breakLatest.value,
      unit: '%',
      pct: breakLatest.pct,
      term: null,
      termLabel: null,
      period: breakLatest.date,
      sem:
        breakRegion === '偏高·广度出清'
          ? `破净个股占比 ${breakLatest.value?.toFixed(1)}%（≥10%），广度处于底部出清区域。`
          : `破净个股占比 ${breakLatest.value?.toFixed(1)}%，未到偏高（≥10%）区域。`,
      caveat:
        '银行/国企结构性破净使中枢上移、固定阈值漂移；底部区域可持续很久（2013–14 高破净仍磨底）。口径为 Legulegu 全A破净家数/总家数，与 Tushare 交叉验证均值差约 −0.31pp。',
      episodes: [
        epOf(breakSeriesRaw, '2008-10-28'),
        epOf(breakSeriesRaw, '2018-10-18'),
        epOf(breakSeriesRaw, '2024-02-05'),
        epOf(breakSeriesRaw, '2024-09-23'),
      ],
      eventNote: null,
      mode: 'raw',
      daily: true,
      bands: [{ from: 10, to: 999, tone: 'cold' }],
      thresholds: [10],
      series: [seriesOf('break_net', '破净率（%）', toPctPoints(breakPts))],
      components: [],
      sourceNote: '日频真实数据：Legulegu 全部 A 股 PB<1 家数占比（2005-01-05 起）；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: '破净',
    }),
  )

  // -------------------------------------------------------------------------
  // 3) 沪深300 PB（估值/利差）
  // -------------------------------------------------------------------------
  const pbRows = tableExists(db, 'raw_index_dailybasic')
    ? (db
        .prepare(
          `SELECT trade_date, pb FROM (
             SELECT trade_date, pb, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) AS rn
               FROM raw_index_dailybasic WHERE ts_code = '000300.SH' AND pb IS NOT NULL
           ) WHERE rn = 1 ORDER BY trade_date`,
        )
        .all() as Array<{ trade_date: string; pb: number | null }>)
    : []
  const pbRaw: SeriesPoint[] = pbRows
    .filter((r) => r.pb !== null && Number.isFinite(Number(r.pb)))
    .map((r) => ({ date: fmtDay(r.trade_date), value: Number(r.pb) }))
  const pbPts = rollingPercentile(pbRaw, DAILY_PCT_WINDOW)
  const pbLatest = latestPctOf(pbPts)
  const pbRegion = pbLatest.pct !== null && pbLatest.pct <= 10 ? '便宜' : pbLatest.pct !== null && pbLatest.pct >= 90 ? '偏高' : '中性'
  cards.push(
    card('pb', {
      name: '沪深300 PB',
      groupKey: 'valuation',
      region: pbRegion,
      value: pbLatest.value,
      unit: '',
      pct: pbLatest.pct,
      term: null,
      termLabel: null,
      period: pbLatest.date,
      sem:
        pbRegion === '便宜'
          ? `沪深300 PB ${pbLatest.value?.toFixed(2)}，处于近 5 年低分位（≤10%），估值便宜；PB 比 PE 稳，与 ERP 共线作交叉校验。`
          : pbRegion === '偏高'
            ? `沪深300 PB ${pbLatest.value?.toFixed(2)}，处于近 5 年高分位（≥90%），估值偏高。`
            : `沪深300 PB ${pbLatest.value?.toFixed(2)}，处于近 5 年中位（分位 ${pbLatest.pct !== null ? pbLatest.pct.toFixed(1) : '—'}%），未到便宜区域。`,
      caveat: 'PB 比 PE 稳（无 12 月价值陷阱）；与 ERP 共线，作交叉校验而非独立信号。',
      episodes: [epOf(pbRaw, '2008-10-28'), epOf(pbRaw, '2018-10-18'), epOf(pbRaw, '2024-02-05')],
      eventNote: null,
      mode: 'pct',
      daily: true,
      bands: [
        { from: 0, to: 10, tone: 'cold' },
        { from: 90, to: 100, tone: 'warm' },
      ],
      thresholds: [10, 90],
      series: [seriesOf('pb300', '沪深300 PB 分位（%）', toPctPoints(pbPts))],
      components: [],
      sourceNote: '日频真实数据：Tushare 指数每日估值（沪深300 PB，2005-04-08 起，Tushare 自算口径）；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: 'PB',
    }),
  )

  // -------------------------------------------------------------------------
  // 4) 股息率 ERP（估值/利差）
  // -------------------------------------------------------------------------
  const divRows = tableExists(db, 'raw_market_dividend_erp_monthly')
    ? (db
        .prepare(
          `SELECT month, trade_date, dv_w, y_gov_10y, erp_dv_w_pct FROM (
             SELECT month, trade_date, dv_w, y_gov_10y, erp_dv_w_pct,
                    ROW_NUMBER() OVER (PARTITION BY month ORDER BY revision DESC) AS rn
               FROM raw_market_dividend_erp_monthly
           ) WHERE rn = 1 ORDER BY month`,
        )
        .all() as Array<{ month: string; trade_date: string | null; dv_w: number | null; y_gov_10y: number | null; erp_dv_w_pct: number | null }>)
    : []
  const divRaw: SeriesPoint[] = divRows
    .filter((r) => r.erp_dv_w_pct !== null && Number.isFinite(Number(r.erp_dv_w_pct)))
    .map((r) => ({ date: String(r.month), value: Number(r.erp_dv_w_pct) }))
  const divPts = rollingPercentile(divRaw, MONTHLY_PCT_WINDOW)
  const divLatest = latestPctOf(divPts)
  const divLatestRow = divRows.length ? divRows[divRows.length - 1] : null
  const divRegion = divLatest.value !== null && divLatest.value >= 0 ? '转正' : '中性'
  cards.push(
    card('diverp', {
      name: '股息率 ERP',
      groupKey: 'valuation',
      region: divRegion,
      value: divLatest.value,
      unit: 'pp',
      pct: divLatest.pct,
      term: null,
      termLabel: null,
      period: divLatest.date,
      sem:
        divLatest.value === null
          ? '股息率 ERP 暂无数据。'
          : `沪深300 股息率 ${divLatestRow?.dv_w?.toFixed(2) ?? '—'}% ${divLatest.value >= 0 ? '高于' : '低于'} 10Y 国债 ${divLatestRow?.y_gov_10y?.toFixed(2) ?? '—'}%，股息率 ERP ${divLatest.value.toFixed(2)}pp${divLatest.value >= 0 ? '（转正）' : ''}；与现有盈利收益率 ERP 同族互补。`,
      caveat:
        '低利率下中枢抬升、阈值漂移；盈利下行期分红不可持续；与现有盈利收益率 ERP 同族互补。2010–2018 权重覆盖约 84–91%（低置信期），2019 后约 92–95%。',
      episodes: [epOfMonth(divRaw, '2018-10'), epOfMonth(divRaw, '2024-02'), epOfMonth(divRaw, '2024-09')],
      eventNote: null,
      mode: 'raw',
      daily: false,
      bands: [{ from: 0, to: 999, tone: 'cold' }],
      thresholds: [0],
      series: [seriesOf('div_erp', '股息率 ERP（pp）', toPctPoints(divPts))],
      components: [],
      sourceNote:
        '月频真实数据：沪深300 股息率重建（个股股息率 TTM 按指数权重加权，dv_w 口径）− 10Y 国债收益率（2010-01 ~ 2026-11）；ERP 为百分点差；分位为滚动 5 年（60 个有效月）中位秩。',
      summaryLabel: null,
    }),
  )

  // -------------------------------------------------------------------------
  // 5) 期限 / 信用利差（估值/利差）
  // -------------------------------------------------------------------------
  const bondRows = tableExists(db, 'raw_bond_china_yield')
    ? (db
        .prepare(
          `SELECT date, curve_name, y_1y, y_10y FROM (
             SELECT date, curve_name, y_1y, y_10y, ROW_NUMBER() OVER (PARTITION BY date, curve_name ORDER BY revision DESC) AS rn
               FROM raw_bond_china_yield
              WHERE curve_name IN ('中债国债收益率曲线','中债中短期票据收益率曲线(AAA)')
           ) WHERE rn = 1 ORDER BY date`,
        )
        .all() as Array<{ date: string; curve_name: string; y_1y: number | null; y_10y: number | null }>)
    : []
  const spreadBuilt = computeSpreadSeries(bondRows)
  const creditRaw: SeriesPoint[] = spreadBuilt.credit.map((p) => ({ date: fmtDay(p.date), value: p.value }))
  const termRaw: SeriesPoint[] = spreadBuilt.term.map((p) => ({ date: fmtDay(p.date), value: p.value }))
  const creditPts = rollingPercentile(creditRaw, DAILY_PCT_WINDOW)
  const creditLatest = latestPctOf(creditPts)
  const termLatest = lastValid(termRaw)
  const spreadRegion = creditLatest.value !== null && creditLatest.value <= 0.5 ? '资产荒' : '中性'
  cards.push(
    card('spread', {
      name: '期限 / 信用利差',
      groupKey: 'valuation',
      region: spreadRegion,
      value: creditLatest.value,
      unit: 'pp',
      pct: creditLatest.pct,
      term: termLatest?.value ?? null,
      termLabel: '期限',
      period: creditLatest.date,
      sem:
        spreadRegion === '资产荒'
          ? `信用利差 ${creditLatest.value?.toFixed(2)}pp、期限利差 ${termLatest ? termLatest.value.toFixed(2) : '—'}pp；信用利差极窄（≤0.50pp），反映资产荒而非股票风险偏好高。`
          : `信用利差 ${creditLatest.value?.toFixed(2)}pp、期限利差 ${termLatest ? termLatest.value.toFixed(2) : '—'}pp，未到极窄（≤0.50pp）区域。`,
      caveat: '利差极窄＝资产荒≠底；期限倒挂（2013）是钱荒非股票顶；利差是风险偏好/流动性，对股票传导间接。',
      episodes: [epOf(creditRaw, '2013-06-24', '钱荒'), epOf(creditRaw, '2018-10-18'), epOf(creditRaw, '2024-02-05')],
      eventNote: null,
      mode: 'raw',
      daily: true,
      bands: [{ from: 0, to: 0.5, tone: 'warm' }],
      thresholds: [0.5],
      series: [seriesOf('credit', '信用利差 1Y（pp）', toPctPoints(creditPts))],
      components: [],
      sourceNote:
        '日频真实数据：信用利差 = AAA 中短期票据 1Y − 国债 1Y；期限利差 = 国债 10Y − 1Y（中债估值曲线，信用 2006-12-25 起、期限 2006-03-01 起）；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: '利差',
    }),
  )

  // -------------------------------------------------------------------------
  // 6) 250 日乖离（多指数，位置/事件）
  // -------------------------------------------------------------------------
  const biasAll = loadBiasAll(db)
  const BIAS_DEFS: Array<{ code: string; key: string; label: string; short: string; inChart: boolean }> = [
    { code: '000300.SH', key: 'bias300', label: '沪深300', short: '300', inChart: true },
    { code: '000985.CSI', key: 'bias985', label: '中证全指', short: '全指', inChart: true },
    { code: '399006.SZ', key: 'biascyb', label: '创业板指', short: '创业板', inChart: true },
    { code: '000905.SH', key: 'bias500', label: '中证500', short: '500', inChart: false },
    { code: '000001.SH', key: 'biassh', label: '上证指数', short: '上证', inChart: false },
    { code: '000906.SH', key: 'bias800', label: '中证800', short: '800', inChart: false },
  ]
  const biasComponents: MarketTempComponent[] = []
  for (const d of BIAS_DEFS) {
    const pts = biasAll.get(d.code) ?? []
    const l = latestPctOf(pts)
    biasComponents.push({ key: d.key, label: d.label, value: l.value, pct: l.pct })
  }
  const validBiasComps = biasComponents.filter((c) => c.value !== null)
  // 区域标签只由展开图画出的三条指数（300 / 全指 / 创业板）触发，保证「区域标签与图读数一致」；
  // 其余三条（500 / 上证 / 800）仍在语义行与 components 中列出作参照。
  const chartBiasKeys = new Set(BIAS_DEFS.filter((d) => d.inChart).map((d) => d.key))
  const chartBiasComps = validBiasComps.filter((c) => chartBiasKeys.has(c.key))
  const minComp = chartBiasComps.reduce<MarketTempComponent | null>((a, b) => (!a || (b.value as number) < (a.value as number) ? b : a), null)
  const maxComp = chartBiasComps.reduce<MarketTempComponent | null>((a, b) => (!a || (b.value as number) > (a.value as number) ? b : a), null)
  const biasDown = chartBiasComps.filter((c) => (c.value as number) <= -20)
  const biasUp = chartBiasComps.filter((c) => (c.value as number) >= 25)
  const shortOf = (key: string): string => BIAS_DEFS.find((d) => d.key === key)?.short ?? key
  const biasRegion =
    biasDown.length > 0 && minComp
      ? `${shortOf(minComp.key)}超跌`
      : biasUp.length > 0 && maxComp
        ? `${shortOf(maxComp.key)}超买`
        : '中性'
  const bias300Latest = latestPctOf(biasAll.get('000300.SH') ?? [])
  const biasComp = (key: string): MarketTempComponent | undefined => biasComponents.find((c) => c.key === key)
  const biasSem = (() => {
    if (validBiasComps.length === 0) return '暂无 BIAS250 数据。'
    if (biasDown.length > 0 && minComp) {
      const rest = validBiasComps.filter((c) => c.key !== minComp.key)
      const restText = rest.map((c) => `${shortOf(c.key)} ${Number(c.value).toFixed(1)}%`).join('、')
      return `${shortOf(minComp.key)} BIAS250 ${Number(minComp.value).toFixed(1)}% 超跌；${restText} 未超跌。`
    }
    if (biasUp.length > 0 && maxComp) {
      const rest = validBiasComps.filter((c) => c.key !== maxComp.key)
      const restText = rest.map((c) => `${shortOf(c.key)} ${Number(c.value).toFixed(1)}%`).join('、')
      return `${shortOf(maxComp.key)} BIAS250 ${Number(maxComp.value).toFixed(1)}% 超买；${restText} 未超买。`
    }
    return `各指数 BIAS250 未触发超跌/超买阈值（≤−20% / ≥+25%）：300 ${biasComp('bias300')?.value?.toFixed(1) ?? '—'}%、全指 ${biasComp('bias985')?.value?.toFixed(1) ?? '—'}%。`
  })()
  const biasChartSeries: MarketTempSeries[] = BIAS_DEFS.filter((d) => d.inChart).map((d) => {
    const pts = biasAll.get(d.code) ?? []
    return seriesOf(d.key, `${d.label} BIAS250（%）`, toPctPoints(pts))
  })
  const biasEpisodes: MarketTempEpisode[] = [
    ['2016-01-27', 'down'],
    ['2018-10-18', 'down'],
    ['2022-04-26', 'down'],
    ['2024-02-05', 'down'],
    ['2021-02-10', 'up'],
  ].map(([day, dir]) => {
    let val: number | null = null
    for (const d of BIAS_DEFS) {
      const v = valueOnDate(biasAll.get(d.code) ?? [], day)
      if (v === null) continue
      if (val === null) val = v
      else if (dir === 'down') val = Math.min(val, v)
      else val = Math.max(val, v)
    }
    return { date: day, value: val, label: null }
  })
  cards.push(
    card('bias', {
      name: '250日乖离（多指数）',
      groupKey: 'position',
      region: biasRegion,
      value: bias300Latest.value,
      unit: '%',
      pct: bias300Latest.pct,
      term: null,
      termLabel: null,
      period: bias300Latest.date,
      sem: biasSem,
      caveat: '深负乖离 100% 含于 MA200 下方，是 MA200 内的深度细化，不宣称独立增量；跨指数方向一致、幅度异。',
      episodes: biasEpisodes,
      eventNote: null,
      mode: 'raw',
      daily: true,
      bands: [
        { from: -999, to: -20, tone: 'cold' },
        { from: 25, to: 999, tone: 'warm' },
      ],
      thresholds: [-20, 25],
      series: biasChartSeries,
      components: biasComponents,
      sourceNote:
        '日频真实数据：BIAS250 =（收盘 / 250 日均线 − 1）× 100，250 日均线含当日；覆盖 300 / 全指 / 创业板 / 500 / 上证 / 800（指数日线长历史，含上市前回溯段）；图内 300 主线 + 全指 / 创业板细线；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: '乖离',
    }),
  )

  // -------------------------------------------------------------------------
  // 7) 全指 vs 300 背离哨兵（位置/事件）
  // -------------------------------------------------------------------------
  const bias300 = biasAll.get('000300.SH') ?? []
  const bias985 = biasAll.get('000985.CSI') ?? []
  const sentRaw: SeriesPoint[] = []
  {
    const m985 = new Map(bias985.map((p) => [p.date, p.value] as const))
    for (const p of bias300) {
      const v985 = m985.get(p.date)
      if (p.value !== null && v985 !== null && v985 !== undefined) sentRaw.push({ date: p.date, value: v985 - p.value })
    }
  }
  const sentPts = rollingPercentile(sentRaw, DAILY_PCT_WINDOW)
  const sentLatest = latestPctOf(sentPts)
  const sentRegion = sentLatest.value !== null && sentLatest.value <= -5 ? '背离' : '无明显背离'
  cards.push(
    card('sentinel', {
      name: '全指 vs 300 背离哨兵',
      groupKey: 'position',
      region: sentRegion,
      value: sentLatest.value,
      unit: 'pp',
      pct: sentLatest.pct,
      term: null,
      termLabel: null,
      period: sentLatest.date,
      sem:
        sentLatest.value === null
          ? '暂无乖离差数据。'
          : sentLatest.value <= -5
            ? `全指−300 乖离差 ${sentLatest.value.toFixed(1)}pp（≤−5pp），小微盘相对大盘显著走弱（背离）。`
            : `全指−300 乖离差 ${sentLatest.value.toFixed(1)}pp，小微盘与大盘未显著背离。`,
      caveat: '2024-02 型背离（全指 −22.5 vs 300 −15）捕捉小微盘流动性危机；上证/300 会低估全市场痛苦；描述性。',
      episodes: [epOf(sentRaw, '2024-02-05', '背离')],
      eventNote: null,
      mode: 'raw',
      daily: true,
      bands: [{ from: -999, to: -5, tone: 'warm' }],
      thresholds: [-5],
      series: [seriesOf('sentinel', '全指−300 乖离差（pp）', toPctPoints(sentPts))],
      components: [],
      sourceNote: '日频真实数据：中证全指 BIAS250 − 沪深300 BIAS250（百分点，2006-01 起）；分位为滚动 5 年（1250 个交易日）中位秩。',
      summaryLabel: null,
    }),
  )

  // -------------------------------------------------------------------------
  // 8) 新发偏股基金（位置/事件）
  // -------------------------------------------------------------------------
  const fundRows = tableExists(db, 'raw_market_new_fund_monthly')
    ? (db
        .prepare(
          `SELECT month, n_equity_shareclasses, shares_equity_yi FROM (
             SELECT month, n_equity_shareclasses, shares_equity_yi,
                    ROW_NUMBER() OVER (PARTITION BY month ORDER BY revision DESC) AS rn
               FROM raw_market_new_fund_monthly
           ) WHERE rn = 1 ORDER BY month`,
        )
        .all() as Array<{ month: string; n_equity_shareclasses: number | null; shares_equity_yi: number | null }>)
    : []
  const fundRaw: SeriesPoint[] = fundRows.map((r) => ({
    date: String(r.month),
    value: r.shares_equity_yi !== null && Number.isFinite(Number(r.shares_equity_yi)) ? Number(r.shares_equity_yi) : null,
  }))
  const fundPts = rollingPercentile(fundRaw, MONTHLY_PCT_WINDOW)
  const fundLatest = latestPctOf(fundPts)
  const fundRegion = fundLatest.value !== null && fundLatest.value <= 150 ? '冰点' : fundLatest.value !== null && fundLatest.value >= 900 ? '日光' : '常温'
  let fundEventNote: string | null = null
  if (tableExists(db, 'raw_market_new_fund_em_monthly')) {
    const em = db
      .prepare(
        `SELECT month, n_1day_funds, shares_1day_yi, shares_equity_yi FROM (
           SELECT month, n_1day_funds, shares_1day_yi, shares_equity_yi,
                  ROW_NUMBER() OVER (PARTITION BY month ORDER BY revision DESC) AS rn
             FROM raw_market_new_fund_em_monthly
         ) WHERE rn = 1 ORDER BY month`,
      )
      .all() as Array<{ month: string; n_1day_funds: number | null; shares_1day_yi: number | null; shares_equity_yi: number | null }>
    const total1d = em.reduce((n, r) => n + Number(r.n_1day_funds ?? 0), 0)
    const shares1d = em.reduce((n, r) => n + Number(r.shares_1day_yi ?? 0), 0)
    const lastEm = em.length ? em[em.length - 1] : null
    if (em.length) {
      const top = tableExists(db, 'raw_market_new_fund_em_top')
        ? (db
            .prepare(
              `SELECT fund_base_name, shares_yi, establish_date FROM raw_market_new_fund_em_top
                WHERE is_1day = 1 ORDER BY shares_yi DESC, fund_code LIMIT 1`,
            )
            .get() as { fund_base_name: string | null; shares_yi: number | null; establish_date: string | null } | undefined)
        : undefined
      fundEventNote =
        `东财精分（2023-01 ~ ${lastEm?.month ?? '—'}，去重）：一日售罄 ${total1d} 只 / ${shares1d.toFixed(1)} 亿份` +
        (lastEm ? `；最近月 ${lastEm.month} ${Number(lastEm.n_1day_funds ?? 0)} 只 / ${Number(lastEm.shares_1day_yi ?? 0).toFixed(2)} 亿份` : '') +
        (top ? `；单只最大一日售罄 ${top.fund_base_name ?? '—'} ${top.shares_yi !== null ? Number(top.shares_yi).toFixed(1) : '—'} 亿份` : '') +
        '。'
    }
  }
  cards.push(
    card('newfund', {
      name: '新发偏股基金',
      groupKey: 'position',
      region: fundRegion,
      value: fundLatest.value,
      unit: '亿份',
      pct: fundLatest.pct,
      term: null,
      termLabel: null,
      period: fundLatest.date,
      sem:
        fundLatest.value === null
          ? '暂无新发基金数据。'
          : fundRegion === '冰点'
            ? `新发偏股基金月发行份额 ${fundLatest.value.toFixed(1)} 亿份（${fundLatest.date}），处于历史低位（冰点）；冰点后仍可能磨底很久，属居民风险偏好反向情绪描述。`
            : fundRegion === '日光'
              ? `新发偏股基金月发行份额 ${fundLatest.value.toFixed(1)} 亿份（${fundLatest.date}），处于历史高位（日光/亢奋）；发行热是同步/滞后情绪，不是精确时点。`
              : `新发偏股基金月发行份额 ${fundLatest.value.toFixed(1)} 亿份（${fundLatest.date}），位于常态区间（150–900 亿份）。`,
      caveat:
        '冰点后仍可磨底很久（2022–24 近两年）；滞后/同步非领先；「好做不好发、好发不好做」是经验律非精确时点。Tushare 股票型+混合型宽口径（含偏债混合），2026-11 起 issue_amount 上游未回填，最新完整值为 2026-10。',
      episodes: [
        epOfMonth(fundRaw, '2015-06', '日光'),
        epOfMonth(fundRaw, '2021-02', '日光'),
        epOfMonth(fundRaw, '2022-04', '冰点'),
        epOfMonth(fundRaw, '2024-02', '冰点'),
      ],
      eventNote: fundEventNote,
      mode: 'raw',
      daily: false,
      bands: [
        { from: 0, to: 150, tone: 'cold' },
        { from: 900, to: 9999, tone: 'warm' },
      ],
      thresholds: [150, 900],
      series: [seriesOf('newfund', '新发偏股基金月发行份额（亿份）', toPctPoints(fundPts))],
      components: [],
      sourceNote:
        '月频真实数据：Tushare 基金列表按成立月汇总股票型+混合型发行份额（1998-03 ~ 2026-12；有效金额至 2026-10）；分位为滚动 5 年（60 个有效月）中位秩；东财精分（2023+，去重）与一日售罄仅作事件注记。',
      summaryLabel: '基金',
    }),
  )

  // -------------------------------------------------------------------------
  // 9) 回购预案金额（位置/事件）
  // -------------------------------------------------------------------------
  const buyRows = tableExists(db, 'raw_repurchase_monthly')
    ? (db
        .prepare(
          `SELECT month, plan_amount_yi, n_board_plan FROM (
             SELECT month, plan_amount_yi, n_board_plan, ROW_NUMBER() OVER (PARTITION BY month ORDER BY revision DESC) AS rn
               FROM raw_repurchase_monthly
           ) WHERE rn = 1 ORDER BY month`,
        )
        .all() as Array<{ month: string; plan_amount_yi: number | null; n_board_plan: number | null }>)
    : []
  const buyByMonth = new Map(
    buyRows.map((r) => [String(r.month), r.plan_amount_yi !== null && Number.isFinite(Number(r.plan_amount_yi)) ? Number(r.plan_amount_yi) : 0] as const),
  )
  const buyRaw: SeriesPoint[] = []
  {
    const maxMonth = buyRows.length ? String(buyRows[buyRows.length - 1].month) : null
    if (maxMonth) {
      const [y, m] = maxMonth.split('-').map(Number)
      for (let yy = 2005; yy <= y; yy++) {
        for (let mm = 1; mm <= 12; mm++) {
          if (yy === y && mm > m) break
          const key = `${yy}-${pad2(mm)}`
          buyRaw.push({ date: key, value: buyByMonth.get(key) ?? 0 })
        }
      }
    }
  }
  const buyPts = rollingPercentile(buyRaw, MONTHLY_PCT_WINDOW)
  const buyLatest = latestPctOf(buyPts)
  const buyRegion = buyLatest.value !== null && buyLatest.value >= 150 ? '回购潮' : '常温'
  const buyPartial = isPartialMonth(buyLatest.date, now)
  cards.push(
    card('buyback', {
      name: '回购预案潮',
      groupKey: 'position',
      region: buyRegion,
      value: buyLatest.value,
      unit: '亿元',
      pct: buyLatest.pct,
      term: null,
      termLabel: null,
      period: buyLatest.date,
      sem:
        buyLatest.value === null
          ? '暂无回购预案数据。'
          : buyRegion === '回购潮'
            ? `回购预案金额 ${buyLatest.value.toFixed(1)} 亿元（${buyLatest.date}${buyPartial ? '，当月尚未完整' : ''}），达到回购潮阈值（≥150 亿元）。`
            : `回购预案金额 ${buyLatest.value.toFixed(1)} 亿元（${buyLatest.date}${buyPartial ? '，当月尚未完整' : ''}），未到 150 亿元回购潮阈值。`,
      caveat:
        '事件级稀疏、难连续化；回购预案金额占市值比小、信号强度有限；预案≠实施。口径为预案公告金额（Tushare ann_date + proc=预案），不用东财「最新公告」口径（最新公告日会低估预案潮首次公告月）。',
      episodes: [epOfMonth(buyRaw, '2018-10', '回购潮'), epOfMonth(buyRaw, '2024-02', '回购潮'), epOfMonth(buyRaw, '2024-09', '回购潮')],
      eventNote: null,
      disclosure:
        '底部月重要股东仍可能净减持（2018-10 −61.47 亿股、2024-02 −24.89 亿股），本卡不以净增持为信号。',
      mode: 'raw',
      daily: false,
      bands: [{ from: 150, to: 9999, tone: 'cold' }],
      thresholds: [150],
      series: [seriesOf('buyback', '回购预案金额（亿元）', toPctPoints(buyPts))],
      components: [],
      sourceNote:
        '月频真实数据：Tushare repurchase 按公告日 ann_date 归月、proc=预案 的 amount 合计（2005-06 ~ 2026-12 有记录 228 个月；无记录月份按 0）；分位为滚动 5 年（60 个月）中位秩。',
      summaryLabel: null,
    }),
  )

  const groups: MarketTempGroup[] = [
    { key: 'emotion', name: '情绪 / 广度', items: ['turnover', 'break'] },
    { key: 'valuation', name: '估值 / 利差', items: ['pb', 'diverp', 'spread'] },
    { key: 'position', name: '位置 / 事件', items: ['bias', 'sentinel', 'newfund', 'buyback'] },
  ]
  const summaryDefs: Array<[string, string]> = [
    ['turnover', '换手'],
    ['break', '破净'],
    ['pb', 'PB'],
    ['spread', '利差'],
    ['newfund', '基金'],
    ['bias', '乖离'],
  ]
  const byKey = new Map(cards.map((c) => [c.key, c] as const))
  const summary: MarketTempSummaryItem[] = []
  for (const [key, label] of summaryDefs) {
    const c = byKey.get(key)
    if (!c) continue
    const region = key === 'break' && c.region.startsWith('偏高') ? '偏高' : c.region
    summary.push({ key, label, region, tone: c.regionTone })
  }
  const dates = cards
    .map((c) => c.period)
    .filter((p): p is string => Boolean(p) && /^\d{4}-\d{2}(-\d{2})?$/.test(p as string))
    .sort()
  const asOf = dates.length ? dates[dates.length - 1] : null
  const compInput = compositeInputs(db)
  const composite = compInput ? computeMarketComposite(compInput) : null
  return {
    generatedAt: nowLocal(now),
    asOf,
    groups,
    cards,
    summary,
    composite,
    relationNote:
      '与现有系统的关系：换手与两融/ERP 部分独立；乖离为 MA200 下方内的深度细化（不宣称独立增量）；股息率 ERP 与盈利收益率 ERP 同族互补。',
    footerNote: `市场面辅助描述层，不进可执行层；是否升级 v3 由主人裁决。真实数据（项目库与备料，截至 ${asOf ?? '—'}）；分位为滚动 5 年中位秩（日频 1250 个有效交易日 / 月频 60 个有效月）。`,
  }
}
