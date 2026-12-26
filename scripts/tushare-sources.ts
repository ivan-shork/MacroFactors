/**
 * Tushare 数据源（Node/TS 直连 api.tushare.pro，不依赖 Python）。
 * 仅使用当前 Token 实测可用的接口；不调用无权限的 yc_cb / limit_list_d。
 *
 * 关键约束（来自数据分析师实测）：
 * - 单次返回行数上限：index_dailybasic 3000、margin/daily_info ~4000、daily/stk_limit/daily_basic ~6000 → 必须翻页；
 * - 频控：shibor_lpr 1 次/小时 → 单次全量调用，冷却期内不调用，失败回退 akshare；
 * - 月/季频宏观接口只给终值、无 vintage、无发布日 → 发布日由 release.ts 的发布日历解析（估算只升不降、实际优先）；
 * - 单位保持源单位（两融元、daily_info 亿元、index_daily 千元），列级单位见 column_meta，统一口径见 *_yi 列；
 * - 增量：日历驱动补洞（scripts/incremental.ts），至少回看 30 个交易日；两融固定拉到 T−1。
 */
import { GateError, ingestMacroPoints, ingestRawRows, latestDateInTable, tableExists, type MacroPoint, type RawGate, type Row } from './ingest'
import { RateLimitError, TushareClient, minMaxOf, rowsFrom } from './tushare'
import { addDays, compactDate, monthFromIndex, monthIndex, normDateCompact, normalizeMonth, pad2, parseLocalDateTime, toNumberOrNull } from './util'
import { expectedUpto, openDays } from './validate'
import { planIncrementalStart, presentDates } from './incremental'
import { oldestOpenGapKey, syncGapSet } from './gaps'
import { runFreeSource } from './python'
import { aggregateRepurchaseMonthly, monthBounds, planRepurchaseMonths, REPURCHASE_MONTHLY_FIELDS } from './repurchase'
import { upsertRelease, type ReleaseEntry } from './release'
import type { ColumnRule, RawCheck, SourceContext, SourceDef, SourceRunResult, ValidationConfig } from './types'

// ---------------------------------------------------------------------------
// 字段列表（与 Tushare 文档/实测一致）。表结构以这里的清单为准，不随接口返回的 fields 变化。
// ---------------------------------------------------------------------------
const F = {
  trade_cal: 'exchange,cal_date,is_open,pretrade_date',
  cn_schedule: 'month,publish_date,title,issuing_org,data_api',
  index_dailybasic:
    'ts_code,trade_date,total_mv,float_mv,total_share,float_share,free_share,turnover_rate,turnover_rate_f,pe,pe_ttm,pb',
  index_daily: 'ts_code,trade_date,close,open,high,low,pre_close,change,pct_chg,vol,amount',
  cn_m: 'month,m0,m0_yoy,m0_mom,m1,m1_yoy,m1_mom,m2,m2_yoy,m2_mom',
  cn_cpi: 'month,nt_val,nt_yoy,nt_mom,nt_accu,town_val,town_yoy,town_mom,town_accu,cnt_val,cnt_yoy,cnt_mom,cnt_accu',
  cn_ppi:
    'month,ppi_yoy,ppi_mp_yoy,ppi_mp_qm_yoy,ppi_mp_rm_yoy,ppi_mp_p_yoy,ppi_cg_yoy,ppi_cg_f_yoy,ppi_cg_c_yoy,ppi_cg_adu_yoy,ppi_cg_dcg_yoy,' +
    'ppi_mom,ppi_mp_mom,ppi_mp_qm_mom,ppi_mp_rm_mom,ppi_mp_p_mom,ppi_cg_mom,ppi_cg_f_mom,ppi_cg_c_mom,ppi_cg_adu_mom,ppi_cg_dcg_mom,' +
    'ppi_accu,ppi_mp_accu,ppi_mp_qm_accu,ppi_mp_rm_accu,ppi_mp_p_accu,ppi_cg_accu,ppi_cg_f_accu,ppi_cg_c_accu,ppi_cg_adu_accu,ppi_cg_dcg_accu',
  cn_pmi: [
    'month',
    'pmi010000', 'pmi010100', 'pmi010200', 'pmi010300', 'pmi010400', 'pmi010401', 'pmi010402', 'pmi010403',
    'pmi010500', 'pmi010501', 'pmi010502', 'pmi010503', 'pmi010600', 'pmi010601', 'pmi010602', 'pmi010603',
    'pmi010700', 'pmi010701', 'pmi010702', 'pmi010703', 'pmi010800', 'pmi010801', 'pmi010802', 'pmi010803',
    'pmi010900', 'pmi011000', 'pmi011100', 'pmi011200', 'pmi011300', 'pmi011400', 'pmi011500', 'pmi011600',
    'pmi011700', 'pmi011800', 'pmi011900', 'pmi020100', 'pmi020101', 'pmi020102', 'pmi020200', 'pmi020201',
    'pmi020202', 'pmi020300', 'pmi020301', 'pmi020302', 'pmi020400', 'pmi020401', 'pmi020402', 'pmi020500',
    'pmi020501', 'pmi020502', 'pmi020600', 'pmi020601', 'pmi020602', 'pmi020700', 'pmi020800', 'pmi020900',
    'pmi021000', 'pmi030000',
  ].join(','),
  cn_gdp: 'quarter,gdp,gdp_yoy,pi,pi_yoy,si,si_yoy,ti,ti_yoy',
  margin: 'trade_date,exchange_id,rzye,rzmre,rzche,rqye,rqmcl,rzrqye,rqyl',
  daily_info:
    'trade_date,ts_code,ts_name,com_count,total_share,float_share,total_mv,float_mv,amount,vol,trans_count,pe,tr,exchange',
  daily: 'ts_code,trade_date,open,high,low,close,pre_close,change,pct_chg,vol,amount',
  stk_limit: 'trade_date,ts_code,up_limit,down_limit',
  daily_basic:
    'ts_code,trade_date,close,turnover_rate,turnover_rate_f,volume_ratio,pe,pe_ttm,pb,ps,ps_ttm,dv_ratio,dv_ttm,total_share,float_share,free_share,total_mv,circ_mv',
  repurchase: 'ts_code,ann_date,end_date,proc,exp_date,vol,amount,high_limit,low_limit',
} as const

// ---------------------------------------------------------------------------
// 公共辅助
// ---------------------------------------------------------------------------
const NO_TOKEN =
  '未设置环境变量 TUSHARE_TOKEN，无法调用 Tushare 接口。请先在终端设置 TUSHARE_TOKEN 后重新运行 npm run sync（Token 仅从环境变量读取，不会写入数据库或日志）'

function requireClient(ctx: SourceContext): TushareClient {
  if (!ctx.client) throw new Error(NO_TOKEN)
  return ctx.client
}

function rawCheck(table: string, dateCol: string, keyCols: string[], extra: Partial<RawCheck> = {}): RawCheck {
  return { table, dateCol, keyCols, continuity: 'none', ...extra }
}

function range(col: string, min?: number, max?: number, maxNullRate?: number, label?: string): ColumnRule {
  return { col, min, max, maxNullRate, label }
}

function gateOf(
  minRows: number,
  maxNullRate?: Record<string, number>,
  ranges?: RawGate['ranges'],
  since?: { col: string; from: string },
): RawGate {
  // 宏观接口的早期历史有大量空值（如 1978–1990 年代），空值率与值域只看现代样本（since 以后）
  return { minRows, maxNullRate, ranges, filter: since ? (row: Row) => String(row[since.col] ?? '') >= since.from : undefined }
}

const SINCE_2010_M = { col: 'month', from: '201001' }
const SINCE_2010_Q = { col: 'quarter', from: '2010Q1' }

function maxOf(rows: Row[], col: string): string | null {
  const mm = minMaxOf(rows, col)
  return mm.max
}

/** 扫描窗口的起点：最近 n 个交易日里的第一天（没有交易日历时退回 45 个自然日前） */
function scanStart(db: SourceContext['db'], now: Date, tradingDays: number): string {
  const cal = openDays(db, compactDate(now))
  return cal.length > tradingDays ? cal[cal.length - 1 - tradingDays] : addDays(compactDate(now), -45)
}

// ---------------------------------------------------------------------------
// 1) trade_cal 交易日历（按年拉取，避免 offset 分页不确定性）
// ---------------------------------------------------------------------------
const tradeCalSource: SourceDef = {
  key: 'trade_cal',
  apiName: 'trade_cal',
  requiresToken: true,
  rawTables: [{ table: 'raw_trade_cal', keyCols: ['exchange', 'cal_date'], dateCol: 'cal_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_trade_cal', 'cal_date', ['exchange', 'cal_date'], {
        rules: [range('is_open', 0, 1, 0)],
      }),
    ],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const fields = F.trade_cal.split(',')
    const curYear = ctx.now.getFullYear()
    const last = ctx.opts.full ? null : latestDateInTable(ctx.db, 'raw_trade_cal', 'cal_date')
    const startYear = last ? Number(last.slice(0, 4)) : 2005
    const allRows: Row[] = []
    let calls = 0
    for (let y = startYear; y <= curYear; y++) {
      const r = await client.request('trade_cal', { exchange: 'SSE', start_date: `${y}0101`, end_date: `${y}1231` }, F.trade_cal)
      calls++
      allRows.push(...rowsFrom(r.fields.length ? r.fields : fields, r.items))
    }
    const res = ingestRawRows(ctx.db, {
      table: 'raw_trade_cal',
      keyCols: ['exchange', 'cal_date'],
      fields,
      rows: allRows,
      source: 'tushare:trade_cal',
      ingestTime: ctx.startedAt,
      gate: gateOf(200, { is_open: 0 }, [{ col: 'is_open', min: 0, max: 1 }]),
    })
    return {
      status: 'ok',
      rowCount: allRows.length,
      inserted: res.inserted,
      fetchedMaxDate: maxOf(allRows, 'cal_date'),
      notes: { calls, years: `${startYear}-${curYear}`, revised: res.revised },
    }
  },
}

// ---------------------------------------------------------------------------
// 1b) cn_schedule 统计局官方发布日程（只保留当年，须年内抓取留存）→ release_calendar
// ---------------------------------------------------------------------------
const SCHEDULE_SERIES: Array<{ match: RegExp; series: string }> = [
  { match: /^居民消费价格指数月度报告$/, series: 'cpi' },
  { match: /^工业生产者价格指数月度报告$/, series: 'ppi' },
  { match: /^采购经理指数月度报告$/, series: 'pmi' },
  { match: /^规模以上工业生产月度报告$/, series: 'industrial_va' },
  { match: /^工业经济效益月度报告$/, series: 'industrial_profit' },
  { match: /^国民经济运行情况$/, series: 'gdp' },
]

/** 由发布月（YYYYMM）与发布日推断数据期 */
function schedulePeriod(series: string, month: unknown, publishDate: string): string | null {
  const mm = String(month ?? '')
  if (!/^\d{6}$/.test(mm)) return null
  const y = Number(mm.slice(0, 4))
  const m = Number(mm.slice(4, 6))
  if (m < 1 || m > 12) return null
  const thisMonth = `${y}-${pad2(m)}`
  if (series === 'gdp') {
    // 国民经济运行情况每月都发，但只有 1/4/7/10 月那次带 GDP：1 月发上年四季度
    const q = m === 1 ? 4 : m === 4 ? 1 : m === 7 ? 2 : m === 10 ? 3 : 0
    if (!q) return null
    return q === 4 ? `${y - 1}Q4` : `${y}Q${q}`
  }
  if (series === 'pmi') {
    // 发布日在月末（25 日及以后）→ 当月 PMI；月初 → 上月 PMI（如 3 月 4 日发布 2 月 PMI）
    const day = Number(publishDate.slice(6, 8))
    if (day >= 25) return thisMonth
    const idx = monthIndex(thisMonth)
    return idx === null ? null : monthFromIndex(idx - 1)
  }
  // CPI/PPI、工业增加值、工业企业利润：次月发布上月数据（3 月发布 1—2 月）
  const idx = monthIndex(thisMonth)
  return idx === null ? null : monthFromIndex(idx - 1)
}

export function scheduleToRelease(rows: Row[]): ReleaseEntry[] {
  const out: ReleaseEntry[] = []
  for (const r of rows) {
    const title = String(r.title ?? '').trim()
    const def = SCHEDULE_SERIES.find((s) => s.match.test(title))
    if (!def) continue
    const date = normDateCompact(String(r.publish_date ?? ''))
    if (!date) continue
    const period = schedulePeriod(def.series, r.month, date)
    if (!period) continue
    out.push({ series: def.series, period, publishDate: date, isEst: false, origin: 'cn_schedule', evidence: title })
  }
  return out
}

const cnScheduleSource: SourceDef = {
  key: 'cn_schedule',
  apiName: 'cn_schedule',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_schedule', keyCols: ['month', 'publish_date', 'title'], dateCol: 'publish_date' }],
  validation: {
    rowDropCheck: false,
    raw: [rawCheck('raw_cn_schedule', 'publish_date', ['month', 'publish_date', 'title'])],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const fields = F.cn_schedule.split(',')
    const r = await client.request('cn_schedule', {}, F.cn_schedule)
    const respFields = r.fields.length ? r.fields : fields
    const rows = rowsFrom(respFields, r.items)
    if (rows.length === 0) return { status: 'warn', rowCount: 0, notes: { message: 'cn_schedule 未返回当年日程' } }
    const res = ingestRawRows(ctx.db, {
      table: 'raw_cn_schedule',
      keyCols: ['month', 'publish_date', 'title'],
      fields,
      rows,
      source: 'tushare:cn_schedule',
      ingestTime: ctx.startedAt,
      indexCols: [['publish_date']],
      gate: gateOf(20),
    })
    const entries = scheduleToRelease(rows)
    const ups = upsertRelease(ctx.db, entries, ctx.startedAt)
    const bySeries: Record<string, number> = {}
    for (const e of entries) bySeries[e.series] = (bySeries[e.series] ?? 0) + 1
    return {
      status: 'ok',
      rowCount: rows.length,
      inserted: res.inserted,
      fetchedMaxDate: maxOf(rows, 'publish_date'),
      notes: { mapped: entries.length, bySeries, release: ups, message: `统计局 ${ctx.now.getFullYear()} 年官方发布日程已留存（mapped ${entries.length} 条）` },
    }
  },
}

// ---------------------------------------------------------------------------
// 2) 指数估值 / 指数日线（按 ts_code 翻页；增量 = 日历驱动 + 30 个交易日修订窗口）
// ---------------------------------------------------------------------------
const INDEX_BASIC_CODES = ['000300.SH', '000905.SH', '000852.SH', '000985.CSI', '399006.SZ', '000016.SH']
const INDEX_DAILY_CODES = ['000300.SH', '000905.SH', '000852.SH', '000985.CSI', '399006.SZ']

async function runIndexSource(
  ctx: SourceContext,
  opts: { api: 'index_dailybasic' | 'index_daily'; table: string; fields: string; codes: string[]; pageSize: number; defaultStart: string; gate: RawGate },
): Promise<SourceRunResult> {
  const client = requireClient(ctx)
  const endDate = compactDate(ctx.now)
  const fields = opts.fields.split(',')
  const db = ctx.db
  const exists = tableExists(db, opts.table)
  const allRows: Row[] = []
  let pages = 0
  let unexpected = 0
  const perCode: Record<string, { rows: number; min: string | null; max: string | null }> = {}
  for (const code of opts.codes) {
    let start = opts.defaultStart
    if (!ctx.opts.full && exists) {
      const lastRow = db.prepare(`SELECT MAX(trade_date) AS m FROM "${opts.table}" WHERE ts_code = ?`).get(code) as
        | { m: string | null }
        | undefined
      if (lastRow?.m) {
        const present = presentDates(db, `SELECT DISTINCT trade_date AS d FROM "${opts.table}" WHERE ts_code = ?`, [code])
        start = planIncrementalStart(db, {
          full: false,
          now: ctx.now,
          defaultStart: opts.defaultStart,
          lastDate: String(lastRow.m),
          overlapTradingDays: 30,
          scanTradingDays: 250,
          presentDates: present,
        })
      }
    }
    const r = await client.requestAll(opts.api, { ts_code: code, start_date: start, end_date: endDate }, opts.fields, opts.pageSize, {
      maxPages: 20,
    })
    pages += r.pages
    if (r.fields.length) unexpected += r.fields.filter((f) => !fields.includes(f)).length
    const rows = rowsFrom(r.fields.length ? r.fields : fields, r.items)
    const mm = minMaxOf(rows, 'trade_date')
    perCode[code] = { rows: rows.length, min: mm.min, max: mm.max }
    allRows.push(...rows)
  }
  const res = ingestRawRows(db, {
    table: opts.table,
    keyCols: ['ts_code', 'trade_date'],
    fields,
    rows: allRows,
    source: `tushare:${opts.api}`,
    ingestTime: ctx.startedAt,
    indexCols: [['trade_date']],
    gate: opts.gate,
  })
  return {
    status: unexpected ? 'warn' : 'ok',
    rowCount: allRows.length,
    inserted: res.inserted,
    fetchedMaxDate: maxOf(allRows, 'trade_date'),
    notes: { pages, perCode, revised: res.revised, ...(unexpected ? { unexpectedResponseFields: unexpected } : {}) },
  }
}

const indexDailyBasicSource: SourceDef = {
  key: 'index_dailybasic',
  apiName: 'index_dailybasic',
  requiresToken: true,
  rawTables: [{ table: 'raw_index_dailybasic', keyCols: ['ts_code', 'trade_date'], dateCol: 'trade_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_index_dailybasic', 'trade_date', ['ts_code', 'trade_date'], {
        continuity: 'daily',
        perKey: true,
        calendar: true,
        rules: [
          range('pe', 0, 500, 0.05),
          range('pe_ttm', 0, 500, 0.05),
          range('pb', 0, 50, 0.05),
          range('turnover_rate', 0, 100),
          range('total_mv', 0.01, 1e15, 0.01),
        ],
      }),
    ],
  },
  run: (ctx) =>
    runIndexSource(ctx, {
      api: 'index_dailybasic',
      table: 'raw_index_dailybasic',
      fields: F.index_dailybasic,
      codes: INDEX_BASIC_CODES,
      pageSize: 3000,
      defaultStart: '20050101',
      gate: gateOf(5, { pe_ttm: 0.02, total_mv: 0.005 }, [
        { col: 'pe_ttm', min: 0, max: 5000 },
        { col: 'total_mv', min: 0 },
      ]),
    }),
}

const indexDailySource: SourceDef = {
  key: 'index_daily',
  apiName: 'index_daily',
  requiresToken: true,
  rawTables: [{ table: 'raw_index_daily', keyCols: ['ts_code', 'trade_date'], dateCol: 'trade_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_index_daily', 'trade_date', ['ts_code', 'trade_date'], {
        continuity: 'daily',
        perKey: true,
        calendar: true,
        rules: [range('close', 10, 200000, 0), range('amount', 0, 1e12)],
      }),
    ],
  },
  run: (ctx) =>
    runIndexSource(ctx, {
      api: 'index_daily',
      table: 'raw_index_daily',
      fields: F.index_daily,
      codes: INDEX_DAILY_CODES,
      pageSize: 3000,
      defaultStart: '20050101',
      gate: gateOf(5, { close: 0 }, [{ col: 'close', min: 0 }]),
    }),
}

// ---------------------------------------------------------------------------
// 3) 月/季频宏观接口（全量返回，单次请求即可；数据量小，每次全量比对）
// ---------------------------------------------------------------------------
interface MacroMap {
  indicator: string
  field: string
  unit: string
  freq: 'M' | 'Q'
  /** 口径标记（可空），随 macro_raw.caliber 入库 */
  caliber?: string
}

interface MacroSourceCfg {
  api: string
  table: string
  fields: string
  keyCols: string[]
  periodOf: (row: Row) => string | null
  maps: MacroMap[]
  gate: RawGate
}

function normalizeQuarter(v: unknown): string | null {
  const m = /^(\d{4})Q([1-4])$/.exec(String(v ?? '').trim())
  return m ? `${m[1]}Q${m[2]}` : null
}

async function runMacroTushare(ctx: SourceContext, cfg: MacroSourceCfg): Promise<SourceRunResult> {
  const client = requireClient(ctx)
  // 实测：cn_m(587) / cn_cpi(515) / cn_ppi(422) / cn_pmi(263) / cn_gdp(179) 不传 limit 即返回全量
  const fields = cfg.fields.split(',')
  const r = await client.request(cfg.api, {}, cfg.fields)
  const respFields = r.fields.length ? r.fields : fields
  const unexpected = respFields.filter((f) => !fields.includes(f))
  const rows = rowsFrom(respFields, r.items)
  const rawRes = ingestRawRows(ctx.db, {
    table: cfg.table,
    keyCols: cfg.keyCols,
    fields,
    rows,
    source: `tushare:${cfg.api}`,
    ingestTime: ctx.startedAt,
    gate: cfg.gate,
  })
  // 发布日不在这里算：由发布日历统一解析（官方日程 / 保守规则，估算只升不降、实际优先）
  const points: MacroPoint[] = []
  let unmapped = 0
  for (const row of rows) {
    const period = cfg.periodOf(row)
    if (!period) {
      unmapped++
      continue
    }
    for (const m of cfg.maps) {
      points.push({ indicator: m.indicator, period, value: toNumberOrNull(row[m.field]), unit: m.unit, freq: m.freq, source: cfg.api, caliber: m.caliber ?? null })
    }
  }
  const mres = ingestMacroPoints(ctx.db, points, ctx.vintage, ctx.startedAt, ctx.release)
  return {
    status: unexpected.length ? 'warn' : 'ok',
    rowCount: rows.length,
    inserted: rawRes.inserted,
    fetchedMaxDate: maxOf(rows, cfg.keyCols[0]),
    notes: {
      rawInserted: rawRes.inserted,
      rawRevised: rawRes.revised,
      macro: mres,
      unmappedPeriods: unmapped,
      ...(unexpected.length ? { unexpectedResponseFields: unexpected } : []),
      publishDate: '发布日取自 release_calendar（当年用统计局官方日程，其余按保守规则；PIT 可得日见 v_macro_pit）',
    },
  }
}

const cnRaw = (table: string, dateCol: string, keyCols: string[], continuityStart: string, rules: ColumnRule[], continuity: 'monthly' | 'quarterly'): RawCheck =>
  rawCheck(table, dateCol, keyCols, { continuity, continuityStart, rules, rulesFrom: continuityStart })

const cnMSource: SourceDef = {
  key: 'cn_m',
  apiName: 'cn_m',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_m', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [
      cnRaw('raw_cn_m', 'month', ['month'], '2010-01', [
        range('m0_yoy', -20, 100),
        range('m1_yoy', -30, 100),
        range('m2_yoy', -10, 60),
        range('m0', 0, 1e6),
        range('m1', 0, 5e6),
        range('m2', 0, 1e7),
      ], 'monthly'),
    ],
    macro: {
      indicators: ['m0', 'm0_yoy', 'm0_mom', 'm1', 'm1_yoy', 'm1_mom', 'm2', 'm2_yoy', 'm2_mom'],
      continuity: 'M',
      continuityStart: '2010-01',
      ranges: {
        m0: { min: 0, max: 1e6 },
        m1: { min: 0, max: 5e6 },
        m2: { min: 0, max: 1e7 },
        m0_yoy: { min: -20, max: 100 },
        m1_yoy: { min: -30, max: 100 },
        m2_yoy: { min: -10, max: 60 },
        m0_mom: { min: -30, max: 50 },
        m1_mom: { min: -20, max: 20 },
        m2_mom: { min: -20, max: 20 },
      },
      maxPublishLagDays: 75,
    },
  },
  run: (ctx) =>
    runMacroTushare(ctx, {
      api: 'cn_m',
      table: 'raw_cn_m',
      fields: F.cn_m,
      keyCols: ['month'],
      periodOf: (r) => normalizeMonth(r.month),
      gate: gateOf(500, { m2: 0.05, m2_yoy: 0.1, m1_yoy: 0.02 }, [
        { col: 'm2_yoy', min: -50, max: 200 },
        { col: 'm1_yoy', min: -50, max: 200 },
      ], SINCE_2010_M),
      maps: [
        { indicator: 'm0', field: 'm0', unit: '亿元', freq: 'M' },
        { indicator: 'm0_yoy', field: 'm0_yoy', unit: '%', freq: 'M' },
        { indicator: 'm0_mom', field: 'm0_mom', unit: '%', freq: 'M' },
        { indicator: 'm1', field: 'm1', unit: '亿元', freq: 'M' },
        { indicator: 'm1_yoy', field: 'm1_yoy', unit: '%', freq: 'M' },
        { indicator: 'm1_mom', field: 'm1_mom', unit: '%', freq: 'M' },
        { indicator: 'm2', field: 'm2', unit: '亿元', freq: 'M' },
        { indicator: 'm2_yoy', field: 'm2_yoy', unit: '%', freq: 'M' },
        { indicator: 'm2_mom', field: 'm2_mom', unit: '%', freq: 'M' },
      ],
    }),
}

const cnCpiSource: SourceDef = {
  key: 'cn_cpi',
  apiName: 'cn_cpi',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_cpi', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [
      cnRaw('raw_cn_cpi', 'month', ['month'], '2010-01', [
        range('nt_val', 80, 140),
        range('nt_yoy', -10, 40),
        range('nt_mom', -10, 10),
        // 不对 nt_accu 设值域：Tushare 全国口径 nt_accu 自 2024-11 起口径混杂（近 25 个月里 23 个月是百分数），上游字段不可靠
      ], 'monthly'),
    ],
    macro: {
      // cpi_accu（nt_accu）因上游口径混杂不映射进 macro_raw；raw_cn_cpi 仍完整保留原字段
      indicators: ['cpi', 'cpi_yoy', 'cpi_mom'],
      continuity: 'M',
      continuityStart: '2010-01',
      ranges: { cpi: { min: 80, max: 140 }, cpi_yoy: { min: -10, max: 40 }, cpi_mom: { min: -10, max: 10 } },
      maxPublishLagDays: 75,
    },
  },
  run: (ctx) =>
    runMacroTushare(ctx, {
      api: 'cn_cpi',
      table: 'raw_cn_cpi',
      fields: F.cn_cpi,
      keyCols: ['month'],
      periodOf: (r) => normalizeMonth(r.month),
      gate: gateOf(450, { nt_val: 0.02, nt_yoy: 0.02 }, [{ col: 'nt_val', min: 50, max: 200 }], SINCE_2010_M),
      maps: [
        { indicator: 'cpi', field: 'nt_val', unit: '指数', freq: 'M' },
        { indicator: 'cpi_yoy', field: 'nt_yoy', unit: '%', freq: 'M' },
        { indicator: 'cpi_mom', field: 'nt_mom', unit: '%', freq: 'M' },
      ],
    }),
}

const cnPpiSource: SourceDef = {
  key: 'cn_ppi',
  apiName: 'cn_ppi',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_ppi', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [cnRaw('raw_cn_ppi', 'month', ['month'], '2010-01', [range('ppi_yoy', -30, 30), range('ppi_mom', -10, 10)], 'monthly')],
    macro: {
      indicators: ['ppi_yoy', 'ppi_mom'],
      continuity: 'M',
      continuityStart: '2010-01',
      ranges: { ppi_yoy: { min: -30, max: 30 }, ppi_mom: { min: -10, max: 10 } },
      maxPublishLagDays: 75,
    },
  },
  run: (ctx) =>
    runMacroTushare(ctx, {
      api: 'cn_ppi',
      table: 'raw_cn_ppi',
      fields: F.cn_ppi,
      keyCols: ['month'],
      periodOf: (r) => normalizeMonth(r.month),
      gate: gateOf(350, { ppi_yoy: 0.02 }, [
        { col: 'ppi_yoy', min: -100, max: 100 },
        { col: 'ppi_mom', min: -50, max: 50 },
      ], SINCE_2010_M),
      maps: [
        { indicator: 'ppi_yoy', field: 'ppi_yoy', unit: '%', freq: 'M' },
        { indicator: 'ppi_mom', field: 'ppi_mom', unit: '%', freq: 'M' },
      ],
    }),
}

const cnPmiSource: SourceDef = {
  key: 'cn_pmi',
  apiName: 'cn_pmi',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_pmi', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [
      cnRaw('raw_cn_pmi', 'month', ['month'], '2010-01', [
        range('pmi010000', 20, 80),
        range('pmi010500', 15, 85),
        range('pmi011400', 15, 85),
      ], 'monthly'),
    ],
    macro: {
      indicators: ['pmi', 'pmi_production', 'pmi_new_orders', 'pmi_finished_inventory', 'pmi_raw_inventory', 'pmi_non_mfg', 'pmi_composite'],
      continuity: 'M',
      continuityStart: '2010-01',
      ranges: {
        pmi: { min: 25, max: 75 },
        pmi_production: { min: 15, max: 85 },
        pmi_new_orders: { min: 15, max: 85 },
        pmi_finished_inventory: { min: 15, max: 85 },
        pmi_raw_inventory: { min: 15, max: 85 },
        pmi_non_mfg: { min: 20, max: 80 },
        pmi_composite: { min: 20, max: 80 },
      },
      maxPublishLagDays: 75,
    },
  },
  run: (ctx) =>
    runMacroTushare(ctx, {
      api: 'cn_pmi',
      table: 'raw_cn_pmi',
      fields: F.cn_pmi,
      keyCols: ['month'],
      periodOf: (r) => normalizeMonth(r.month),
      gate: gateOf(200, { pmi010000: 0.01 }, [{ col: 'pmi010000', min: 0, max: 100 }], SINCE_2010_M),
      // 字段映射依据 Tushare 官方文档 doc_id=325（已逐项核对实际返回 fields 顺序）
      maps: [
        { indicator: 'pmi', field: 'pmi010000', unit: '点', freq: 'M' },
        { indicator: 'pmi_production', field: 'pmi010400', unit: '点', freq: 'M' },
        { indicator: 'pmi_new_orders', field: 'pmi010500', unit: '点', freq: 'M' },
        { indicator: 'pmi_finished_inventory', field: 'pmi011400', unit: '点', freq: 'M' },
        { indicator: 'pmi_raw_inventory', field: 'pmi010700', unit: '点', freq: 'M' },
        { indicator: 'pmi_non_mfg', field: 'pmi020100', unit: '点', freq: 'M' },
        { indicator: 'pmi_composite', field: 'pmi030000', unit: '点', freq: 'M' },
      ],
    }),
}

const cnGdpSource: SourceDef = {
  key: 'cn_gdp',
  apiName: 'cn_gdp',
  requiresToken: true,
  rawTables: [{ table: 'raw_cn_gdp', keyCols: ['quarter'], dateCol: 'quarter' }],
  validation: {
    raw: [cnRaw('raw_cn_gdp', 'quarter', ['quarter'], '2010Q1', [range('gdp', 0, 2000000), range('gdp_yoy', -10, 30)], 'quarterly')],
    macro: {
      indicators: ['gdp', 'gdp_yoy'],
      continuity: 'Q',
      continuityStart: '2010Q1',
      ranges: { gdp: { min: 0, max: 2000000 }, gdp_yoy: { min: -10, max: 30 } },
      maxPublishLagDays: 120,
    },
  },
  run: (ctx) =>
    runMacroTushare(ctx, {
      api: 'cn_gdp',
      table: 'raw_cn_gdp',
      fields: F.cn_gdp,
      keyCols: ['quarter'],
      periodOf: (r) => normalizeQuarter(r.quarter),
      gate: gateOf(150, { gdp: 0.01, gdp_yoy: 0.02 }, [
        { col: 'gdp', min: 0 },
        { col: 'gdp_yoy', min: -50, max: 50 },
      ], SINCE_2010_Q),
      maps: [
        { indicator: 'gdp', field: 'gdp', unit: '亿元', freq: 'Q' },
        { indicator: 'gdp_yoy', field: 'gdp_yoy', unit: '%', freq: 'Q' },
      ],
    }),
}

// ---------------------------------------------------------------------------
// 4) margin 两融：按交易所逐日完整性；因子只用沪深；固定拉到 T−1；日历驱动补洞
// ---------------------------------------------------------------------------
const BSE_MARGIN_START = '20230213'
const MARGIN_OVERLAP_TRADING_DAYS = 30
const MARGIN_SCAN_TRADING_DAYS = 60

function marginCutoff(db: SourceContext['db'], now: Date): string | null {
  // T 日数据 T+1 约 09:05 才更新完：交易日 09:10 之前运行时，连上一交易日也不算"应已可得"
  const early = now.getHours() * 60 + now.getMinutes() < 9 * 60 + 10
  const base = addDays(compactDate(now), early ? -2 : -1)
  const days = openDays(db, base)
  return days.length ? days[days.length - 1] : null
}

/** 完整日（应有交易所齐全）的日期集合 */
const MARGIN_COMPLETE_DAYS_SQL = `SELECT trade_date AS d FROM v_margin_daily WHERE is_complete = 1`

/**
 * 量级突变检查：相邻两个完整日的融资余额合计翻倍或腰斩即拒绝入库（接口错位、量纲变化的信号）。
 * 2010–2011 年两融业务爬坡期余额从很小的基数快速放大，属真实增长：两端都达到 100 亿元以上才比较。
 */
export function marginMagnitudeViolations(series: Array<{ date: string; total: number }>): string[] {
  const out: string[] = []
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1]
    const cur = series[i]
    if (prev.total >= 1e10 && cur.total >= 1e10 && (cur.total / prev.total > 2 || cur.total / prev.total < 0.5)) {
      out.push(`${prev.date}(${(prev.total / 1e8).toFixed(0)} 亿) → ${cur.date}(${(cur.total / 1e8).toFixed(0)} 亿)`)
    }
  }
  return out
}

function assertMarginMagnitude(db: SourceContext['db'], rows: Row[], start: string): void {
  const totals = new Map<string, number>()
  const counts = new Map<string, number>()
  for (const r of rows) {
    const d = String(r.trade_date ?? '')
    counts.set(d, (counts.get(d) ?? 0) + 1)
    const v = r.rzye
    if (typeof v === 'number') totals.set(d, (totals.get(d) ?? 0) + v)
  }
  const completeDays = Array.from(totals.keys())
    .filter((d) => (counts.get(d) ?? 0) >= (d < BSE_MARGIN_START ? 2 : 3))
    .sort()
  if (completeDays.length === 0) return
  const series: Array<{ date: string; total: number }> = []
  const prevRow = db
    .prepare(`SELECT trade_date, rzye_total FROM v_margin_daily WHERE is_complete = 1 AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`)
    .get(completeDays[0]) as { trade_date: string; rzye_total: number | null } | undefined
  if (prevRow && prevRow.rzye_total) series.push({ date: prevRow.trade_date, total: prevRow.rzye_total })
  for (const d of completeDays) series.push({ date: d, total: totals.get(d) ?? 0 })
  const violations = marginMagnitudeViolations(series)
  if (violations.length) throw new GateError('raw_margin', [`融资余额合计量级突变：${violations.join('；')}`])
}

const marginSource: SourceDef = {
  key: 'margin',
  apiName: 'margin',
  requiresToken: true,
  rawTables: [{ table: 'raw_margin', keyCols: ['trade_date', 'exchange_id'], dateCol: 'trade_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_margin', 'trade_date', ['trade_date', 'exchange_id'], {
        continuity: 'daily',
        calendar: true,
        // 数据固定拉到 T−1：对"应已可得日"允许落后 1 个交易日
        tailTolerance: 1,
        rules: [
          range('rzye', 0, 5e12, 0),
          range('rzmre', 0, 2e12),
          range('rzrqye', 0, 2e14, 0),
        ],
        groupCompleteness: {
          col: 'exchange_id',
          expected: [
            { from: '20100331', keys: ['SSE', 'SZSE'] },
            { from: BSE_MARGIN_START, keys: ['SSE', 'SZSE', 'BSE'] },
          ],
          toleranceTradingDays: 2,
          label: '两融（按交易所）',
        },
      }),
    ],
  },
  run: async (ctx) => {
    if (!tableExists(ctx.db, 'raw_trade_cal')) throw new Error('缺少 raw_trade_cal，无法确定两融应拉到哪一天；请先成功同步 trade_cal')
    const client = requireClient(ctx)
    const cutoff = marginCutoff(ctx.db, ctx.now)
    if (!cutoff) throw new Error('raw_trade_cal 中没有可用交易日，请同步 trade_cal')
    const defaultStart = '20100301'
    const last = ctx.opts.full ? null : latestDateInTable(ctx.db, 'raw_margin', 'trade_date')
    const start = ctx.opts.full
      ? defaultStart
      : planIncrementalStart(ctx.db, {
          full: false,
          now: ctx.now,
          defaultStart,
          lastDate: last,
          overlapTradingDays: MARGIN_OVERLAP_TRADING_DAYS,
          scanTradingDays: MARGIN_SCAN_TRADING_DAYS,
          presentDates: tableExists(ctx.db, 'raw_margin') ? presentDates(ctx.db, MARGIN_COMPLETE_DAYS_SQL) : undefined,
          earliestGap: oldestOpenGapKey(ctx.db, 'margin'),
        })
    const r = await client.requestAll('margin', { start_date: start, end_date: cutoff }, F.margin, 4000, { maxPages: 40 })
    const fields = F.margin.split(',')
    const rows = rowsFrom(r.fields.length ? r.fields : fields, r.items)
    assertMarginMagnitude(ctx.db, rows, start)
    const res = ingestRawRows(ctx.db, {
      table: 'raw_margin',
      keyCols: ['trade_date', 'exchange_id'],
      fields,
      rows,
      source: 'tushare:margin',
      ingestTime: ctx.startedAt,
      indexCols: [['trade_date']],
      gate: gateOf(1, { rzye: 0, rzrqye: 0 }, [
        { col: 'rzye', min: 0, max: 5e12 },
        { col: 'rzmre', min: 0, max: 2e12 },
      ]),
    })
    // 不完整日进补抓队列：下一次增量从这里开始回补
    const since = scanStart(ctx.db, ctx.now, MARGIN_SCAN_TRADING_DAYS)
    const incomplete = ctx.db
      .prepare(`SELECT trade_date, exchange_count, expected_exchange_count FROM v_margin_daily WHERE is_complete = 0 AND trade_date >= ? ORDER BY trade_date`)
      .all(since) as Array<{ trade_date: string; exchange_count: number; expected_exchange_count: number }>
    const desired = new Map<string, string | null>()
    for (const d of incomplete) desired.set(d.trade_date, `交易所数据不齐（${d.exchange_count}/${d.expected_exchange_count}），披露不同步`)
    const gaps = syncGapSet(ctx.db, 'margin', desired, ctx.startedAt)
    return {
      status: 'ok',
      rowCount: rows.length,
      inserted: res.inserted,
      fetchedMaxDate: maxOf(rows, 'trade_date'),
      notes: {
        pages: r.pages,
        windowStart: start,
        cutoff,
        revised: res.revised,
        provisional: incomplete.slice(-3).map((d) => `${d.trade_date}（${d.exchange_count}/${d.expected_exchange_count}）`),
        incompleteDays: incomplete.length,
        gaps,
        message:
          incomplete.length > 0
            ? `最新数据日 ${cutoff}；${incomplete.length} 个交易日交易所数据尚不齐（已进补抓队列，下次增量自动回补）`
            : `两融已拉到 T−1（${cutoff}），最近 ${MARGIN_SCAN_TRADING_DAYS} 个交易日各交易所齐全`,
        unit: '元（源单位；亿元见 v_margin_daily.*_yi）',
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 5) daily_info 市场统计：只用稳定序列（series_meta），缺行进补抓队列，每月自动全量回补
// ---------------------------------------------------------------------------
/** 因子计算依赖的稳定序列及其起点（与 series_meta 一致） */
const DAILY_INFO_REQUIRED: Array<{ from: string; keys: string[] }> = [
  { from: '20100104', keys: ['SH_A', 'SZ_MARKET'] },
  { from: '20190102', keys: ['SH_A', 'SZ_MARKET', 'SH_MARKET'] },
]
const DAILY_INFO_OVERLAP_TRADING_DAYS = 30
const DAILY_INFO_SCAN_TRADING_DAYS = 60

function dailyInfoMissingDays(db: SourceContext['db'], since: string, upto: string): Array<{ day: string; missing: string }> {
  const cal = openDays(db, upto).filter((c) => c >= since)
  const have = new Set(
    (db.prepare(`SELECT DISTINCT trade_date || '|' || ts_code AS k FROM raw_daily_info WHERE trade_date >= ?`).all(since) as Array<{ k: string }>).map(
      (r) => r.k,
    ),
  )
  const out: Array<{ day: string; missing: string }> = []
  for (const day of cal) {
    let keys = DAILY_INFO_REQUIRED[0].keys
    for (const seg of DAILY_INFO_REQUIRED) if (seg.from <= day) keys = seg.keys
    const missing = keys.filter((k) => !have.has(`${day}|${k}`))
    if (missing.length) out.push({ day, missing: missing.join('/') })
  }
  return out
}

const dailyInfoSource: SourceDef = {
  key: 'daily_info',
  apiName: 'daily_info',
  requiresToken: true,
  fullRefreshDays: 30,
  rawTables: [{ table: 'raw_daily_info', keyCols: ['trade_date', 'ts_code'], dateCol: 'trade_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_daily_info', 'trade_date', ['trade_date', 'ts_code'], {
        continuity: 'none',
        rules: [
          // 基金类行历史上有大量 amount 为空，不对 amount 设整体空值率阈值，只做非负值域检查
          range('amount', 0, 1e6),
          range('tr', 0, 100),
          range('total_mv', 0, 1e7),
        ],
        groupCompleteness: {
          col: 'ts_code',
          expected: DAILY_INFO_REQUIRED,
          toleranceTradingDays: 2,
          label: '市场统计（稳定序列 SH_A / SZ_MARKET / SH_MARKET）',
        },
      }),
    ],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const defaultStart = '20100101'
    const table = 'raw_daily_info'
    const last = ctx.opts.full ? null : latestDateInTable(ctx.db, table, 'trade_date')
    const start = ctx.opts.full
      ? defaultStart
      : planIncrementalStart(ctx.db, {
          full: false,
          now: ctx.now,
          defaultStart,
          lastDate: last,
          overlapTradingDays: DAILY_INFO_OVERLAP_TRADING_DAYS,
          scanTradingDays: DAILY_INFO_SCAN_TRADING_DAYS,
          presentDates: tableExists(ctx.db, table)
            ? presentDates(
                ctx.db,
                `SELECT trade_date AS d FROM raw_daily_info WHERE ts_code = 'SH_A'
                   AND trade_date IN (SELECT trade_date FROM raw_daily_info WHERE ts_code = 'SZ_MARKET')`,
              )
            : undefined,
          earliestGap: oldestOpenGapKey(ctx.db, 'daily_info'),
        })
    const r = await client.requestAll('daily_info', { start_date: start, end_date: compactDate(ctx.now) }, F.daily_info, 4000, {
      maxPages: 120,
    })
    const fields = F.daily_info.split(',')
    const rows = rowsFrom(r.fields.length ? r.fields : fields, r.items)
    const res = ingestRawRows(ctx.db, {
      table,
      keyCols: ['trade_date', 'ts_code'],
      fields,
      rows,
      source: 'tushare:daily_info',
      ingestTime: ctx.startedAt,
      gate: gateOf(5),
    })
    const since = scanStart(ctx.db, ctx.now, DAILY_INFO_SCAN_TRADING_DAYS)
    const missing = dailyInfoMissingDays(ctx.db, since, expectedUpto(ctx.now))
    const gaps = syncGapSet(
      ctx.db,
      'daily_info',
      new Map(missing.map((m) => [m.day, `缺稳定序列 ${m.missing}`])),
      ctx.startedAt,
    )
    return {
      status: 'ok',
      rowCount: rows.length,
      inserted: res.inserted,
      fetchedMaxDate: maxOf(rows, 'trade_date'),
      notes: {
        pages: r.pages,
        windowStart: start,
        revised: res.revised,
        missingStableDays: missing.length,
        missing: missing.slice(0, 5).map((m) => `${m.day} 缺 ${m.missing}`),
        gaps,
        unit: 'amount 亿元 / tr % / mv 亿元（源单位）；换手率统一口径见 v_market_turnover_daily',
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 6) daily_basic 最新交易日全市场快照（换手率/PE/股息率 dv_ttm）
// ---------------------------------------------------------------------------
const dailyBasicSource: SourceDef = {
  key: 'daily_basic',
  apiName: 'daily_basic',
  requiresToken: true,
  rawTables: [{ table: 'raw_daily_basic', keyCols: ['ts_code', 'trade_date'], dateCol: 'trade_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_daily_basic', 'trade_date', ['ts_code', 'trade_date'], {
        continuity: 'none',
        rules: [
          range('close', 0.01, 100000, 0),
          range('turnover_rate', 0, 500, 0.05),
          range('dv_ttm', 0, 30, 0.5),
        ],
      }),
    ],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const endDate = compactDate(ctx.now)
    if (!tableExists(ctx.db, 'raw_trade_cal')) {
      throw new Error('缺少 raw_trade_cal，无法确定最新交易日；请先成功同步 trade_cal')
    }
    const tradeRow = ctx.db
      .prepare(`SELECT MAX(cal_date) AS d FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 AND cal_date <= ?`)
      .get(endDate) as { d: string | null } | undefined
    const td = tradeRow?.d
    if (!td) throw new Error('raw_trade_cal 中没有可用交易日，请同步 trade_cal')
    if (!ctx.opts.full && tableExists(ctx.db, 'raw_daily_basic')) {
      const has = ctx.db.prepare(`SELECT COUNT(*) AS n FROM raw_daily_basic WHERE trade_date = ?`).get(td) as { n: number }
      // 快照行数接近全市场（约 5,600 只）才算已存在；偏少的快照会在下次增量时重拉补齐
      if (has.n >= 4500) {
        return {
          status: 'ok',
          rowCount: 0,
          inserted: 0,
          fetchedMaxDate: td,
          notes: { message: `最新交易日 ${td} 的 daily_basic 快照已存在（${has.n} 行），无需更新`, upToDate: true },
        }
      }
    }
    const r = await client.requestAll('daily_basic', { trade_date: td }, F.daily_basic, 6000, { maxPages: 5 })
    if (r.items.length === 0) {
      return {
        status: 'skipped',
        rowCount: 0,
        inserted: 0,
        fetchedMaxDate: td,
        notes: { message: `交易日 ${td} 的 daily_basic 尚未发布，保留旧数据` },
      }
    }
    const fields = F.daily_basic.split(',')
    const rows = rowsFrom(r.fields.length ? r.fields : fields, r.items)
    const res = ingestRawRows(ctx.db, {
      table: 'raw_daily_basic',
      keyCols: ['ts_code', 'trade_date'],
      fields,
      rows,
      source: 'tushare:daily_basic',
      ingestTime: ctx.startedAt,
      indexCols: [['trade_date']],
      gate: gateOf(4500, { close: 0.001, turnover_rate: 0.1 }, [{ col: 'close', min: 0 }]),
    })
    return {
      status: 'ok',
      rowCount: rows.length,
      inserted: res.inserted,
      fetchedMaxDate: td,
      notes: { pages: r.pages, tradeDate: td, revised: res.revised, message: `仅落最新交易日 ${td} 快照（约 ${rows.length} 只个股）` },
    }
  },
}

// ---------------------------------------------------------------------------
// 7) shibor_lpr：单次全量调用（约 1,535 行；接口配额很低，实测被拒时提示「1 次/小时」「5 次/天」）→ 失败/冷却期回退 akshare macro_china_lpr
// ---------------------------------------------------------------------------
const LPR_COOLDOWN_MINUTES = 60
/** 冷却上限：按天配额被拒后，到配额恢复前不再调用 Tushare（最长 20 小时） */
const LPR_COOLDOWN_MAX_MS = 20 * 3600 * 1000
const LPR_FIELDS = ['trade_date', 'lpr_1y', 'lpr_5y']
/** LPR 正式发布起点（Tushare shibor_lpr 自此起约 1,535 行）。akshare 回退源多出 1991–2013 的 43 行早期报价，口径不同，不入库 */
const LPR_START = '20131025'

/** 上一次真正调用过 Tushare shibor_lpr 的时间，以及被配额拒绝时服务端建议的等待秒数（回退 akshare 的运行不算） */
function lastLprTushareAttempt(db: SourceContext['db']): { at: number; waitSeconds: number } | null {
  const rows = db
    .prepare(
      `SELECT started_at, notes FROM sync_log WHERE source = 'shibor_lpr' AND (api IS NULL OR api NOT LIKE 'validate:%' AND api NOT LIKE 'reset:%')
         AND status <> 'running' ORDER BY id DESC LIMIT 5`,
    )
    .all() as Array<{ started_at: string; notes: string | null }>
  for (const r of rows) {
    let attempted = true
    let waitSeconds = 0
    try {
      const n = JSON.parse(r.notes ?? '{}') as { tushareAttempted?: boolean; tushareRateLimitWait?: number }
      attempted = n.tushareAttempted !== false
      waitSeconds = Number(n.tushareRateLimitWait ?? 0)
    } catch {
      attempted = true
    }
    if (attempted) {
      const at = parseLocalDateTime(r.started_at)
      return at === null ? null : { at, waitSeconds: Number.isFinite(waitSeconds) ? waitSeconds : 0 }
    }
  }
  return null
}

const shiborLprSource: SourceDef = {
  key: 'shibor_lpr',
  apiName: 'shibor_lpr',
  // 没有 Token 时自动回退 akshare，所以不要求 Token
  rawTables: [{ table: 'raw_shibor_lpr', keyCols: ['trade_date'], dateCol: 'trade_date' }],
  validation: {
    raw: [
      rawCheck('raw_shibor_lpr', 'trade_date', ['trade_date'], {
        // 5 年期 LPR 2019-08 起才有：不设空值率阈值
        rules: [range('lpr_1y', 0.5, 20, 0.05), range('lpr_5y', 0.5, 20)],
      }),
    ],
    macro: {
      indicators: ['lpr_1y', 'lpr_5y'],
      continuity: 'D',
      ranges: { lpr_1y: { min: 0, max: 20 }, lpr_5y: { min: 0, max: 20 } },
      maxPublishLagDays: 1,
    },
  },
  run: async (ctx) => {
    const fields = LPR_FIELDS
    let rows: Row[] = []
    let provider = 'tushare:shibor_lpr'
    let tushareAttempted = false
    const warnings: string[] = []

    const last = ctx.client ? lastLprTushareAttempt(ctx.db) : null
    // 默认冷却 60 分钟；若上次被按更长周期（小时 / 按天）的配额拒绝，就冷却到配额恢复为止（上限 20 小时）
    const cooldownMs = last
      ? Math.min(LPR_COOLDOWN_MAX_MS, Math.max(LPR_COOLDOWN_MINUTES * 60000, last.waitSeconds * 1000))
      : LPR_COOLDOWN_MINUTES * 60000
    const cooled = last === null || ctx.now.getTime() - last.at >= cooldownMs
    let rateLimitWait = 0
    if (!ctx.client) {
      warnings.push('未配置 TUSHARE_TOKEN，直接用 akshare 回退源')
    } else if (!cooled) {
      warnings.push(
        last && last.waitSeconds > 0
          ? `频控保护：上次调用 Tushare shibor_lpr 被配额拒绝，${Math.round(cooldownMs / 60000)} 分钟内不再调用，本次用 akshare 回退源`
          : `频控保护：距上次调用 Tushare shibor_lpr 不足 ${LPR_COOLDOWN_MINUTES} 分钟，本次用 akshare 回退源`,
      )
    } else {
      tushareAttempted = true
      try {
        const client = requireClient(ctx)
        // 单次全量：约 1,535 行，低于单次上限 4,000。分页会触发第二次调用并被小时级频控拒绝（上一版 pageSize=1000 正是这样失败的）。
        const r = await client.request('shibor_lpr', { start_date: LPR_START, end_date: compactDate(ctx.now) }, '')
        const respFields = r.fields.length ? r.fields : []
        const dateField = ['date', 'trade_date', 'ann_date'].find((f) => respFields.includes(f))
        const f1 = respFields.find((f) => /^(1y|lpr_?1y|1y_lpr)$/i.test(f))
        const f5 = respFields.find((f) => /^(5y|lpr_?5y|5y_lpr)$/i.test(f))
        if (!dateField || !f1 || !f5) {
          throw new Error(`shibor_lpr 返回字段无法识别（fields=${respFields.join(',')}）`)
        }
        const di = respFields.indexOf(dateField)
        const i1 = respFields.indexOf(f1)
        const i5 = respFields.indexOf(f5)
        for (const it of r.items) {
          const d = normDateCompact(String(it[di] ?? ''))
          if (d) rows.push({ trade_date: d, lpr_1y: toNumberOrNull(it[i1]), lpr_5y: toNumberOrNull(it[i5]) })
        }
        if (rows.length < 200) throw new Error(`shibor_lpr 仅返回 ${rows.length} 行，疑似被截断`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (e instanceof RateLimitError) rateLimitWait = e.waitSeconds
        warnings.push(e instanceof RateLimitError ? `Tushare shibor_lpr 限流，改用 akshare 回退源：${msg}` : `Tushare shibor_lpr 失败，改用 akshare 回退源：${msg}`)
        rows = []
      }
    }

    if (rows.length === 0) {
      const res = await runFreeSource('lpr', [], 240000, ctx.log)
      if (!res.ok || !res.json) throw new Error(res.error || 'LPR 回退源（akshare macro_china_lpr）抓取失败')
      const raw = Array.isArray(res.json.rows) ? (res.json.rows as Array<Record<string, unknown>>) : []
      for (const r of raw) {
        const d = normDateCompact(String(r.date ?? ''))
        if (d && d >= LPR_START) rows.push({ trade_date: d, lpr_1y: toNumberOrNull(r.lpr_1y), lpr_5y: toNumberOrNull(r.lpr_5y) })
      }
      provider = 'akshare:macro_china_lpr'
    }

    const ing = ingestRawRows(ctx.db, {
      table: 'raw_shibor_lpr',
      keyCols: ['trade_date'],
      fields,
      rows,
      source: provider,
      ingestTime: ctx.startedAt,
      indexCols: [['trade_date']],
      // 5 年期 LPR 2019-08 才开始发布，之前的行 5Y 为空属正常（宏观点入库时会跳过空值）
      gate: gateOf(1400, { lpr_1y: 0.05, lpr_5y: 0.97 }, [
        { col: 'lpr_1y', min: 0.5, max: 20 },
        { col: 'lpr_5y', min: 0.5, max: 20 },
      ]),
    })
    const points: MacroPoint[] = []
    for (const row of rows) {
      // 发布日即数据日期（release 规则 same_day），period 用 YYYYMMDD
      points.push({ indicator: 'lpr_1y', period: String(row.trade_date), value: row.lpr_1y as number | null, unit: '%', freq: 'D', source: 'shibor_lpr' })
      points.push({ indicator: 'lpr_5y', period: String(row.trade_date), value: row.lpr_5y as number | null, unit: '%', freq: 'D', source: 'shibor_lpr' })
    }
    const mres = ingestMacroPoints(ctx.db, points, ctx.vintage, ctx.startedAt, ctx.release)
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount: rows.length,
      inserted: ing.inserted,
      fetchedMaxDate: maxOf(rows, 'trade_date'),
      notes: {
        provider,
        tushareAttempted,
        ...(rateLimitWait > 0 ? { tushareRateLimitWait: rateLimitWait } : {}),
        revised: ing.revised,
        macro: mres,
        warnings,
        message: `LPR ${rows.length} 期（${provider}），最新 ${maxOf(rows, 'trade_date') ?? '-'}`,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 8) limit_stats：由 daily + stk_limit 自算涨停/跌停家数（默认近 N 个交易日，窗口可调）
// ---------------------------------------------------------------------------
const limitStatsSource: SourceDef = {
  key: 'limit_stats',
  apiName: 'daily+stk_limit',
  requiresToken: true,
  rawTables: [
    { table: 'raw_daily', keyCols: ['ts_code', 'trade_date'], dateCol: 'trade_date' },
    { table: 'raw_stk_limit', keyCols: ['trade_date', 'ts_code'], dateCol: 'trade_date' },
    { table: 'limit_stats', keyCols: ['trade_date'], dateCol: 'trade_date' },
  ],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_daily', 'trade_date', ['ts_code', 'trade_date'], {
        continuity: 'daily',
        calendar: true,
        rules: [range('close', 0.01, 100000, 0.001), range('amount', 0, 1e12)],
      }),
      rawCheck('raw_stk_limit', 'trade_date', ['trade_date', 'ts_code'], {
        continuity: 'none',
        // 无涨跌幅限制的交易日 Tushare 以 999999.999/0.01 或 99999.99/0 表示，属正常口径
        rules: [range('up_limit', 0, 1e6, 0.001), range('down_limit', 0, 1e6, 0.001)],
      }),
      rawCheck('limit_stats', 'trade_date', ['trade_date'], {
        continuity: 'none',
        rules: [
          range('total_stocks', 1000, 20000, 0),
          range('up_limit_count', 0, 20000, 0),
          range('down_limit_count', 0, 20000, 0),
          range('up_limit_ratio', 0, 1),
          range('down_limit_ratio', 0, 1),
        ],
      }),
    ],
  },
  run: async (ctx) => {
    if (ctx.opts.limitDays <= 0) {
      return { status: 'skipped', rowCount: 0, inserted: 0, notes: { message: '--limit-days=0，跳过涨跌停统计' } }
    }
    if (!tableExists(ctx.db, 'raw_trade_cal')) {
      throw new Error('缺少 raw_trade_cal，无法确定交易日窗口；请先成功同步 trade_cal')
    }
    const client = requireClient(ctx)
    const endDate = compactDate(ctx.now)
    const dates = (
      ctx.db
        .prepare(
          `SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 AND cal_date <= ? ORDER BY cal_date DESC LIMIT ?`,
        )
        .all(endDate, ctx.opts.limitDays) as Array<{ cal_date: string }>
    )
      .map((r) => String(r.cal_date))
      .reverse()
    if (dates.length === 0) throw new Error('raw_trade_cal 中没有可用交易日，请同步 trade_cal')

    const existing = new Set(
      (ctx.db.prepare(`SELECT trade_date FROM limit_stats`).all() as Array<{ trade_date: string }>).map((r) => String(r.trade_date)),
    )
    const upsertStats = ctx.db.prepare(
      `INSERT OR REPLACE INTO limit_stats
        (trade_date, total_stocks, up_limit_count, down_limit_count, up_limit_ratio, down_limit_ratio, source, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const dailyFields = F.daily.split(',')
    const limitFields = F.stk_limit.split(',')
    const dayGate: RawGate = { minRows: 4000, maxNullRate: { close: 0.001, ts_code: 0 } , ranges: [{ col: 'close', min: 0 }]}
    let computed = 0
    let skippedExisting = 0
    let dailyFetched = 0
    let limitFetched = 0
    let dailyInserted = 0
    let limitInserted = 0
    const messages: string[] = []
    const perDay: Record<string, { total: number; up: number; down: number }> = {}

    for (const date of dates) {
      if (!ctx.opts.full && existing.has(date)) {
        skippedExisting++
        continue
      }
      const dres = await client.requestAll('daily', { trade_date: date }, F.daily, 6000, { maxPages: 5 })
      if (dres.items.length === 0) {
        messages.push(`${date}: daily 无数据（可能尚未发布），跳过`)
        continue
      }
      const lres = await client.requestAll('stk_limit', { trade_date: date }, F.stk_limit, 6000, { maxPages: 5 })
      if (lres.items.length === 0) {
        messages.push(`${date}: stk_limit 无数据，跳过`)
        continue
      }
      const dailyRows = rowsFrom(dres.fields.length ? dres.fields : dailyFields, dres.items)
      const limitRows = rowsFrom(lres.fields.length ? lres.fields : limitFields, lres.items)
      dailyFetched += dailyRows.length
      limitFetched += limitRows.length

      const tx = ctx.db.transaction(() => {
        const dIng = ingestRawRows(ctx.db, {
          table: 'raw_daily',
          keyCols: ['ts_code', 'trade_date'],
          fields: dailyFields,
          rows: dailyRows,
          source: 'tushare:daily',
          ingestTime: ctx.startedAt,
          indexCols: [['trade_date']],
          gate: dayGate,
        })
        const lIng = ingestRawRows(ctx.db, {
          table: 'raw_stk_limit',
          keyCols: ['trade_date', 'ts_code'],
          fields: limitFields,
          rows: limitRows,
          source: 'tushare:stk_limit',
          ingestTime: ctx.startedAt,
          indexCols: [['ts_code']],
          gate: { minRows: 4000 },
        })
        // 涨停：close >= up_limit；跌停：close <= down_limit（按 daily 中的全部个股统计）
        const limMap = new Map<string, { up: number | null; down: number | null }>()
        for (const r of limitRows) {
          limMap.set(String(r.ts_code), { up: toNumberOrNull(r.up_limit), down: toNumberOrNull(r.down_limit) })
        }
        let total = 0
        let up = 0
        let down = 0
        for (const r of dailyRows) {
          const close = toNumberOrNull(r.close)
          const lim = limMap.get(String(r.ts_code))
          if (close === null) continue
          total++
          if (!lim) continue
          if (lim.up !== null && close >= lim.up - 1e-6) up++
          if (lim.down !== null && close <= lim.down + 1e-6) down++
        }
        const upRatio = total > 0 ? Number((up / total).toFixed(6)) : null
        const downRatio = total > 0 ? Number((down / total).toFixed(6)) : null
        upsertStats.run(date, total, up, down, upRatio, downRatio, 'tushare:daily+stk_limit', ctx.startedAt)
        return { dIng, lIng, total, up, down }
      })
      const r = tx()
      dailyInserted += r.dIng.inserted
      limitInserted += r.lIng.inserted
      perDay[date] = { total: r.total, up: r.up, down: r.down }
      computed++
      existing.add(date)
    }

    const lastRow = ctx.db.prepare(`SELECT MAX(trade_date) AS d, COUNT(*) AS n FROM limit_stats`).get() as {
      d: string | null
      n: number
    }
    return {
      status: 'ok',
      rowCount: dailyFetched,
      inserted: dailyInserted + limitInserted,
      fetchedMaxDate: computed > 0 ? (dates[dates.length - 1] ?? null) : null,
      notes: {
        message:
          computed === 0
            ? `涨跌停统计已覆盖窗口内 ${skippedExisting} 个交易日（${dates[0]} ~ ${dates[dates.length - 1]}），无需更新`
            : `窗口 ${dates[0]} ~ ${dates[dates.length - 1]}：新计算 ${computed} 天，已存在 ${skippedExisting} 天`,
        limitWindowDays: ctx.opts.limitDays,
        computedDays: computed,
        skippedExistingDays: skippedExisting,
        fetched: { daily: dailyFetched, stk_limit: limitFetched },
        inserted: { raw_daily: dailyInserted, raw_stk_limit: limitInserted },
        limitStatsTotalDays: lastRow?.n ?? 0,
        perDay: computed > 0 && computed <= 10 ? perDay : undefined,
        messages: messages.length ? messages : undefined,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 9) sf_month：Tushare 社融增量（亿元）与存量期末值（万亿元），修订值；全量 299 行单次调用
//    与央行年度表（raw_pbc_afre_stock/flow）、首次发布口径（raw_pbc_afre_report）分表存放、互不覆盖
// ---------------------------------------------------------------------------
const sfMonthSource: SourceDef = {
  key: 'sf_month',
  apiName: 'sf_month',
  requiresToken: true,
  rawTables: [{ table: 'raw_tushare_sf_month', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [
      rawCheck('raw_tushare_sf_month', 'month', ['month'], {
        continuity: 'monthly',
        continuityStart: '2002-01',
        rules: [range('inc_month', -500000, 500000), range('inc_cumval', -1000000, 1000000), range('stk_endval', 0, 2000)],
      }),
    ],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const fields = ['month', 'inc_month', 'inc_cumval', 'stk_endval']
    const r = await client.request('sf_month', {}, fields.join(','))
    const respFields = r.fields.length ? r.fields : fields
    const rows = rowsFrom(respFields, r.items)
      .map((row) => ({ ...row, month: normalizeMonth(row.month) }))
      .filter((row) => row.month) as Row[]
    const res = ingestRawRows(ctx.db, {
      table: 'raw_tushare_sf_month',
      keyCols: ['month'],
      fields,
      rows,
      source: 'tushare:sf_month',
      ingestTime: ctx.startedAt,
      gate: gateOf(250, { inc_month: 0.02 }, [
        { col: 'inc_month', min: -500000, max: 500000 },
        { col: 'stk_endval', min: 0, max: 2000 },
      ]),
    })
    return {
      status: 'ok',
      rowCount: rows.length,
      inserted: res.inserted,
      fetchedMaxDate: maxOf(rows, 'month'),
      notes: {
        revised: res.revised,
        note: 'Tushare sf_month：社融增量（亿元）与存量期末值（万亿元），修订值；与央行年度表、首次发布口径分表存放，互不覆盖',
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 9) repurchase：Tushare 回购公告逐月全历史 → raw_repurchase_monthly（预案/完成分开；市场温度辅助层）
//    单次返回上限约 2000 行：月份内接近上限时按日期二分抓取，精确重复行去重后按月汇总。
// ---------------------------------------------------------------------------
function compactMs(d: string): number {
  return Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6, 8)))
}

function msCompact(ms: number): string {
  const dt = new Date(ms)
  return `${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, '0')}${String(dt.getUTCDate()).padStart(2, '0')}`
}

/** Tushare repurchase 限流 200 次/分钟：客户端全局 220ms 间隔仍可能贴近上限，每次请求完成后额外等待，确保约 350ms+/次（≤171 次/分）。 */
const REPURCHASE_PACE_MS = 360

async function fetchRepurchaseRange(client: TushareClient, startDate: string, endDate: string, depth = 0): Promise<Row[]> {
  const r = await client.request('repurchase', { start_date: startDate, end_date: endDate }, F.repurchase)
  const fields = F.repurchase.split(',')
  const rows = rowsFrom(r.fields.length ? r.fields : fields, r.items)
  await new Promise((resolve) => setTimeout(resolve, REPURCHASE_PACE_MS))
  if (rows.length >= 1900 && startDate < endDate && depth < 8) {
    const a = compactMs(startDate)
    const b = compactMs(endDate)
    const mid = Math.floor((a + b) / 2)
    if (mid < b) {
      const left = await fetchRepurchaseRange(client, startDate, msCompact(mid), depth + 1)
      const right = await fetchRepurchaseRange(client, msCompact(mid + 1), endDate, depth + 1)
      return [...left, ...right]
    }
  }
  return rows
}

const repurchaseSource: SourceDef = {
  key: 'repurchase',
  apiName: 'repurchase',
  requiresToken: true,
  rawTables: [{ table: 'raw_repurchase_monthly', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    rowDropCheck: false,
    raw: [
      rawCheck('raw_repurchase_monthly', 'month', ['month'], {
        continuity: 'none',
        rules: [
          range('n_ann_rows', 0, 100000),
          range('n_board_plan', 0, 100000),
          range('plan_amount_yi', 0, 1e6),
          range('n_completed', 0, 100000),
          range('completed_amount_yi', 0, 1e6),
          range('n_shareholder_approved', 0, 100000),
          range('n_other', 0, 100000),
        ],
      }),
    ],
  },
  run: async (ctx) => {
    const client = requireClient(ctx)
    const curMonth = `${ctx.now.getFullYear()}-${String(ctx.now.getMonth() + 1).padStart(2, '0')}`
    const latestRow = tableExists(ctx.db, 'raw_repurchase_monthly')
      ? (ctx.db.prepare(`SELECT MAX(month) AS m FROM raw_repurchase_monthly`).get() as { m: string | null } | undefined)
      : undefined
    const months = planRepurchaseMonths(latestRow?.m ?? null, curMonth, Boolean(ctx.opts.full))
    const allRows: Row[] = []
    const emptyMonths: string[] = []
    for (const month of months) {
      const bounds = monthBounds(month)
      const rows = await fetchRepurchaseRange(client, bounds.start, bounds.end)
      const key = month.replace('-', '')
      const inMonth = rows.filter((r) => (normDateCompact(String(r.ann_date ?? '')) ?? '').startsWith(key))
      if (inMonth.length === 0) {
        emptyMonths.push(month)
        continue
      }
      allRows.push(...inMonth)
    }
    if (allRows.length === 0) {
      return {
        status: 'warn',
        rowCount: 0,
        inserted: 0,
        fetchedMaxDate: null,
        notes: {
          months: months.length,
          emptyMonths: emptyMonths.slice(0, 8),
          message: `repurchase 未返回公告行（${months.length} 个月均空，保留旧数据）`,
        },
      }
    }
    const monthly = aggregateRepurchaseMonthly(allRows)
    const res = ingestRawRows(ctx.db, {
      table: 'raw_repurchase_monthly',
      keyCols: ['month'],
      fields: [...REPURCHASE_MONTHLY_FIELDS],
      rows: monthly as unknown as Row[],
      source: 'tushare:repurchase',
      ingestTime: ctx.startedAt,
      gate: gateOf(1),
    })
    return {
      status: 'ok',
      rowCount: allRows.length,
      inserted: res.inserted,
      fetchedMaxDate: monthly.length ? monthly[monthly.length - 1].month : null,
      notes: {
        months: months.length,
        filledMonths: monthly.length,
        fetchedRows: allRows.length,
        emptyMonths: emptyMonths.slice(0, 8),
        revised: res.revised,
        message: `repurchase 逐月汇总 ${monthly.length} 个月（公告 ${allRows.length} 行；预案/完成/股东大会通过分开）`,
      },
    }
  },
}

export const tushareSources: SourceDef[] = [
  tradeCalSource,
  cnScheduleSource,
  indexDailyBasicSource,
  indexDailySource,
  cnMSource,
  cnCpiSource,
  cnPpiSource,
  cnPmiSource,
  cnGdpSource,
  marginSource,
  dailyInfoSource,
  dailyBasicSource,
  shiborLprSource,
  limitStatsSource,
  sfMonthSource,
  repurchaseSource,
]
