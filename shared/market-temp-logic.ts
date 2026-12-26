/**
 * 市场温度辅助层（item 26 / design-spec §5.8）纯计算：
 * - 所有指标只做状态/区域描述：不产仓位、不进综合分、不碰 v2 冻结/跟踪账本/闸门；
 * - 滚动分位口径：近 5 年中位秩分位（日频窗口 1250 个有效交易日；月频窗口 60 个有效月），
 *   分位 = (小于当前值数 + 0.5×等于当前值数) / 窗口有效观测数 × 100；窗口不足时为 null（不伪造早期分位）；
 * - BIAS250 = (close / MA250 − 1) × 100，MA250 为最近 250 个交易日（含当日）简单均值；
 * - 区域标签用状态词（冷清/常温/亢奋/便宜/偏高/超跌/超买/资产荒/冰点/日光/回购潮/背离/转正），不用利多利空。
 */

export interface SeriesPoint {
  date: string
  value: number | null
}

export interface PctPoint extends SeriesPoint {
  pct: number | null
}

export const DAILY_PCT_WINDOW = 1250
export const MONTHLY_PCT_WINDOW = 60
export const BIAS_WINDOW = 250

/** 单值在中位秩口径下的百分位（0–100；空集合返回 null） */
export function medianRankPct(values: number[], current: number): number | null {
  const vals = values.filter((v) => Number.isFinite(v))
  if (vals.length === 0 || !Number.isFinite(current)) return null
  let less = 0
  let equal = 0
  for (const v of vals) {
    if (v < current - 1e-12) less++
    else if (Math.abs(v - current) <= 1e-12) equal++
  }
  return ((less + 0.5 * equal) / vals.length) * 100
}

/**
 * 滚动分位（trailing window 个有效观测，含当前；仅 value 非空才计算）。
 * 日频窗口 1250（约 5 年）、月频窗口 60（5 年）；不足窗口时 pct=null。
 */
export function rollingPercentile(points: SeriesPoint[], window: number): PctPoint[] {
  const valid: number[] = []
  const out: PctPoint[] = []
  for (const p of points) {
    if (p.value === null || p.value === undefined || !Number.isFinite(p.value)) {
      out.push({ date: p.date, value: null, pct: null })
      continue
    }
    valid.push(p.value)
    const slice = valid.length > window ? valid.slice(valid.length - window) : valid
    const pct = valid.length >= window ? medianRankPct(slice, p.value) : null
    out.push({ date: p.date, value: p.value, pct })
  }
  return out
}

export interface ClosePoint {
  date: string
  close: number
}

/** BIAS_N：close 相对最近 N 个交易日简单均线（含当日）的乖离率（%）；前 N−1 个交易日无值 */
export function biasSeries(closes: ClosePoint[], window = BIAS_WINDOW): SeriesPoint[] {
  const valid = closes.filter((c) => Number.isFinite(c.close) && c.close > 0)
  const out: SeriesPoint[] = []
  let sum = 0
  for (let i = 0; i < valid.length; i++) {
    sum += valid[i].close
    if (i >= window) sum -= valid[i - window].close
    if (i >= window - 1) {
      const ma = sum / window
      out.push({ date: valid[i].date, value: (valid[i].close / ma - 1) * 100 })
    }
  }
  return out
}

export interface DailyInfoRow {
  trade_date: string
  ts_code: string
  amount: number | null
  float_mv: number | null
  total_mv: number | null
  com_count: number | null
}

export interface StagingTurnoverRow {
  trade_date: string
  total_amount_yi: number | null
  total_float_mv_yi: number | null
  total_mv_yi: number | null
  com_count_total: number | null
  turnover_float_pct: number | null
}

/**
 * 全A换手率（成交额 / 流通市值 × 100）：
 * - 主口径从 raw_daily_info（SH_A + SH_STAR（2019-07-22 起）+ SZ_MARKET，最新 revision）逐日构造；
 * - 缺 SH_A 的交易日（2025-07-31，库内原缺行）用备料 all_a_turnover 行的合计成交额/流通市值补齐；
 * - 备料表里有而 raw_daily_info 尚无的日期（或 raw 不完整时）以备料合计值兜底；
 * - 口径与 data-staging/market-factors README §2 一致：不含北交所；不用 daily_info.tr。
 */
export function computeTurnoverSeries(
  dailyRows: DailyInfoRow[],
  stagingRows: StagingTurnoverRow[] = [],
): Array<{ date: string; value: number | null; source: 'raw_daily_info' | 'staging_fallback' }> {
  const byDate = new Map<string, Map<string, DailyInfoRow>>()
  for (const r of dailyRows) {
    const d = String(r.trade_date ?? '')
    if (!/^\d{8}$/.test(d)) continue
    let m = byDate.get(d)
    if (!m) {
      m = new Map()
      byDate.set(d, m)
    }
    m.set(String(r.ts_code), r)
  }
  const staging = new Map<string, StagingTurnoverRow>()
  for (const s of stagingRows) staging.set(String(s.trade_date), s)
  const dates = Array.from(new Set([...byDate.keys(), ...staging.keys()])).sort()
  const out: Array<{ date: string; value: number | null; source: 'raw_daily_info' | 'staging_fallback' }> = []
  for (const d of dates) {
    const m = byDate.get(d)
    const shA = m?.get('SH_A')
    const shStar = m?.get('SH_STAR')
    const sz = m?.get('SZ_MARKET')
    let value: number | null = null
    let source: 'raw_daily_info' | 'staging_fallback' = 'raw_daily_info'
    if (shA && sz && shA.amount !== null && shA.float_mv !== null && sz.amount !== null && sz.float_mv !== null) {
      const amt = Number(shA.amount) + Number(shStar?.amount ?? 0) + Number(sz.amount)
      const fmv = Number(shA.float_mv) + Number(shStar?.float_mv ?? 0) + Number(sz.float_mv)
      value = fmv > 0 ? (amt / fmv) * 100 : null
    } else {
      const s = staging.get(d)
      if (s && s.total_amount_yi !== null && s.total_float_mv_yi !== null && s.total_float_mv_yi > 0) {
        value = (Number(s.total_amount_yi) / Number(s.total_float_mv_yi)) * 100
        source = 'staging_fallback'
      } else if (s && s.turnover_float_pct !== null) {
        value = Number(s.turnover_float_pct)
        source = 'staging_fallback'
      }
    }
    if (value !== null && Number.isFinite(value)) out.push({ date: d, value, source })
  }
  return out
}

export interface BondCurveRow {
  date: string
  curve_name: string
  y_1y: number | null
  y_10y: number | null
}

/** 期限利差（10Y−1Y 国债）与信用利差（AAA 中短期票据 1Y − 国债 1Y），单位 pp */
export function computeSpreadSeries(rows: BondCurveRow[]): { credit: SeriesPoint[]; term: SeriesPoint[] } {
  const byDate = new Map<string, Map<string, { y1: number | null; y10: number | null }>>()
  for (const r of rows) {
    const d = String(r.date ?? '')
    if (!/^\d{8}$/.test(d)) continue
    let m = byDate.get(d)
    if (!m) {
      m = new Map()
      byDate.set(d, m)
    }
    m.set(String(r.curve_name), {
      y1: r.y_1y !== null && Number.isFinite(Number(r.y_1y)) ? Number(r.y_1y) : null,
      y10: r.y_10y !== null && Number.isFinite(Number(r.y_10y)) ? Number(r.y_10y) : null,
    })
  }
  const credit: SeriesPoint[] = []
  const term: SeriesPoint[] = []
  for (const d of Array.from(byDate.keys()).sort()) {
    const m = byDate.get(d)!
    const gov = m.get('中债国债收益率曲线')
    const aaa = m.get('中债中短期票据收益率曲线(AAA)')
    if (gov?.y1 !== null && gov?.y1 !== undefined && aaa?.y1 !== null && aaa?.y1 !== undefined) {
      credit.push({ date: d, value: aaa.y1 - gov.y1 })
    }
    if (gov?.y1 !== null && gov?.y1 !== undefined && gov?.y10 !== null && gov?.y10 !== undefined) {
      term.push({ date: d, value: gov.y10 - gov.y1 })
    }
  }
  return { credit, term }
}

/** 将两条按日期升序的序列（主序列为准）按主序列日期对齐；缺失日补 null */
export function alignSeries(primary: SeriesPoint[], secondary: SeriesPoint[]): SeriesPoint[] {
  const map = new Map(secondary.map((p) => [p.date, p.value] as const))
  return primary.map((p) => ({ date: p.date, value: map.has(p.date) ? (map.get(p.date) as number | null) : null }))
}

/** 取序列中最后一个非空点 */
export function lastValid(points: SeriesPoint[]): { date: string; value: number } | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]
    if (p.value !== null && p.value !== undefined && Number.isFinite(p.value)) return { date: p.date, value: p.value }
  }
  return null
}

/** 取指定日期（或之前最近一个有效点）的值；日频 episode 精确对齐事件日 */
export function valueOnDate(points: SeriesPoint[], date: string): number | null {
  const key = date.replace(/-/g, '')
  let best: number | null = null
  for (const p of points) {
    const d = p.date.replace(/-/g, '')
    if (d === key && p.value !== null && Number.isFinite(p.value)) return p.value
    if (d < key && p.value !== null && Number.isFinite(p.value)) best = p.value
    else if (d > key) break
  }
  return best
}

/** 取某日期（YYYY-MM 或 YYYYMMDD）当月最后一个有效点；用于 episode 对照读数 */
export function valueInMonth(points: SeriesPoint[], monthOrDate: string): number | null {
  const key = monthOrDate.replace(/-/g, '').slice(0, 6)
  let out: number | null = null
  for (const p of points) {
    if (!p.date.replace(/-/g, '').startsWith(key)) continue
    if (p.value !== null && Number.isFinite(p.value)) out = p.value
  }
  return out
}

export function lastPct(points: PctPoint[]): number | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i]
    if (p.pct !== null && p.value !== null) return p.pct
  }
  return null
}

export function regionToneOf(region: string): 'cold' | 'warm' | 'neutral' | 'pending' {
  if (/待补/.test(region)) return 'pending'
  if (/无明显背离/.test(region)) return 'neutral'
  if (/超跌|便宜|冷清|冰点|出清|回购潮|转正|偏低/.test(region)) return 'cold'
  if (/亢奋|超买|资产荒|日光|钱荒|背离|偏高|高位/.test(region)) return 'warm'
  return 'neutral'
}
