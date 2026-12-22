/**
 * 免费源补齐（Tushare 无权限/无此接口的部分）：
 * - bond_china_yield      10Y 等国债收益率曲线 → akshare（中国债券信息网 / 中债），原始文件与哈希留档
 * - gy_zjz                工业增加值同比 → akshare macro_china_gyzjz
 * - pbc_afre              社融存量/增量 → 中国人民银行官网统计表（自建抓取），入库前做残差校验
 * - nbs_industrial_profit 工业企业利润 → 国家统计局官网发布文章表格（自建抓取），发布日取文章页内发布时间
 * - release_calendar      央行发布列表 → 金融统计数据报告 / 社融存量报告的真实发布日 → release_calendar
 *
 * 实际 HTTP/解析在 scripts/python/free_sources.py（akshare 固定版本 + requests/bs4），本文件负责：
 * 增量参数、入库闸门、SQLite 入库（raw_* + macro_raw）、补抓队列、校验配置。
 * 所有日期在入库边界统一成 YYYYMMDD（月频 period 仍为 YYYY-MM）。
 * 发布日一律由 release.ts 的发布日历解析，本文件不自行估算。
 */
import path from 'path'
import { GateError, ingestMacroPoints, ingestRawRows, latestDateInTable, tableExists, type MacroPoint, type Row } from './ingest'
import { PROJECT_ROOT, runFreeSource } from './python'
import { addDays, compactDate, dayDiff, normDateCompact, normalizeMonth, periodEndDate } from './util'
import { openGaps, recordGaps, resolveGaps } from './gaps'
import { upsertRelease, type ReleaseEntry } from './release'
import type { SourceContext, SourceDef, SourceRunResult } from './types'

/** 原始归档目录：优先 MACRO_DATA_DIR（打包/权威目录），否则与当前数据库同目录的 raw_archive */
function archiveDirFor(dbName: string): string {
  const envDir = (process.env.MACRO_DATA_DIR ?? '').trim()
  const dataDir = envDir || (dbName && dbName !== ':memory:' ? path.dirname(dbName) : path.join(PROJECT_ROOT, 'data'))
  return path.join(dataDir, 'raw_archive')
}

function mustOk(res: Awaited<ReturnType<typeof runFreeSource>>, label: string): Record<string, unknown> {
  if (!res.ok || !res.json) throw new Error(res.error || `${label} 抓取失败（无详细错误）`)
  return res.json
}

/** Python 返回的行数组：非对象元素会被丢弃，丢弃数返回给调用方计数告警 */
function asRecords(v: unknown): { rows: Row[]; dropped: number } {
  if (!Array.isArray(v)) return { rows: [], dropped: 0 }
  const rows: Row[] = []
  let dropped = 0
  for (const x of v) {
    if (x && typeof x === 'object') rows.push(x as Row)
    else dropped++
  }
  return { rows, dropped }
}

function metaOf(json: Record<string, unknown>): Record<string, unknown> {
  return (json.meta ?? {}) as Record<string, unknown>
}

function list(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object') : []
}

function warningsOf(json: Record<string, unknown>): string[] {
  const w = metaOf(json).warnings
  return Array.isArray(w) ? w.map((x) => String(x)) : []
}

/** 新鲜度：最新一期的期末距今超过 maxAgeDays 天时给出提示（只告警，不拒绝入库） */
function freshnessWarning(latest: string | null, now: Date, maxAgeDays: number, label: string): string | null {
  if (!latest) return null
  const end = periodEndDate(latest)
  if (!end) return null
  const age = dayDiff(end, compactDate(now))
  return age !== null && age > maxAgeDays ? `${label} 最新一期 ${latest} 距今 ${age} 天，超过 ${maxAgeDays} 天，源站可能停更或改版` : null
}

function maxString(rows: Row[], col: string): string | null {
  let m: string | null = null
  for (const r of rows) {
    const v = r[col]
    if (v === null || v === undefined || v === '') continue
    const s = String(v)
    if (m === null || s > m) m = s
  }
  return m
}

// ---------------------------------------------------------------------------
// 1) bond_china_yield：10Y 等国债收益率（akshare；按年分段，单次查询跨度需 < 1 年）
// ---------------------------------------------------------------------------
const BOND_FIELDS = ['date', 'curve_name', 'y_3m', 'y_6m', 'y_1y', 'y_3y', 'y_5y', 'y_7y', 'y_10y', 'y_30y']
const GOV_CURVE = '中债国债收益率曲线'

const bondYieldSource: SourceDef = {
  key: 'bond_china_yield',
  apiName: 'akshare:bond_china_yield',
  rawTables: [{ table: 'raw_bond_china_yield', keyCols: ['date', 'curve_name'], dateCol: 'date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      {
        table: 'raw_bond_china_yield',
        dateCol: 'date',
        keyCols: ['date', 'curve_name'],
        continuity: 'daily',
        calendar: true,
        maxMissingTradingDays: 30,
        tailTolerance: 10,
        rules: [
          // 中短期票据 AAA 在 2006–2010 早期部分日期无 10Y 报价（全表约 7%），阈值放宽到 10%
          { col: 'y_10y', min: 0, max: 15, maxNullRate: 0.1, label: '收益率曲线 10Y' },
          { col: 'y_1y', min: 0, max: 15 },
          { col: 'y_30y', min: 0, max: 15 },
        ],
      },
    ],
  },
  run: async (ctx) => {
    let since: string | null = null
    if (!ctx.opts.full) {
      const last =
        latestDateInTable(ctx.db, 'raw_bond_china_yield', 'date', { sql: `curve_name = ?`, params: [GOV_CURVE] }) ??
        latestDateInTable(ctx.db, 'raw_bond_china_yield', 'date')
      if (last) since = addDays(last, -7)
    }
    // 上次分块失败的年份：不在增量游标里，靠补抓队列带回
    const gapYears = openGaps(ctx.db, 'bond_china_yield').map((g) => g.gap_key).filter((k) => /^\d{4}$/.test(k))
    const args = [
      ...(since ? [`--since=${since}`] : []),
      ...(gapYears.length ? [`--years=${gapYears.join(',')}`] : []),
      `--archive-dir=${archiveDirFor(ctx.db.name)}`,
    ]
    const json = mustOk(await runFreeSource('bond_china_yield', args, 900000, ctx.log), 'bond_china_yield')
    const { rows: raw, dropped } = asRecords(json.rows)
    const rows: Row[] = []
    for (const r of raw) {
      const date = normDateCompact(String(r.date ?? ''))
      const curve = r.curve_name === null || r.curve_name === undefined ? '' : String(r.curve_name)
      if (!date || !curve) continue
      rows.push({
        date,
        curve_name: curve,
        y_3m: r.y_3m ?? null,
        y_6m: r.y_6m ?? null,
        y_1y: r.y_1y ?? null,
        y_3y: r.y_3y ?? null,
        y_5y: r.y_5y ?? null,
        y_7y: r.y_7y ?? null,
        y_10y: r.y_10y ?? null,
        y_30y: r.y_30y ?? null,
      })
    }
    const ing = ingestRawRows(ctx.db, {
      table: 'raw_bond_china_yield',
      keyCols: ['date', 'curve_name'],
      fields: BOND_FIELDS,
      rows,
      source: 'akshare:bond_china_yield',
      ingestTime: ctx.startedAt,
      indexCols: [['curve_name', 'date']],
      gate: {
        minRows: 1,
        maxNullRate: { y_10y: 0.1 },
        ranges: BOND_FIELDS.filter((f) => f.startsWith('y_')).map((col) => ({ col, min: 0, max: 15 })),
        check: ({ rows: all }) => {
          const gov = all.filter((r) => r.curve_name === GOV_CURVE)
          if (gov.length === 0) return ['没有「中债国债收益率曲线」的数据行（akshare 返回的曲线名称可能已变）']
          const null10 = gov.filter((r) => r.y_10y === null).length
          if (null10 / gov.length > 0.02) return [`国债曲线 10Y 空值率 ${((null10 / gov.length) * 100).toFixed(1)}% 超过 2%`]
          return []
        },
      },
    })
    // 分块结果 → 补抓队列 / 原始文件留档
    const chunks = list(metaOf(json).chunks)
    const failed = list(metaOf(json).failed_chunks)
    recordGaps(ctx.db, 'bond_china_yield', failed.map((f) => ({ key: String(f.year ?? ''), reason: String(f.error ?? '分块抓取失败') })), ctx.startedAt)
    resolveGaps(
      ctx.db,
      'bond_china_yield',
      chunks.filter((c) => !c.error && Number(c.rows ?? 0) > 0).map((c) => String(c.year ?? '')),
      ctx.startedAt,
    )
    let archived = 0
    const insArchive = ctx.db.prepare(
      `INSERT OR REPLACE INTO raw_archive (source, chunk_key, fetched_at, path, sha256, bytes, rows) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const c of chunks) {
      const a = c.archive as Record<string, unknown> | undefined
      if (!a || !a.file || !a.sha256) continue
      insArchive.run(
        'bond_china_yield',
        String(c.year ?? c.chunk_key ?? ''),
        ctx.startedAt,
        String(a.file),
        String(a.sha256),
        a.bytes === null || a.bytes === undefined ? null : Number(a.bytes),
        c.rows === null || c.rows === undefined ? null : Number(c.rows),
      )
      archived++
    }
    const warnings = warningsOf(json)
    const fetchedMax = maxString(rows, 'date')
    if (dropped > 0) warnings.push(`Python 输出里有 ${dropped} 个非对象元素被丢弃`)
    const noNew = rows.length === 0 && since
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount: rows.length,
      inserted: ing.inserted,
      fetchedMaxDate: fetchedMax,
      notes: {
        since: since ?? '2006-01-01(全量)',
        chunks: chunks.length,
        failedChunks: failed.map((f) => `${f.year}: ${f.error}`).slice(0, 3),
        archived,
        revised: ing.revised,
        meta: metaOf(json),
        warnings,
        message: noNew
          ? `自 ${since} 起无新增数据（已是最新）`
          : `本次 ${rows.length} 行，最新 ${fetchedMax ?? '-'}；原始文件留档 ${archived} 个分块`,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 2) gy_zjz：工业增加值同比（akshare macro_china_gyzjz，月度，全量）
// ---------------------------------------------------------------------------
const GY_FIELDS = ['month', 'yoy', 'accu', 'source_publish_hint']

const gyzjzSource: SourceDef = {
  key: 'gy_zjz',
  apiName: 'akshare:macro_china_gyzjz',
  rawTables: [{ table: 'raw_ak_gyzjz', keyCols: ['month'], dateCol: 'month' }],
  validation: {
    raw: [
      {
        table: 'raw_ak_gyzjz',
        dateCol: 'month',
        keyCols: ['month'],
        continuity: 'monthly',
        continuityStart: '2010-01',
        ignoreMonths: [1],
        rules: [{ col: 'yoy', min: -30, max: 50 }, { col: 'accu', min: -30, max: 50 }],
      },
    ],
    macro: {
      indicators: ['industrial_va_yoy', 'industrial_va_accu'],
      continuity: 'M',
      continuityStart: '2010-01',
      // 1 月不单独发布；2 月当月同比在 2015 年后多数年份与 1 月合并发布（仅给累计），故连续性检查忽略 1、2 月
      ignoreMonths: [1, 2],
      ranges: { industrial_va_yoy: { min: -30, max: 50 }, industrial_va_accu: { min: -30, max: 50 } },
      maxPublishLagDays: 75,
    },
  },
  run: async (ctx) => {
    const json = mustOk(await runFreeSource('gy_zjz', [], 180000, ctx.log), 'gy_zjz')
    const { rows: raw, dropped } = asRecords(json.rows)
    const rows: Row[] = []
    for (const r of raw) {
      const month = normalizeMonth(r.month)
      if (!month) continue
      rows.push({
        month,
        yoy: r.yoy ?? null,
        accu: r.accu ?? null,
        source_publish_hint: r.publish_hint === null || r.publish_hint === undefined ? null : String(r.publish_hint),
      })
    }
    const ing = ingestRawRows(ctx.db, {
      table: 'raw_ak_gyzjz',
      keyCols: ['month'],
      fields: GY_FIELDS,
      rows,
      source: 'akshare:macro_china_gyzjz',
      ingestTime: ctx.startedAt,
      gate: {
        minRows: 150,
        maxNullRate: { yoy: 0.15, accu: 0.02 },
        ranges: [
          { col: 'yoy', min: -60, max: 60 },
          { col: 'accu', min: -60, max: 60 },
        ],
      },
    })
    const points: MacroPoint[] = []
    for (const row of rows) {
      points.push({ indicator: 'industrial_va_yoy', period: String(row.month), value: row.yoy as number | null, unit: '%', freq: 'M', source: 'gy_zjz' })
      points.push({ indicator: 'industrial_va_accu', period: String(row.month), value: row.accu as number | null, unit: '%', freq: 'M', source: 'gy_zjz' })
    }
    const mres = ingestMacroPoints(ctx.db, points, ctx.vintage, ctx.startedAt, ctx.release)
    const warnings = warningsOf(json)
    const last = maxString(rows, 'month')
    const fresh = freshnessWarning(last, ctx.now, 75, '工业增加值')
    if (fresh) warnings.push(fresh)
    if (dropped > 0) warnings.push(`Python 输出里有 ${dropped} 个非对象元素被丢弃`)
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount: rows.length,
      inserted: ing.inserted,
      fetchedMaxDate: last,
      notes: { macro: mres, warnings, note: '发布日取自 release_calendar（当年用统计局官方日程，其余次月 21 日）；akshare 的「发布时间」为占位值，不采用' },
    }
  },
}

// ---------------------------------------------------------------------------
// 3) pbc_afre：央行官网社会融资规模存量/增量统计表（2019 年至今）
// ---------------------------------------------------------------------------
const AFRE_STOCK_FIELDS = ['period', 'item', 'stock', 'growth_rate', 'unit', 'publish_date', 'publish_date_est', 'source_url']
const AFRE_FLOW_FIELDS = ['period', 'item', 'value', 'unit', 'publish_date', 'publish_date_est', 'source_url']
const AFRE_ITEMS_PER_PERIOD = 11
const AFRE_STOCK_TOTAL = '社会融资规模存量'
const AFRE_FLOW_TOTAL = '社会融资规模增量'

/**
 * 入库前残差校验：本期存量 ≈ 上期存量 + 本期增量 / 10000（万亿元）。
 * 实测非 1 月残差最大 0.34 万亿、中位 0.14；1 月因年度基数修订可到 0.71。月份标签错位会造成数万亿的残差。
 */
export function afreResidualViolations(stockRows: Row[], flowRows: Row[]): string[] {
  const stock = new Map<string, number>()
  const flow = new Map<string, number>()
  const periods = new Set<string>()
  for (const r of stockRows) {
    if (r.item === AFRE_STOCK_TOTAL && typeof r.stock === 'number') stock.set(String(r.period), r.stock)
    if (r.period) periods.add(String(r.period))
  }
  for (const r of flowRows) {
    if (r.item === AFRE_FLOW_TOTAL && typeof r.value === 'number') flow.set(String(r.period), r.value)
  }
  const out: string[] = []
  for (const p of Array.from(periods).sort()) {
    const cur = stock.get(p)
    const prevPeriod = prevMonth(p)
    const prev = prevPeriod ? stock.get(prevPeriod) : undefined
    const f = flow.get(p)
    if (cur === undefined || prev === undefined || f === undefined) continue
    const residual = cur - prev - f / 10000
    const isJan = p.endsWith('-01')
    const tol = isJan ? Math.max(1.0, cur * 0.005) : Math.max(0.5, cur * 0.002)
    if (Math.abs(residual) > tol) out.push(`${p}: 存量 ${cur} − 上期 ${prev} − 增量 ${f} 与残差 ${residual.toFixed(3)} 万亿超过容差 ${tol.toFixed(3)}`)
  }
  return out
}

function prevMonth(period: string): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(period)
  if (!m) return null
  const y = Number(m[1])
  const mm = Number(m[2])
  return mm === 1 ? `${y - 1}-12` : `${y}-${String(mm - 1).padStart(2, '0')}`
}

const pbcAfreSource: SourceDef = {
  key: 'pbc_afre',
  apiName: 'pbc.gov.cn:afre',
  rawTables: [
    { table: 'raw_pbc_afre_stock', keyCols: ['period', 'item'], dateCol: 'period' },
    { table: 'raw_pbc_afre_flow', keyCols: ['period', 'item'], dateCol: 'period' },
  ],
  validation: {
    raw: [
      {
        table: 'raw_pbc_afre_stock',
        dateCol: 'period',
        keyCols: ['period', 'item'],
        continuity: 'monthly',
        continuityStart: '2019-01',
        rules: [
          { col: 'stock', min: 0, max: 5000, label: '社融存量(万亿元)' },
          { col: 'growth_rate', min: -1000, max: 1000, label: '社融存量增速(%)' },
        ],
      },
      {
        table: 'raw_pbc_afre_flow',
        dateCol: 'period',
        keyCols: ['period', 'item'],
        continuity: 'monthly',
        continuityStart: '2019-01',
        rules: [{ col: 'value', min: -200000, max: 500000, label: '社融增量(亿元)' }],
      },
    ],
    macro: {
      indicators: ['afre_stock', 'afre_stock_yoy', 'afre_flow', 'afre_rmb_loans_yoy', 'afre_government_bonds_yoy'],
      continuity: 'M',
      continuityStart: '2019-01',
      ranges: {
        afre_stock: { min: 100, max: 2000 },
        afre_stock_yoy: { min: -10, max: 80 },
        afre_flow: { min: -100000, max: 500000 },
        afre_rmb_loans_yoy: { min: -10, max: 80 },
        afre_government_bonds_yoy: { min: -10, max: 150 },
      },
      maxPublishLagDays: 120,
    },
  },
  run: async (ctx) => {
    const json = mustOk(await runFreeSource('pbc_afre', [], 300000, ctx.log), 'pbc_afre')
    const stockIn = asRecords(json.stock)
    const flowIn = asRecords(json.flow)
    const stockRows: Row[] = []
    for (const r of stockIn.rows) {
      const period = normalizeMonth(r.period)
      const item = String(r.item ?? '').trim()
      if (!period || !item) continue
      stockRows.push({
        period,
        item,
        stock: r.stock ?? null,
        growth_rate: r.growth_rate ?? null,
        unit: r.unit ? String(r.unit) : '万亿元',
        source_url: r.source_url ? String(r.source_url) : null,
      })
    }
    const flowRows: Row[] = []
    for (const r of flowIn.rows) {
      const period = normalizeMonth(r.period)
      const item = String(r.item ?? '').trim()
      if (!period || !item) continue
      flowRows.push({
        period,
        item,
        value: r.value ?? null,
        unit: r.unit ? String(r.unit) : '亿元',
        source_url: r.source_url ? String(r.source_url) : null,
      })
    }

    // ---- 入库闸门：每期项目数、存量−增量残差 ----
    const violations: string[] = []
    const countBy = (rows: Row[]): Map<string, number> => {
      const m = new Map<string, number>()
      for (const r of rows) m.set(String(r.period), (m.get(String(r.period)) ?? 0) + 1)
      return m
    }
    for (const [label, rows] of [['存量表', stockRows], ['增量表', flowRows]] as Array<[string, Row[]]>) {
      for (const [p, n] of countBy(rows)) {
        if (n !== AFRE_ITEMS_PER_PERIOD) violations.push(`${label} ${p} 有 ${n} 个项目，应为 ${AFRE_ITEMS_PER_PERIOD}（表格解析可能错位）`)
      }
    }
    violations.push(...afreResidualViolations(stockRows, flowRows))
    if (violations.length) throw new GateError('raw_pbc_afre_stock/flow', violations.slice(0, 8))

    // ---- 发布日：取发布日历（央行发布列表的实际日；没有则保守规则）。附件时间戳只留档，不当发布日：
    //      库内社融 2025-12 期曾按附件时间戳记成 2026-02-14/16，实际随 2025 年金融统计数据报告于 2026-01-15 发布 ----
    type Pub = { publish_date: string; publish_date_est: number }
    const pubCache = new Map<string, Pub>()
    // 存量与增量的发布日分属两个程序列（2025-09 起同日发布）
    const pubOf = (series: string, period: string): Pub => {
      const cacheKey = `${series}|${period}`
      const hit = pubCache.get(cacheKey)
      if (hit) return hit
      const r = ctx.release.resolve(series, period)
      const p: Pub = { publish_date: r.publishDate ?? '', publish_date_est: r.isEst ? 1 : 0 }
      pubCache.set(cacheKey, p)
      return p
    }
    const stockFull = stockRows.map((r) => ({ ...r, ...pubOf('pbc_afre_stock', String(r.period)) }))
    const flowFull = flowRows.map((r) => ({ ...r, ...pubOf('pbc_afre_flow', String(r.period)) }))

    const stockIng = ingestRawRows(ctx.db, {
      table: 'raw_pbc_afre_stock',
      keyCols: ['period', 'item'],
      fields: AFRE_STOCK_FIELDS,
      rows: stockFull,
      source: 'pbc.gov.cn:afre_stock',
      ingestTime: ctx.startedAt,
      skipCompare: ['source_url'],
    })
    const flowIng = ingestRawRows(ctx.db, {
      table: 'raw_pbc_afre_flow',
      keyCols: ['period', 'item'],
      fields: AFRE_FLOW_FIELDS,
      rows: flowFull,
      source: 'pbc.gov.cn:afre_flow',
      ingestTime: ctx.startedAt,
      skipCompare: ['source_url'],
    })

    // ---- 映射到 macro_raw 核心指标（长表 → 指标）----
    const stockIdx = new Map(stockRows.map((r) => [`${r.period}\u0001${r.item}`, r]))
    const flowIdx = new Map(flowRows.map((r) => [`${r.period}\u0001${r.item}`, r]))
    const periods = Array.from(new Set(stockRows.map((r) => String(r.period)))).sort()
    const points: MacroPoint[] = []
    const pushPoint = (indicator: string, period: string, value: unknown, unit: string): void => {
      const v = typeof value === 'number' && Number.isFinite(value) ? value : null
      if (v === null) return
      points.push({ indicator, period, value: v, unit, freq: 'M', source: 'pbc_afre', caliber: 'db_official_current' })
    }
    for (const period of periods) {
      const total = stockIdx.get(`${period}\u0001${AFRE_STOCK_TOTAL}`)
      if (total) {
        pushPoint('afre_stock', period, total.stock, '万亿元')
        pushPoint('afre_stock_yoy', period, total.growth_rate, '%')
      }
      const rmb = stockIdx.get(`${period}\u0001人民币贷款`)
      if (rmb) pushPoint('afre_rmb_loans_yoy', period, rmb.growth_rate, '%')
      const gov = stockIdx.get(`${period}\u0001政府债券`)
      if (gov) pushPoint('afre_government_bonds_yoy', period, gov.growth_rate, '%')
      const flowTotal = flowIdx.get(`${period}\u0001${AFRE_FLOW_TOTAL}`)
      if (flowTotal) pushPoint('afre_flow', period, flowTotal.value, '亿元')
    }
    const mres = ingestMacroPoints(ctx.db, points, ctx.vintage, ctx.startedAt, ctx.release)

    const warnings = warningsOf(json)
    const last = periods.length ? periods[periods.length - 1] : null
    const fresh = freshnessWarning(last, ctx.now, 90, '社融')
    if (fresh) warnings.push(fresh)
    const dropped = stockIn.dropped + flowIn.dropped
    if (dropped > 0) warnings.push(`Python 输出里有 ${dropped} 个非对象元素被丢弃`)
    const rowCount = stockRows.length + flowRows.length
    if (rowCount === 0) {
      return { status: warnings.length ? 'warn' : 'skipped', rowCount: 0, inserted: 0, notes: { message: '央行官网未解析到社融表格数据，保留旧数据', warnings } }
    }
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount,
      inserted: stockIng.inserted + flowIng.inserted,
      fetchedMaxDate: last,
      notes: {
        stockRows: stockRows.length,
        flowRows: flowRows.length,
        periods: { min: periods[0], max: last, count: periods.length },
        macro: mres,
        meta: metaOf(json),
        warnings,
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 4) nbs_industrial_profit：统计局工业企业利润发布文章；发布日取文章页内发布时间
// ---------------------------------------------------------------------------
const PROFIT_FIELDS = [
  'period',
  'source_url',
  'publish_date',
  'publish_date_est',
  'revenue_ytd',
  'revenue_yoy',
  'cost_ytd',
  'cost_yoy',
  'profit_ytd',
  'profit_yoy',
  'title',
]
/** 文章页内发布时间的可信窗口：发布滞后（发布日 − 期末）在 20–60 天内才采用 */
const PROFIT_LAG_MIN_DAYS = 20
const PROFIT_LAG_MAX_DAYS = 60

const nbsProfitSource: SourceDef = {
  key: 'nbs_industrial_profit',
  apiName: 'stats.gov.cn:industrial_profit',
  rawTables: [{ table: 'raw_nbs_industrial_profit', keyCols: ['period'], dateCol: 'period' }],
  validation: {
    rowDropCheck: false,
    raw: [
      {
        table: 'raw_nbs_industrial_profit',
        dateCol: 'period',
        keyCols: ['period'],
        continuity: 'monthly',
        continuityStart: '2021-12',
        // 2021-12 至 2022-12 的文章是站点改版时迁移的：URL 日期不可用，发布日改取文章页内发布时间
        ignoreMonths: [1],
        rules: [
          { col: 'profit_ytd', min: -1e7, max: 1e7 },
          { col: 'profit_yoy', min: -100, max: 300, maxNullRate: 0.15 },
          { col: 'revenue_ytd', min: 0, max: 1e8 },
          { col: 'revenue_yoy', min: -100, max: 100 },
        ],
      },
    ],
    macro: {
      indicators: ['industrial_profit_ytd', 'industrial_profit_yoy', 'industrial_revenue_ytd', 'industrial_revenue_yoy'],
      continuity: 'M',
      continuityStart: '2021-12',
      ignoreMonths: [1],
      ranges: {
        industrial_profit_ytd: { min: -1e7, max: 1e7 },
        industrial_profit_yoy: { min: -100, max: 300 },
        industrial_revenue_ytd: { min: 0, max: 1e8 },
        industrial_revenue_yoy: { min: -100, max: 100 },
      },
      maxPublishLagDays: PROFIT_LAG_MAX_DAYS,
    },
  },
  run: async (ctx) => {
    let since: string | null = null
    if (!ctx.opts.full) {
      const lastPub = tableExists(ctx.db, 'raw_nbs_industrial_profit')
        ? latestDateInTable(ctx.db, 'raw_nbs_industrial_profit', 'publish_date')
        : null
      if (lastPub) since = addDays(lastPub, -7)
    }
    // 上次抓取失败的文章：逐篇带回（它们可能早于增量游标，列表页翻不到）
    const gapUrls = openGaps(ctx.db, 'nbs_industrial_profit')
      .map((g) => g.gap_key)
      .filter((k) => /^https?:\/\//.test(k))
    const args = [...(since ? [`--since=${since}`] : []), ...gapUrls.slice(0, 60).map((u) => `--include-url=${u}`)]
    const json = mustOk(await runFreeSource('nbs_industrial_profit', args, 900000, ctx.log), 'nbs_industrial_profit')
    const { rows: raw, dropped } = asRecords(json.rows)
    const meta = metaOf(json)
    const warnings = warningsOf(json)

    // 文章页内发布时间：滞后在可信窗口内才算实际日，写进发布日历
    const entries: ReleaseEntry[] = []
    const pageDateOf = new Map<string, string>()
    for (const r of raw) {
      const period = normalizeMonth(r.period)
      const pageDate = normDateCompact(String(r.publish_date ?? ''))
      if (!period || !pageDate) continue
      const end = periodEndDate(period)
      const lag = end ? dayDiff(end, pageDate) : null
      if (lag !== null && lag >= PROFIT_LAG_MIN_DAYS && lag <= PROFIT_LAG_MAX_DAYS) {
        entries.push({ series: 'industrial_profit', period, publishDate: pageDate, isEst: false, origin: 'article_page', evidence: String(r.url ?? '') })
        pageDateOf.set(period, pageDate)
      } else if (lag !== null) {
        warnings.push(`${period} 文章页内发布时间 ${pageDate} 滞后 ${lag} 天，不在 ${PROFIT_LAG_MIN_DAYS}–${PROFIT_LAG_MAX_DAYS} 天窗口内，改用官方日程或规则日`)
      }
    }
    const releaseUps = upsertRelease(ctx.db, entries, ctx.startedAt)

    const rows: Row[] = []
    for (const r of raw) {
      const period = normalizeMonth(r.period)
      const url = String(r.url ?? '').trim()
      if (!period || !url) continue
      const resolved = ctx.release.resolve('industrial_profit', period)
      rows.push({
        period,
        source_url: url,
        publish_date: resolved.publishDate,
        publish_date_est: resolved.isEst ? 1 : 0,
        revenue_ytd: r.revenue_ytd ?? null,
        revenue_yoy: r.revenue_yoy ?? null,
        cost_ytd: r.cost_ytd ?? null,
        cost_yoy: r.cost_yoy ?? null,
        profit_ytd: r.profit_ytd ?? null,
        profit_yoy: r.profit_yoy ?? null,
        title: r.title ? String(r.title) : null,
      })
    }
    const ing = ingestRawRows(ctx.db, {
      table: 'raw_nbs_industrial_profit',
      keyCols: ['period'],
      fields: PROFIT_FIELDS,
      rows,
      source: 'stats.gov.cn:industrial_profit',
      ingestTime: ctx.startedAt,
      // 文章 URL 是派生属性：随新 revision 写入，但不参与"是否变化"的比对
      skipCompare: ['source_url'],
      gate: {
        minRows: 1,
        maxNullRate: { profit_ytd: 0.1, profit_yoy: 0.2, revenue_ytd: 0.1 },
        ranges: [
          { col: 'profit_ytd', min: -1e7, max: 1e7 },
          { col: 'profit_yoy', min: -100, max: 300 },
        ],
      },
    })
    const points: MacroPoint[] = []
    const defs: Array<{ indicator: string; field: string; unit: string }> = [
      { indicator: 'industrial_profit_ytd', field: 'profit_ytd', unit: '亿元' },
      { indicator: 'industrial_profit_yoy', field: 'profit_yoy', unit: '%' },
      { indicator: 'industrial_revenue_ytd', field: 'revenue_ytd', unit: '亿元' },
      { indicator: 'industrial_revenue_yoy', field: 'revenue_yoy', unit: '%' },
    ]
    for (const row of rows) {
      for (const d of defs) {
        points.push({
          indicator: d.indicator,
          period: String(row.period),
          value: row[d.field] as number | null,
          unit: d.unit,
          freq: 'M',
          source: 'nbs_industrial_profit',
          sourceUrl: String(row.source_url),
        })
      }
    }
    const mres = ingestMacroPoints(ctx.db, points, ctx.vintage, ctx.startedAt, ctx.release)

    // 失败 / 被拒绝的文章进补抓队列；本次成功的文章出队
    const failed = list(meta.failed_articles)
    const rejected = list(meta.rejected)
    recordGaps(
      ctx.db,
      'nbs_industrial_profit',
      [...failed, ...rejected].map((f) => ({ key: String(f.url ?? ''), reason: String(f.error ?? f.reason ?? '抓取或解析失败') })),
      ctx.startedAt,
    )
    resolveGaps(
      ctx.db,
      'nbs_industrial_profit',
      rows.map((r) => String(r.source_url)),
      ctx.startedAt,
    )
    for (const r of rejected.slice(0, 3)) warnings.push(`文章未入库：${r.period} ${r.reason}`)

    const periods = Array.from(new Set(rows.map((r) => String(r.period)))).sort()
    const last = periods.length ? periods[periods.length - 1] : null
    const fresh = last && since ? null : freshnessWarning(last, ctx.now, 75, '工业企业利润')
    if (fresh) warnings.push(fresh)
    if (dropped > 0) warnings.push(`Python 输出里有 ${dropped} 个非对象元素被丢弃`)
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount: rows.length,
      inserted: ing.inserted,
      fetchedMaxDate: maxString(rows, 'publish_date'),
      notes: {
        macro: mres,
        periods: { min: periods[0] ?? null, max: last, count: periods.length },
        pageDatesAccepted: entries.length,
        pageDateFallback: rows.filter((r) => Number(r.publish_date_est) === 1).length,
        release: releaseUps,
        failedArticles: failed.length,
        rejectedArticles: rejected.length,
        meta,
        warnings,
        ...(since ? { incrementalSince: since } : { mode: 'full' }),
      },
    }
  },
}

// ---------------------------------------------------------------------------
// 5) release_calendar：央行调查统计司发布列表 → 金融统计数据报告 / 社融存量报告的真实发布日
// ---------------------------------------------------------------------------
const releaseCalendarSource: SourceDef = {
  key: 'release_calendar',
  apiName: 'pbc.gov.cn:release_calendar',
  rawTables: [{ table: 'release_calendar', keyCols: ['release_series', 'period'], dateCol: 'publish_date' }],
  validation: {
    rowDropCheck: false,
    raw: [
      {
        table: 'release_calendar',
        dateCol: 'publish_date',
        keyCols: ['release_series', 'period'],
        continuity: 'none',
        rules: [],
      },
    ],
  },
  run: async (ctx) => {
    let since: string | null = null
    if (!ctx.opts.full && tableExists(ctx.db, 'release_calendar')) {
      const last = ctx.db
        .prepare(`SELECT MAX(publish_date) AS d FROM release_calendar WHERE origin = 'pbc_news'`)
        .get() as { d: string | null } | undefined
      if (last?.d) since = addDays(String(last.d), -10)
    }
    const args = since ? [`--since=${since}`] : []
    const json = mustOk(await runFreeSource('pbc_release_calendar', args, 900000, ctx.log), 'pbc_release_calendar')
    const { rows, dropped } = asRecords(json.rows)
    const entries: ReleaseEntry[] = []
    for (const r of rows) {
      const date = normDateCompact(String(r.publish_date ?? ''))
      const series = String(r.series ?? '')
      const period = String(r.period ?? '')
      if (!date || !series || !period) continue
      entries.push({ series, period, publishDate: date, isEst: false, origin: 'pbc_news', evidence: String(r.url ?? r.title ?? '') })
    }
    const ups = upsertRelease(ctx.db, entries, ctx.startedAt)
    const bySeries: Record<string, number> = {}
    for (const e of entries) bySeries[e.series] = (bySeries[e.series] ?? 0) + 1
    const warnings = warningsOf(json)
    if (entries.length === 0 && !since) warnings.push('央行发布列表没有解析到金融统计数据报告 / 社融存量报告')
    if (dropped > 0) warnings.push(`Python 输出里有 ${dropped} 个非对象元素被丢弃`)
    return {
      status: warnings.length ? 'warn' : 'ok',
      rowCount: entries.length,
      inserted: ups.inserted,
      fetchedMaxDate: maxString(rows, 'publish_date'),
      notes: {
        since: since ?? '全量（2009-01-01 起）',
        bySeries,
        release: ups,
        meta: metaOf(json),
        warnings,
        message: `央行发布日历：本次 ${entries.length} 条，新增 ${ups.inserted}、升级 ${ups.upgraded}、保留 ${ups.kept}`,
      },
    }
  },
}

export const freeSources: SourceDef[] = [releaseCalendarSource, bondYieldSource, gyzjzSource, pbcAfreSource, nbsProfitSource]
