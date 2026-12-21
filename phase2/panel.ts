/**
 * 因子原值与滚动分位（factor-spec-v1 §2）。
 * 输入（PanelInputs）从数据库一次读入；buildFactorValues / buildPanel 是纯函数，可在测试里用合成输入直接调用。
 * 要点：
 * - 每个因子先算有向原值（越大越利多），再算滚动分位（中位秩）：
 *   (窗口内小于当前值的个数 + 0.5 × 等于当前值的个数) / 窗口数 × 100；浮点比较容差 1e-9（同比差值常有 -0.1 这类并列）。
 * - 窗口：月频 36 个月（按可得的期数，缺期跳过不插值）；日频 750 个可用观测（窗口内每个有有效值的交易日算 1 个观测）。
 * - 状态：ok / stale（超过过期线）/ window_unfull（窗口未满）/ missing（缺数据）。只有 ok 计分。
 * - 月频数据按 v_macro_pit 的可用日规则取：发布日之后第 k 个交易日（k=1 主口径；敏感性 k=3/5）；发布日取 release_calendar。
 * - 日频：指数/估值/债券当日收盘可用；两融与全 A 流通市值只用不晚于 T−1 的完整日（两融须 SSE+SZSE 两所齐全），回溯最多 5 个交易日。
 */
import type Database from 'better-sqlite3'
import { calendarDayDiff, kthTradingDayAfter, lastLE, tradingDayLag, upperBound } from './calendar'
import type { FactorDef } from './spec'

export type FactorStatus = 'ok' | 'stale' | 'window_unfull' | 'missing'

export interface FactorValue {
  raw: number | null
  percentile: number | null
  status: FactorStatus
  /** 数据日：日频为该项底层数据日期（YYYYMMDD），月频为可用日（YYYYMMDD） */
  dataDate: string | null
  /** 窗口内观测数（不超过 windowN） */
  nObs: number
  detail?: Record<string, unknown> | null
}

export interface MonthlyPoint {
  period: string
  value: number
  publishDate: string
}

export interface AfreMonth {
  month: string
  yoyFirst: number | null
  yoyCurrent: number | null
  impulseFirst: number | null
  impulseRevised: number | null
  impulseRecommended: number | null
  proxyImpulse: number | null
  proxyValid: boolean
  flowPublish: string | null
  stockPublish: string | null
}

export interface PanelInputs {
  /** 交易日（SSE 开市日，升序 YYYYMMDD） */
  days: string[]
  bondDates: string[]
  bondY10y: Array<number | null>
  bondY1y: Array<number | null>
  indexPe: Record<string, number | null>
  indexClose: Record<string, number>
  indexOpen: Record<string, number>
  /** 两融沪深两所齐全的交易日与融资余额合计（元），升序 */
  marginDays: string[]
  marginRzyeYuan: number[]
  floatMv: Record<string, { SH_A?: number | null; SH_STAR?: number | null; SZ_MARKET?: number | null }>
  /** 来自 v_macro_latest 的月频指标（pmi、ppi_yoy、afre_stock_yoy 等） */
  macroMonthly: Record<string, MonthlyPoint[]>
  /** release_calendar：键为 `${release_series}|${period}` */
  releaseCal: Record<string, { publishDate: string; isEst: boolean }>
  /** afre_history_monthly（阶段二第二步入库）；没有该表时 null */
  afreHistory: AfreMonth[] | null
}

export interface Panel {
  days: string[]
  values: Record<string, Record<string, FactorValue>>
}

const TIE_EPS = 1e-9
const SH_STAR_START = '20190722'

function round10(x: number): number {
  return Math.round(x * 1e10) / 1e10
}

/** 中位秩分位（0–100） */
export function medianRank(windowValues: number[], current: number): number {
  let less = 0
  let equal = 0
  for (const v of windowValues) {
    if (Math.abs(v - current) <= TIE_EPS) equal++
    else if (v < current) less++
  }
  return ((less + 0.5 * equal) / windowValues.length) * 100
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6
}

/** 日频序列：obsOf(day) 给出该交易日的原值（null = 当日不可用） */
function buildFromDailyObs(
  days: string[],
  def: FactorDef,
  obsOf: (day: string) => { raw: number; dataDate: string; detail?: Record<string, unknown> } | null,
): Record<string, FactorValue> {
  const obs: Array<{ day: string; raw: number; dataDate: string; detail?: Record<string, unknown> }> = []
  for (const d of days) {
    if (def.historyStart && d < def.historyStart) continue
    const o = obsOf(d)
    if (o && Number.isFinite(o.raw)) obs.push({ day: d, ...o })
  }
  const out: Record<string, FactorValue> = {}
  let pointer = -1
  for (const d of days) {
    while (pointer + 1 < obs.length && obs[pointer + 1].day <= d) pointer++
    if (pointer < 0) {
      out[d] = { raw: null, percentile: null, status: 'missing', dataDate: null, nObs: 0 }
      continue
    }
    const cur = obs[pointer]
    const nAvail = pointer + 1
    let percentile: number | null = null
    if (nAvail >= def.windowN) {
      const win = obs.slice(nAvail - def.windowN, nAvail).map((x) => x.raw)
      percentile = round6(medianRank(win, cur.raw))
    }
    const lag =
      def.maxAgeUnit === 'trading_days' ? tradingDayLag(days, cur.dataDate, d) : calendarDayDiff(cur.dataDate, d)
    let status: FactorStatus
    if (nAvail < def.windowN) status = 'window_unfull'
    else if (lag > def.maxAgeValue) status = 'stale'
    else status = 'ok'
    out[d] = {
      raw: round10(cur.raw),
      percentile,
      status,
      dataDate: cur.dataDate,
      nObs: Math.min(nAvail, def.windowN),
      detail: cur.detail ?? null,
    }
  }
  return out
}

export interface MonthlyObs {
  period: string
  value: number
  publishDate: string
  availableDay: string
}

/** 月频序列：obs 按期别升序，每个观测带可用日；窗口取最近 N 个可得观测 */
export function buildFromMonthlyObs(days: string[], def: FactorDef, obs: MonthlyObs[]): Record<string, FactorValue> {
  const sorted = obs
    .filter((o) => !def.historyStart || o.period >= def.historyStart)
    .slice()
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
  const out: Record<string, FactorValue> = {}
  for (const d of days) {
    // 可得观测：可用日 ≤ d（按期间升序）
    const avail: MonthlyObs[] = []
    for (const o of sorted) if (o.availableDay <= d) avail.push(o)
    if (avail.length === 0) {
      out[d] = { raw: null, percentile: null, status: 'missing', dataDate: null, nObs: 0 }
      continue
    }
    const latest = avail[avail.length - 1]
    const win = avail.slice(Math.max(0, avail.length - def.windowN))
    let percentile: number | null = null
    if (win.length >= def.windowN) percentile = round6(medianRank(win.map((x) => x.value), latest.value))
    const age = calendarDayDiff(latest.availableDay, d)
    let status: FactorStatus
    if (win.length < def.windowN) status = 'window_unfull'
    else if (age > def.maxAgeValue) status = 'stale'
    else status = 'ok'
    out[d] = {
      raw: round10(latest.value),
      percentile,
      status,
      dataDate: latest.availableDay,
      nObs: win.length,
      detail: { period: latest.period, windowFrom: win[0].period, windowTo: latest.period },
    }
  }
  return out
}

/** 机构月频指标 → 带可用日的观测（发布日取 release_calendar，缺失时回退 v_macro_latest.publish_date） */
export function monthlyObsFromPoints(inputs: PanelInputs, def: FactorDef): MonthlyObs[] {
  if (!def.indicator) return []
  const points = inputs.macroMonthly[def.indicator] ?? []
  const out: MonthlyObs[] = []
  for (const p of points) {
    if (!Number.isFinite(p.value)) continue
    const rc = def.releaseSeries ? inputs.releaseCal[`${def.releaseSeries}|${p.period}`] : undefined
    const publishDate = rc?.publishDate ?? p.publishDate
    if (!publishDate) continue
    const availableDay = kthTradingDayAfter(inputs.days, publishDate, def.bufferK)
    if (!availableDay) continue
    out.push({ period: p.period, value: p.value, publishDate, availableDay })
  }
  return out
}

/** 社融脉冲 / 流量代理脉冲的月度观测（按口径变体） */
export function afreObsFromInputs(inputs: PanelInputs, def: FactorDef): MonthlyObs[] {
  const variant = def.afreVariant ?? 'spliced'
  const out: MonthlyObs[] = []
  const push = (period: string, value: number | null | undefined, publishDate: string | null | undefined) => {
    if (value === null || value === undefined || !Number.isFinite(value) || !publishDate) return
    const availableDay = kthTradingDayAfter(inputs.days, publishDate, def.bufferK)
    if (!availableDay) return
    out.push({ period, value, publishDate, availableDay })
  }
  if (variant === 'proxy') {
    for (const row of inputs.afreHistory ?? []) {
      if (!row.proxyValid) continue
      const rc = inputs.releaseCal[`pbc_afre_flow|${row.month}`]
      push(row.month, row.proxyImpulse, rc?.publishDate ?? row.flowPublish)
    }
    return out
  }
  if (inputs.afreHistory && inputs.afreHistory.length > 0) {
    for (const row of inputs.afreHistory) {
      const rc = inputs.releaseCal[`pbc_afre_stock|${row.month}`]
      const pub = rc?.publishDate ?? row.stockPublish
      // 口径按 factor-spec-v1 §2.2/§2.3：主口径（spliced）= 2019-11 及以前取央行当时报告的首次发布口径，
      // 2019-12 起取现行口径（官方存量同比，afre_impulse_revised_pp）；每个脉冲两端同口径。
      let v: number | null
      if (variant === 'current_all') v = row.impulseRevised
      else if (variant === 'current_2019') v = row.month >= '2019-01' ? (row.impulseRevised ?? row.impulseFirst) : row.impulseFirst
      else v = row.month <= '2019-11' ? row.impulseFirst : row.impulseRevised
      push(row.month, v, pub)
    }
    return out
  }
  // 没有 afre_history_monthly 时的回退：从 v_macro_latest 的 afre_stock_yoy（现行口径）算 12 个月变化
  const pts = (inputs.macroMonthly['afre_stock_yoy'] ?? []).slice().sort((a, b) => (a.period < b.period ? -1 : 1))
  const byPeriod = new Map(pts.map((p) => [p.period, p]))
  for (const p of pts) {
    const [y, m] = p.period.split('-').map(Number)
    const prevIdx = y * 12 + (m - 1) - 12
    const prevPeriod = `${Math.floor(prevIdx / 12)}-${String((prevIdx % 12) + 1).padStart(2, '0')}`
    const prev = byPeriod.get(prevPeriod)
    if (!prev) continue
    const rc = inputs.releaseCal[`pbc_afre_stock|${p.period}`]
    push(p.period, p.value - prev.value, rc?.publishDate ?? p.publishDate)
  }
  return out
}

/** 单个因子的逐交易日原值与分位 */
export function buildFactorValues(inputs: PanelInputs, def: FactorDef): Record<string, FactorValue> {
  const { days } = inputs
  switch (def.name) {
    case 'erp': {
      const bondIdx = (t: string): number => lastLE(inputs.bondDates, t)
      return buildFromDailyObs(days, def, (t) => {
        const pe = inputs.indexPe[t]
        if (pe === null || pe === undefined || !(pe > 0)) return null
        const bi = bondIdx(t)
        if (bi < 0) return null
        const y = inputs.bondY10y[bi]
        if (y === null || y === undefined) return null
        const bondDate = inputs.bondDates[bi]
        if (tradingDayLag(days, bondDate, t) > 5) return null // 往前 5 个交易日内找不到 10Y 收益率
        return { raw: 100 / pe - y, dataDate: t, detail: { pe_ttm: pe, y_10y: y, bond_date: bondDate } }
      })
    }
    case 'bond_yield_10y_trend': {
      // 先构造每个交易日的 as-of 10Y 值（可用观测），再取第 63 个前序可用观测
      interface YObs { day: string; y: number; bondDate: string }
      const yObs: YObs[] = []
      for (const t of days) {
        if (def.historyStart && t < def.historyStart) continue
        const bi = lastLE(inputs.bondDates, t)
        if (bi < 0) continue
        const y = inputs.bondY10y[bi]
        if (y === null || y === undefined) continue
        if (tradingDayLag(days, inputs.bondDates[bi], t) > def.maxAgeValue) continue
        yObs.push({ day: t, y, bondDate: inputs.bondDates[bi] })
      }
      const map = new Map<string, { raw: number; dataDate: string; detail: Record<string, unknown> }>()
      for (let i = 63; i < yObs.length; i++) {
        const cur = yObs[i]
        const prev = yObs[i - 63]
        map.set(cur.day, {
          raw: -(cur.y - prev.y),
          dataDate: cur.bondDate,
          detail: { y_10y: cur.y, y_10y_t63: prev.y, t63_day: prev.day, bond_date: cur.bondDate },
        })
      }
      return buildFromDailyObs(days, def, (t) => map.get(t) ?? null)
    }
    case 'margin_sentiment': {
      const floatOf = (d: string): { total: number; rzyeYi: number } | null => {
        const f = inputs.floatMv[d]
        if (!f) return null
        const shA = f.SH_A
        const sz = f.SZ_MARKET
        if (shA === null || shA === undefined || sz === null || sz === undefined) return null
        let shStar = 0
        if (d >= SH_STAR_START) {
          const v = f.SH_STAR
          if (v === null || v === undefined) return null
          shStar = v
        }
        const total = shA + shStar + sz
        if (!(total > 0)) return null
        return { total, rzyeYi: 0 }
      }
      // 每个交易日 t：在 t−1、t−2 … t−5 这 5 个交易日里找最近的完整两融日（SSE+SZSE），且当期流通市值齐全
      return buildFromDailyObs(days, def, (t) => {
        const ti = upperBound(days, t) - 1 // t 在 days 中的下标
        for (let back = 1; back <= 5; back++) {
          const di = ti - back
          if (di < 0) break
          const d = days[di]
          const mi = lastLE(inputs.marginDays, d)
          if (mi < 0 || inputs.marginDays[mi] !== d) continue // 该日不是两融完整日
          const rzyeYuan = inputs.marginRzyeYuan[mi]
          if (!(rzyeYuan > 0)) continue
          const f = floatOf(d)
          if (!f) continue
          const ratioPct = rzyeYuan / f.total / 1e6 // 元 ÷ 亿元 ÷ 1,000,000 = 比值(%)
          const signed = def.direction === -1 ? -ratioPct : ratioPct
          return {
            raw: signed,
            dataDate: d,
            detail: {
              ratio_pct: round10(ratioPct),
              rzye_yi: round10(rzyeYuan / 1e8),
              float_mv_yi: round10(f.total),
              margin_day: d,
              direction: def.direction === -1 ? 'reverse' : 'same',
            },
          }
        }
        return null
      })
    }
    case 'afre_impulse':
    case 'flow_proxy_impulse':
      return buildFromMonthlyObs(days, def, afreObsFromInputs(inputs, def))
    default:
      return buildFromMonthlyObs(days, def, monthlyObsFromPoints(inputs, def))
  }
}

/** 组装面板：对一组因子定义逐个算原值与分位 */
export function buildPanel(inputs: PanelInputs, defs: FactorDef[]): Panel {
  const values: Record<string, Record<string, FactorValue>> = {}
  for (const def of defs) values[def.name] = buildFactorValues(inputs, def)
  return { days: inputs.days, values }
}

// ---------------------------------------------------------------------------
// 从数据库读入（只读）
// ---------------------------------------------------------------------------
function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

export function loadInputs(db: Database.Database): PanelInputs {
  const days = (db.prepare(`SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 ORDER BY cal_date`).all() as Array<{ cal_date: string }>).map((r) => String(r.cal_date))
  const bondRows = db.prepare(`SELECT date, y_10y, y_1y FROM v_bond_yield_daily ORDER BY date`).all() as Array<{ date: string; y_10y: number | null; y_1y: number | null }>
  const bondDates = bondRows.map((r) => String(r.date).replace(/-/g, ''))
  const bondY10y = bondRows.map((r) => (r.y_10y === null || r.y_10y === undefined ? null : Number(r.y_10y)))
  const bondY1y = bondRows.map((r) => (r.y_1y === null || r.y_1y === undefined ? null : Number(r.y_1y)))

  const indexPe: Record<string, number | null> = {}
  for (const r of db.prepare(`SELECT trade_date, pe_ttm FROM v_index_dailybasic_latest WHERE ts_code = '000300.SH' ORDER BY trade_date`).all() as Array<{ trade_date: string; pe_ttm: number | null }>) {
    indexPe[String(r.trade_date)] = r.pe_ttm === null || r.pe_ttm === undefined ? null : Number(r.pe_ttm)
  }
  const indexClose: Record<string, number> = {}
  const indexOpen: Record<string, number> = {}
  for (const r of db.prepare(`SELECT trade_date, close, open FROM v_index_daily_latest WHERE ts_code = '000300.SH' ORDER BY trade_date`).all() as Array<{ trade_date: string; close: number; open: number }>) {
    if (r.close !== null && r.close !== undefined) indexClose[String(r.trade_date)] = Number(r.close)
    if (r.open !== null && r.open !== undefined) indexOpen[String(r.trade_date)] = Number(r.open)
  }

  const marginRows = db.prepare(`SELECT trade_date, rzye_total FROM v_margin_sh_sz_daily WHERE is_complete = 1 ORDER BY trade_date`).all() as Array<{ trade_date: string; rzye_total: number }>
  const marginDays = marginRows.map((r) => String(r.trade_date))
  const marginRzyeYuan = marginRows.map((r) => Number(r.rzye_total))

  const floatMv: PanelInputs['floatMv'] = {}
  for (const r of db.prepare(`SELECT trade_date, ts_code, float_mv FROM v_daily_info_latest WHERE ts_code IN ('SH_A','SH_STAR','SZ_MARKET')`).all() as Array<{ trade_date: string; ts_code: string; float_mv: number | null }>) {
    const d = String(r.trade_date)
    const cur = floatMv[d] ?? {}
    cur[r.ts_code as 'SH_A' | 'SH_STAR' | 'SZ_MARKET'] = r.float_mv === null || r.float_mv === undefined ? null : Number(r.float_mv)
    floatMv[d] = cur
  }

  const macroMonthly: Record<string, MonthlyPoint[]> = {}
  for (const r of db.prepare(`SELECT indicator, period, value, publish_date FROM v_macro_latest WHERE indicator IN ('pmi','ppi_yoy','afre_stock_yoy') AND value IS NOT NULL ORDER BY indicator, period`).all() as Array<{ indicator: string; period: string; value: number; publish_date: string | null }>) {
    const list = macroMonthly[r.indicator] ?? (macroMonthly[r.indicator] = [])
    list.push({ period: String(r.period), value: Number(r.value), publishDate: String(r.publish_date ?? '').replace(/-/g, '') })
  }

  const releaseCal: PanelInputs['releaseCal'] = {}
  if (tableExists(db, 'release_calendar')) {
    for (const r of db.prepare(`SELECT release_series, period, publish_date, is_est FROM release_calendar`).all() as Array<{ release_series: string; period: string; publish_date: string; is_est: number }>) {
      releaseCal[`${r.release_series}|${r.period}`] = { publishDate: String(r.publish_date).replace(/-/g, ''), isEst: Number(r.is_est) === 1 }
    }
  }

  let afreHistory: AfreMonth[] | null = null
  if (tableExists(db, 'afre_history_monthly')) {
    const rows = db.prepare(
      `SELECT month, stock_yoy_at_release_pct, stock_yoy_revised_pct, afre_impulse_at_release_pp, afre_impulse_revised_pp,
              afre_impulse_recommended_pp, proxy_impulse_ttm_pp, proxy_caliber_valid, flow_publish_date, stock_publish_date
       FROM afre_history_monthly ORDER BY month`,
    ).all() as Array<Record<string, unknown>>
    if (rows.length > 0) {
      const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
      afreHistory = rows.map((r) => ({
        month: String(r.month),
        yoyFirst: num(r.stock_yoy_at_release_pct),
        yoyCurrent: num(r.stock_yoy_revised_pct),
        impulseFirst: num(r.afre_impulse_at_release_pp),
        impulseRevised: num(r.afre_impulse_revised_pp),
        impulseRecommended: num(r.afre_impulse_recommended_pp),
        proxyImpulse: num(r.proxy_impulse_ttm_pp),
        proxyValid: Number(r.proxy_caliber_valid) === 1,
        flowPublish: r.flow_publish_date ? String(r.flow_publish_date).replace(/-/g, '') : null,
        stockPublish: r.stock_publish_date ? String(r.stock_publish_date).replace(/-/g, '') : null,
      }))
    }
  }

  return { days, bondDates, bondY10y, bondY1y, indexPe, indexClose, indexOpen, marginDays, marginRzyeYuan, floatMv, macroMonthly, releaseCal, afreHistory }
}
