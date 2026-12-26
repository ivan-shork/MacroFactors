/**
 * 市场温度综合评分 + 值博率（item 31 / design-spec §5.8；口径冻结自 docs/research-market-composite-score.md §1/§2）：
 * - 纯函数、只读派生，不产仓位、不进宏观综合分 S、不碰 v1/v2 冻结/回测/跟踪账本；
 * - 9 项 → 0–100（冷=高分）：分位型为 5 年 = 60 个月末观测的滚动中位秩分位（reverse 项为 100−分位）；
 *   全指 250 日乖离（post-launch 2011-08-02 起）score = clamp(50 − 1.5×BIAS, 0, 100)；哨兵同理（仅负背离；
 *   门控仅 div ≤ −5pp 时计入）；信用利差门控仅 spread ≥ 1.0pp（危机区）时计入；回购连续 0 权；
 * - W_salience 权重：破净率 2.0 / 全指乖离 2.0 / 换手率 1.0 / 300PB 1.0 / 哨兵 1.0×门控 /
 *   股息率ERP 0.5（饱和标注）/ 信用利差 0.25×门控 / 新发 0.25（降权+滞后）/ 回购 0（0权）；
 *   门控 OFF / 0权不计入加权分母，有效项权重重归一（与研究 composite.py 一致：可用项权重归一化）；
 * - 综合分 = Σ(w×score)/Σw（当前 69.2，2026-11-30 月末；新发用最新完整月 2026-10）；
 * - 值博率 = 历史同分带 [floor10, floor10+10) 月份的前向 6m/12m（126/244 交易日）510300 全收益（含股息）
 *   分布：P(正)、赔率 E[上行]/E[下行]、bootstrap 95% CI（种子 20261226、1000 次、Python random 兼容 MT19937）；
 *   仅用样本内 ≤ 2023-12-29 建分布；历史条件赔率，非预测非承诺；
 * - 仅样本内 ≤2023-12-29 选权/标定；2024+ 仅描述（episode 对照展示）。
 */
import type {
  MarketTempComposite,
  MarketTempCompositeEpisode,
  MarketTempCompositeGate,
  MarketTempCompositeItem,
  MarketTempOddsRow,
  MarketTempSeparation,
  MarketTempValueBet,
} from './panel-types'

export const COMPOSITE_CUTOFF = '20231229'
export const COMPOSITE_WINDOW = 60
export const COMPOSITE_WEIGHT_MULT = 1.5
export const COMPOSITE_CREDIT_GATE = 1.0
export const COMPOSITE_SENTINEL_GATE = -5.0
export const BIAS985_START = '20110802'
export const BIAS300_START = '20050408'
export const BOOTSTRAP_SEED = 20261226
export const BOOTSTRAP_RUNS = 1000

export interface MarketCompositeInput {
  /** SSE 开市日历（YYYYMMDD 升序） */
  calendar: string[]
  /** 日频输入（YYYYMMDD → 值） */
  turnoverDaily: Record<string, number>
  belowDaily: Record<string, number>
  creditDaily: Record<string, number>
  pb300Daily: Record<string, number>
  /** 指数收盘（YYYYMMDD → close）与月末乖离所需起点 */
  close985Daily: Record<string, number>
  close300Daily: Record<string, number>
  /** 月频输入（YYYYMM → 值） */
  erpMonthly: Record<string, number>
  newfundMonthly: Record<string, number>
  /** 510300 全收益（含股息）日线输入（YYYYMMDD） */
  etfCloseDaily: Record<string, number>
  etfAdjDaily: Record<string, number>
  /** 最新有效数据日（YYYYMMDD），用于定位最新完整月末 */
  latestDataDate: string
}

export type MonthValues = Record<string, number>

export const COMPOSITE_ITEM_DEFS: Array<{
  key: string
  itemKey: string
  name: string
  weight: number
}> = [
  { key: 'break', itemKey: 'T2_below', name: '破净率', weight: 2.0 },
  { key: 'bias', itemKey: 'T6_bias985', name: '全指250日乖离', weight: 2.0 },
  { key: 'turnover', itemKey: 'T1_turn', name: '换手率', weight: 1.0 },
  { key: 'pb', itemKey: 'T3_pb300', name: '300PB', weight: 1.0 },
  { key: 'sentinel', itemKey: 'T7_sentinel', name: '全指vs300哨兵', weight: 1.0 },
  { key: 'diverp', itemKey: 'T4_divERP', name: '股息率ERP', weight: 0.5 },
  { key: 'spread', itemKey: 'T5_credit', name: '信用利差', weight: 0.25 },
  { key: 'newfund', itemKey: 'T8_newfund', name: '新发偏股基金', weight: 0.25 },
  { key: 'buyback', itemKey: 'T9_buyback', name: '回购预案潮', weight: 0.0 },
]

/** 已知底/顶（样本内选权用）与 2024 描述对照点（见 research-market-composite-score.md §1.5） */
const BOTTOM_EPISODES = ['20121203', '20160127', '20181018', '20220426', '20221031']
const TOP_EPISODES = ['20150612', '20210210']
const EPISODE_VIEWS: Array<{ date: string; day: string; tag: string; good: boolean; note: string }> = [
  { date: '2018-10', day: '20181018', tag: '最冷', good: true, note: '擅长：深度底（破净/换手/乖离/PB 同冷）' },
  { date: '2015-06', day: '20150612', tag: '最暖', good: true, note: '擅长：泡沫顶（各项同暖）' },
  { date: '2021-02', day: '20210210', tag: '顶误判', good: false, note: '不擅长：结构市小微盘便宜→破净高误导' },
  { date: '2024-09', day: '20240923', tag: '政策底漏', good: false, note: '不擅长：乖离不深→漏政策底（描述）' },
]

/** 月历月末（每个自然月最后一个开市日；YYYYMMDD） */
export function mtMonthEnds(calendar: string[]): string[] {
  const cal = calendar.filter((d) => /^\d{8}$/.test(d)).sort()
  const out: string[] = []
  for (let i = 0; i < cal.length; i++) {
    const nxt = i + 1 < cal.length ? cal[i + 1] : null
    if (nxt === null || nxt.slice(0, 6) !== cal[i].slice(0, 6)) out.push(cal[i])
  }
  return out
}

/** 日频 → 月末值：每月取 ≤ 月末的最后一个有效观测（对应研究 dailyToME） */
export function mtDailyToMonthEnd(daily: Record<string, number>, monthEnds: string[]): MonthValues {
  const byMonth = new Map<string, Array<[string, number]>>()
  for (const d of Object.keys(daily).sort()) {
    const v = daily[d]
    if (v === null || v === undefined || !Number.isFinite(v)) continue
    const ym = d.slice(0, 6)
    const arr = byMonth.get(ym)
    if (arr) arr.push([d, v])
    else byMonth.set(ym, [[d, v]])
  }
  const out: MonthValues = {}
  for (const me of monthEnds) {
    const days = byMonth.get(me.slice(0, 6))
    if (!days) continue
    let best: [string, number] | null = null
    for (const p of days) {
      if (p[0] <= me && (!best || p[0] > best[0])) best = p
    }
    if (best) out[me] = best[1]
  }
  return out
}

/** 月频（YYYYMM）→ 月末（仅当该月有非空值） */
export function mtMonthlyToMonthEnd(monthly: Record<string, number>, monthEnds: string[]): MonthValues {
  const out: MonthValues = {}
  for (const me of monthEnds) {
    const v = monthly[me.slice(0, 6)]
    if (v !== undefined && v !== null && Number.isFinite(v)) out[me] = v
  }
  return out
}

/**
 * 日频 BIAS_N（%）：按交易日历顺序取 start 起有收盘的日期，MA 为最近 N 个有效收盘的简单均值（含当日）。
 * 前 N−1 个观测无值（对应研究 biasSeries(index, start, N)）。
 */
export function mtBiasFromCalendar(
  closes: Record<string, number>,
  calendar: string[],
  start: string,
  window = 250,
): Record<string, number> {
  const seq: Array<[string, number]> = []
  for (const d of calendar) {
    if (d < start) continue
    const c = closes[d]
    if (c !== undefined && c !== null && Number.isFinite(c) && c > 0) seq.push([d, c])
  }
  const vals = seq.map((p) => p[1])
  const out: Record<string, number> = {}
  let s = 0
  for (let i = 0; i < seq.length; i++) {
    s += vals[i]
    if (i >= window) s -= vals[i - window]
    if (i + 1 >= window) {
      const ma = s / window
      out[seq[i][0]] = ((vals[i] - ma) / ma) * 100
    }
  }
  return out
}

/** 滚动 60 个月末观测中位秩分位（reverse=true 时 100−分位；窗口不足 60 不输出） */
export function mtRollingPct(meValues: MonthValues, reverse = false, win = COMPOSITE_WINDOW): MonthValues {
  const dates = Object.keys(meValues).sort()
  const arr = dates.map((d) => meValues[d])
  const out: MonthValues = {}
  for (let i = 0; i < dates.length; i++) {
    const lo = Math.max(0, i - win + 1)
    const w = arr.slice(lo, i + 1)
    if (w.length < win) continue
    const v = arr[i]
    let less = 0
    let eq = 0
    for (const x of w) {
      if (x < v - 1e-9) less++
      else if (Math.abs(x - v) <= 1e-9) eq++
    }
    const p = ((less + 0.5 * eq) / w.length) * 100
    out[dates[i]] = reverse ? 100 - p : p
  }
  return out
}

export function mtClampScore(bias: number): number {
  return Math.max(0, Math.min(100, 50 - COMPOSITE_WEIGHT_MULT * bias))
}

export function mtLastLE(sortedDates: string[], x: string): number {
  let lo = 0
  let hi = sortedDates.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sortedDates[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

// ---------------------------------------------------------------------------
// Python random.Random(seed) 兼容的 MT19937（用于复现研究 bootstrap CI；seed=20261226）
// CPython 对整数种子按 32-bit little-endian 词表调用 init_by_array。
// ---------------------------------------------------------------------------
export class PyRandom {
  private readonly mt = new Uint32Array(624)
  private mti = 624

  constructor(seed: number) {
    const key: number[] = []
    let n = Math.abs(Math.trunc(seed))
    if (n === 0) key.push(0)
    while (n > 0) {
      key.push(n % 4294967296)
      n = Math.floor(n / 4294967296)
    }
    this.initByArray(key)
  }

  private initGenrand(s: number): void {
    this.mt[0] = s >>> 0
    for (let i = 1; i < 624; i++) {
      const prev = this.mt[i - 1]
      this.mt[i] = (Math.imul(1812433253, prev ^ (prev >>> 30)) + i) >>> 0
    }
    this.mti = 624
  }

  private initByArray(key: number[]): void {
    this.initGenrand(19650218)
    const N = 624
    let i = 1
    let j = 0
    const k = Math.max(N, key.length)
    for (let c = 0; c < k; c++) {
      const prev = this.mt[i - 1]
      const t = prev ^ (prev >>> 30)
      const a = (this.mt[i] ^ Math.imul(t, 1664525)) >>> 0
      this.mt[i] = (a + key[j] + j) >>> 0
      i++
      j++
      if (i >= N) {
        this.mt[0] = this.mt[N - 1]
        i = 1
      }
      if (j >= key.length) j = 0
    }
    for (let c = 0; c < N - 1; c++) {
      const prev = this.mt[i - 1]
      const t = prev ^ (prev >>> 30)
      const a = (this.mt[i] ^ Math.imul(t, 1566083941)) >>> 0
      this.mt[i] = (a - i) >>> 0
      i++
      if (i >= N) {
        this.mt[0] = this.mt[N - 1]
        i = 1
      }
    }
    this.mt[0] = 0x80000000
  }

  private genrandUint32(): number {
    let y: number
    if (this.mti >= 624) {
      for (let kk = 0; kk < 624; kk++) {
        const y0 = (this.mt[kk] & 0x80000000) | (this.mt[(kk + 1) % 624] & 0x7fffffff)
        let v = this.mt[(kk + 397) % 624] ^ (y0 >>> 1)
        if (y0 & 1) v ^= 0x9908b0df
        this.mt[kk] = v >>> 0
      }
      this.mti = 0
    }
    y = this.mt[this.mti++]
    y ^= y >>> 11
    y ^= (y << 7) & 0x9d2c5680
    y ^= (y << 15) & 0xefc60000
    y ^= y >>> 18
    return y >>> 0
  }

  /** Python randrange(n)（_randbelow_with_getrandbits：k = n.bit_length()） */
  randrange(n: number): number {
    if (!Number.isInteger(n) || n <= 0) throw new Error(`randrange(n) 需要正整数：${n}`)
    const k = n.toString(2).length
    for (;;) {
      let r = 0
      let bits = 0
      // k <= 32（实际 n 很小）；getrandbits(k) 一次 genrand_uint32 >> (32-k)
      if (k <= 32) {
        r = this.genrandUint32() >>> (32 - k)
      } else {
        // 通用路径（不用于当前 N≤244）
        while (bits < k) {
          const take = Math.min(32, k - bits)
          r = r * Math.pow(2, take) + (this.genrandUint32() >>> (32 - take))
          bits += take
        }
      }
      if (r < n) return r
    }
  }
}

function mean(xs: number[]): number {
  let s = 0
  for (const x of xs) s += x
  return s / xs.length
}

function signed(v: number, digits: number): string {
  return v.toFixed(digits).replace(/^-/, '−')
}

function formatDay(d: string): string {
  const s = String(d ?? '').replace(/-/g, '')
  return s.length >= 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : String(d ?? '')
}

function fmtRange(nums: number[], digits = 2): string {
  if (nums.length === 0) return '—'
  const min = Math.min(...nums)
  const max = Math.max(...nums)
  return min === max ? min.toFixed(digits) : `${min.toFixed(digits)}–${max.toFixed(digits)}`
}

function nearestMonthEnd(monthEnds: string[], day: string): string | null {
  const ym = day.slice(0, 6)
  for (const me of monthEnds) if (me.slice(0, 6) === ym) return me
  return null
}

interface CompositeSeries {
  monthEnds: string[]
  sc: Record<string, MonthValues>
  raw: {
    creditME: MonthValues
    sentinelME: MonthValues
    belowME: MonthValues
    bias985ME: MonthValues
    turnoverME: MonthValues
  }
}

function buildSeries(input: MarketCompositeInput): CompositeSeries {
  const calendar = input.calendar.filter((d) => /^\d{8}$/.test(d)).sort()
  const monthEnds = mtMonthEnds(calendar)
  const turnoverME = mtDailyToMonthEnd(input.turnoverDaily, monthEnds)
  const belowME = mtDailyToMonthEnd(input.belowDaily, monthEnds)
  const creditME = mtDailyToMonthEnd(input.creditDaily, monthEnds)
  const pbME = mtDailyToMonthEnd(input.pb300Daily, monthEnds)
  const erpME = mtMonthlyToMonthEnd(input.erpMonthly, monthEnds)
  const nfME = mtMonthlyToMonthEnd(input.newfundMonthly, monthEnds)
  const bias985Daily = mtBiasFromCalendar(input.close985Daily, calendar, BIAS985_START)
  const bias300Daily = mtBiasFromCalendar(input.close300Daily, calendar, BIAS300_START)
  const bias985ME = mtDailyToMonthEnd(bias985Daily, monthEnds)
  const bias300ME = mtDailyToMonthEnd(bias300Daily, monthEnds)
  const sentinelME: MonthValues = {}
  for (const me of Object.keys(bias985ME).sort()) {
    if (bias300ME[me] !== undefined) sentinelME[me] = bias985ME[me] - bias300ME[me]
  }
  const t6: MonthValues = {}
  for (const me of Object.keys(bias985ME)) t6[me] = mtClampScore(bias985ME[me])
  const t7: MonthValues = {}
  for (const me of Object.keys(sentinelME)) t7[me] = mtClampScore(sentinelME[me])
  return {
    monthEnds,
    sc: {
      T1_turn: mtRollingPct(turnoverME, true),
      T2_below: mtRollingPct(belowME, false),
      T3_pb300: mtRollingPct(pbME, true),
      T4_divERP: mtRollingPct(erpME, false),
      T5_credit: mtRollingPct(creditME, false),
      T6_bias985: t6,
      T7_sentinel: t7,
      T8_newfund: mtRollingPct(nfME, true),
      T9_buyback: {},
    },
    raw: { creditME, sentinelME, belowME, bias985ME, turnoverME },
  }
}

function gateAt(series: CompositeSeries, itemKey: string, me: string): boolean {
  if (itemKey === 'T5_credit') return (series.raw.creditME[me] ?? 0) >= COMPOSITE_CREDIT_GATE
  if (itemKey === 'T7_sentinel') return (series.raw.sentinelME[me] ?? 0) <= COMPOSITE_SENTINEL_GATE
  return true
}

/** 某月末的历史综合分（严格该月；缺项的可用项权重归一化） */
function compositeAtExact(series: CompositeSeries, me: string): number | null {
  let sum = 0
  let wsum = 0
  for (const def of COMPOSITE_ITEM_DEFS) {
    if (def.weight <= 0) continue
    const score = series.sc[def.itemKey]?.[me]
    if (score === undefined || !Number.isFinite(score)) continue
    if (!gateAt(series, def.itemKey, me)) continue
    sum += def.weight * score
    wsum += def.weight
  }
  if (wsum <= 0) return null
  return sum / wsum
}

function labelOf(score: number): { label: string; tone: 'cold' | 'warm' | 'neutral' } {
  if (score >= 80) return { label: '极冷 · 严重低估区域', tone: 'cold' }
  if (score >= 60) return { label: '偏冷 · 机会区域', tone: 'cold' }
  if (score >= 40) return { label: '中性', tone: 'neutral' }
  if (score >= 20) return { label: '偏暖 · 偏贵', tone: 'warm' }
  return { label: '极暖 · 亢奋区域', tone: 'warm' }
}

function buildValueBet(
  series: CompositeSeries,
  input: MarketCompositeInput,
  score: number,
): MarketTempValueBet {
  const low = Math.floor(score / 10) * 10
  const band: [number, number] = [low, low + 10]
  const calendar = input.calendar.filter((d) => /^\d{8}$/.test(d)).sort()
  const days = calendar.filter((d) => d <= COMPOSITE_CUTOFF)
  // 510300 全收益日收益（close×adj；与 v2/研究 mfcore 同式；缺失日收益 0）
  const close: Record<string, number> = {}
  for (const d of Object.keys(input.etfCloseDaily)) {
    if (d <= COMPOSITE_CUTOFF) close[d] = input.etfCloseDaily[d]
  }
  const adj: Record<string, number> = {}
  for (const d of Object.keys(input.etfAdjDaily)) {
    if (d <= COMPOSITE_CUTOFF) adj[d] = input.etfAdjDaily[d]
  }
  const adjDates = Object.keys(adj).sort()
  const ret = new Array<number>(days.length).fill(0)
  for (let k = 1; k < days.length; k++) {
    const p = days[k - 1]
    const d = days[k]
    if (close[p] && close[d] && Number.isFinite(close[p]) && Number.isFinite(close[d])) {
      const iP = mtLastLE(adjDates, p)
      const iD = mtLastLE(adjDates, d)
      if (iP >= 0 && iD >= 0) ret[k] = (close[d] * adj[adjDates[iD]]) / (close[p] * adj[adjDates[iP]]) - 1
    }
  }
  const dayIndex = new Map(days.map((d, i) => [d, i] as const))
  const fwd = (me: string, h: number): number | null => {
    const j = dayIndex.get(me)
    if (j === undefined) return null
    if (j + h > days.length - 1) return null
    let e = 1
    for (let k = j + 1; k <= j + h; k++) e *= 1 + ret[k]
    return e - 1
  }

  // 历史同带月份（仅样本内 ≤ 2023-12-29；严格当月分项，缺项按可用项归一化）
  const bandMonths: string[] = []
  for (const me of series.monthEnds) {
    if (me > COMPOSITE_CUTOFF) continue
    const sc = compositeAtExact(series, me)
    if (sc === null) continue
    if (sc >= band[0] && sc < band[1]) bandMonths.push(me)
  }

  const rows: MarketTempOddsRow[] = []
  for (const [h, label] of [
    [126, '6m'],
    [244, '12m'],
  ] as Array<[number, '6m' | '12m']>) {
    const samples: number[] = []
    for (const me of bandMonths) {
      const r = fwd(me, h)
      if (r !== null) samples.push(r)
    }
    const n = samples.length
    if (n === 0) {
      rows.push({
        horizon: label,
        label,
        n: 0,
        p: null,
        pCi: null,
        odds: null,
        oddsCi: null,
        sampleLevel: 'event',
        sampleNote: 'N=0',
      })
      continue
    }
    const pos = samples.filter((r) => r > 0)
    const neg = samples.filter((r) => r <= 0)
    const p = pos.length / n
    const odds = pos.length > 0 && neg.length > 0 ? mean(pos) / Math.abs(mean(neg)) : null
    const rng = new PyRandom(BOOTSTRAP_SEED)
    const Ps: number[] = []
    const Os: number[] = []
    for (let b = 0; b < BOOTSTRAP_RUNS; b++) {
      const sp: number[] = []
      const sn: number[] = []
      for (let k = 0; k < n; k++) {
        const r = samples[rng.randrange(n)]
        if (r > 0) sp.push(r)
        else sn.push(r)
      }
      Ps.push(sp.length / n)
      if (sp.length > 0 && sn.length > 0) Os.push(mean(sp) / Math.abs(mean(sn)))
    }
    Ps.sort((a, b) => a - b)
    Os.sort((a, b) => a - b)
    const pCi: [number, number] = [Ps[Math.floor(0.025 * Ps.length)], Ps[Math.min(Ps.length - 1, Math.floor(0.975 * Ps.length))]]
    const oddsCi: [number, number] | null =
      Os.length > 0
        ? [Os[Os.length > 976 ? 25 : Math.floor(0.025 * Os.length)], Os[Os.length > 976 ? 975 : Math.min(Os.length - 1, Math.floor(0.975 * Os.length))]]
        : null
    const sampleLevel: MarketTempOddsRow['sampleLevel'] = n >= 20 ? 'ok' : n >= 10 ? 'few' : 'event'
    rows.push({
      horizon: label,
      label,
      n,
      p,
      pCi,
      odds,
      oddsCi,
      sampleLevel,
      sampleNote: sampleLevel === 'ok' ? 'N≥20（样本门槛通过；CI 宽，仅区域参考）' : sampleLevel === 'few' ? 'N 10–19（样本少，仅描述）' : 'N<10（仅事件）',
    })
  }
  const ns = rows.map((r) => r.n)
  const sampleN = fmtRange(ns, 0)
  return {
    band,
    bandLabel: `历史同带 [${band[0]},${band[1]}) · 510300 全收益`,
    rows,
    disclaimer: `历史条件赔率 · 非预测非承诺。样本 N ${sampleN}、CI 宽，仅作区域参考，不构成买卖依据。`,
    cutoff: formatDay(COMPOSITE_CUTOFF),
    sampleN,
  }
}

export function computeMarketComposite(input: MarketCompositeInput): MarketTempComposite | null {
  const calendar = input.calendar.filter((d) => /^\d{8}$/.test(d)).sort()
  if (calendar.length === 0) return null
  const series = buildSeries(input)
  const { monthEnds, sc, raw } = series
  const latestDataDate = input.latestDataDate.replace(/-/g, '')
  if (!/^\d{8}$/.test(latestDataDate)) return null
  // 最新完整月末：≤ 最新数据日 的最后一个月末（对应研究 latestME = max(me <= 20261225)）
  let latestME: string | null = null
  for (const me of monthEnds) if (me <= latestDataDate) latestME = me
  if (!latestME) return null

  const curCreditEntry = Object.keys(raw.creditME)
    .filter((me) => me <= latestME!)
    .sort()
    .pop()
  const curSentEntry = Object.keys(raw.sentinelME)
    .filter((me) => me <= latestME!)
    .sort()
    .pop()
  const curCredit = curCreditEntry ? raw.creditME[curCreditEntry] : 0
  const curSentinel = curSentEntry ? raw.sentinelME[curSentEntry] : 0

  const curVal = (itemKey: string): { score: number; asOf: string } | null => {
    const m = sc[itemKey]
    if (!m) return null
    const avail = Object.keys(m).filter((me) => me <= latestME!)
    if (avail.length === 0) return null
    const lm = avail.sort()[avail.length - 1]
    return { score: m[lm], asOf: lm }
  }

  const items: MarketTempCompositeItem[] = []
  for (const def of COMPOSITE_ITEM_DEFS) {
    const v = curVal(def.itemKey)
    const score = v ? v.score : null
    let gate: MarketTempCompositeGate = 'on'
    let cond: string | null = null
    if (def.itemKey === 'T5_credit') {
      if (curCredit >= COMPOSITE_CREDIT_GATE) {
        gate = 'on'
        cond = `已激活：spread ${curCredit.toFixed(3)}pp ≥ 1.0pp（危机区）`
      } else {
        gate = 'OFF'
        cond = `仅 spread≥1.0pp 激活（当前 ${curCredit.toFixed(3)}${curCredit <= 0.5 ? ' 资产荒' : ''}）`
      }
    } else if (def.itemKey === 'T7_sentinel') {
      if (curSentinel <= COMPOSITE_SENTINEL_GATE) {
        gate = 'on'
        cond = `已激活：div ${signed(curSentinel, 2)}pp ≤ −5pp（背离）`
      } else {
        gate = 'OFF'
        cond = `仅 div≤−5pp 激活（当前 ${signed(curSentinel, 2)} 沉默）`
      }
    } else if (def.itemKey === 'T4_divERP') {
      gate = '饱和'
      cond = '饱和·仅价值锚描述，非底部信号'
    } else if (def.itemKey === 'T8_newfund') {
      gate = '降权'
      cond = `宽口径失真 + 滞后 1 月（用 ${v ? `${v.asOf.slice(0, 4)}-${v.asOf.slice(4, 6)}` : '—'}）`
    } else if (def.itemKey === 'T9_buyback') {
      gate = '0权'
      cond = '常态化；净增持不采纳为信号'
    }
    items.push({
      key: def.key,
      itemKey: def.itemKey,
      name: def.name,
      weight: def.weight,
      score,
      gate,
      gateOn: gate === 'on' || gate === '饱和' || gate === '降权',
      weighted: null,
      share: null,
      cond,
      saturated: gate === '饱和',
      asOf: v ? formatDay(v.asOf) : null,
    })
  }

  const active = items.filter((it) => it.gateOn && it.score !== null && it.weight > 0)
  if (active.length === 0) return null
  const totalWeight = active.reduce((s, it) => s + it.weight, 0)
  if (totalWeight <= 0) return null
  const score = active.reduce((s, it) => s + it.weight * (it.score as number), 0) / totalWeight
  const scoreEqual = active.reduce((s, it) => s + (it.score as number), 0) / active.length
  for (const it of items) {
    if (it.gateOn && it.score !== null && it.weight > 0) {
      it.weighted = it.weight * it.score
      it.share = it.weighted / totalWeight
    }
  }
  const lab = labelOf(score)

  const asOfDay = formatDay(latestME)
  const belowVal = raw.belowME[latestME]
  const bias985Val = raw.bias985ME[latestME]
  const belowTxt = belowVal !== undefined ? `破净 ${belowVal.toFixed(2)}%${belowVal <= 12 ? ' 已回落' : ''}` : ''
  const biasTxt = bias985Val !== undefined ? `全指乖离 ${signed(bias985Val, 1)}%${bias985Val > -20 ? ' 未达 −20' : ''}` : ''
  const sem =
    lab.tone === 'cold'
      ? `${score >= 80 ? '相对近 5 年分位极冷，接近严重低估区域' : '相对近 5 年分位偏冷，非绝对深度底'}；高显著项绝对读数并不极端${belowTxt || biasTxt ? `（${[belowTxt, biasTxt].filter(Boolean).join('、')}）` : ''}。`
      : lab.tone === 'neutral'
        ? '相对近 5 年分位中性；高显著项读数多空不一，非单边极端。'
        : `相对近 5 年分位${score < 20 ? '极暖，亢奋区域' : '偏暖'}；高显著项读数偏热，非精确时点。`

  const indep = '与宏观综合分独立（corr 0.219，n95）；与 MA200 中度相关（0.517，乖离含于 MA200 下方）。'
  const satNames: string[] = []
  for (const it of items) {
    if (!it.gateOn || it.weight <= 0) continue
    if (it.gate === '饱和') satNames.push('股息 ERP')
    else if (it.gate === '降权') satNames.push('新发')
  }
  const offNames: string[] = []
  for (const k of ['spread', 'sentinel']) {
    const it = items.find((x) => x.key === k)
    if (it && it.gate === 'OFF') offNames.push(k === 'spread' ? '利差' : '哨兵')
  }
  const turnItem = items.find((x) => x.key === 'turnover')
  const turnHot = turnItem && turnItem.score !== null && turnItem.score <= 30
  const caveatParts: string[] = []
  if (lab.tone === 'cold' && satNames.length > 0) {
    caveatParts.push(`偏冷读数部分由饱和/失真项（${satNames.join('、')}）抬升`)
  }
  const regimeBits: string[] = []
  if (turnHot) regimeBits.push('换手偏旺')
  if (offNames.length > 0) regimeBits.push(`${offNames.join('/')}门控 OFF`)
  if (regimeBits.length > 0) {
    const regime = turnHot && offNames.includes('利差') ? '修复期/资产荒' : '当前'
    caveatParts.push(`${regimeBits.join('、')} 反映${regime} regime`)
  }
  const caveat = caveatParts.length > 0 ? `${caveatParts.join('；')}。` : '分项可读，无饱和/门控失真项。'

  const valueBet = buildValueBet(series, input, score)

  // episode 对照（按事件月月末分项严格合成）+ 分离度（样本内底/顶）
  const episodes: MarketTempCompositeEpisode[] = EPISODE_VIEWS.map((e) => {
    const me = nearestMonthEnd(monthEnds, e.day)
    const s = me ? compositeAtExact(series, me) : null
    return {
      date: e.date,
      monthEnd: me ? formatDay(me) : null,
      score: s,
      tag: e.tag,
      good: e.good,
      note: e.note,
    }
  })
  const botScores = BOTTOM_EPISODES.map((d) => {
    const me = nearestMonthEnd(monthEnds, d)
    return me ? compositeAtExact(series, me) : null
  }).filter((x): x is number => x !== null)
  const topScores = TOP_EPISODES.map((d) => {
    const me = nearestMonthEnd(monthEnds, d)
    return me ? compositeAtExact(series, me) : null
  }).filter((x): x is number => x !== null)
  const bottomMean = botScores.length ? mean(botScores) : null
  const topMean = topScores.length ? mean(topScores) : null
  const separation: MarketTempSeparation = {
    value: bottomMean !== null && topMean !== null ? bottomMean - topMean : null,
    bottomMean,
    topMean,
    nBottom: botScores.length,
    nTop: topScores.length,
    note: '2007/2008 因 5y 分位未满窗不可评分。',
  }

  const activeCount = active.length
  const weightNote = `W_salience（预登记研究权重）：破净率 2 / 全指250日乖离 2 / 换手率 1 / 300PB 1 / 哨兵 1×门控 / 股息率ERP 0.5（饱和）/ 信用利差 0.25×门控 / 新发偏股基金 0.25（降权）/ 回购预案潮 0（0权）；门控 OFF / 0权不计入加权分母，有效项权重重归一（当前 ${activeCount} 项参与，权合 ${totalWeight.toFixed(2)}）。`

  return {
    method: 'W_salience',
    score,
    scoreEqual,
    label: lab.label,
    labelTone: lab.tone,
    asOf: asOfDay,
    band: [0, 100],
    totalWeight,
    activeItems: activeCount,
    items,
    sem,
    indep,
    caveat,
    weightNote,
    methodNote: '评分口径：月末决策日 · 60个月末分位 · 按月跳档',
    valueBet,
    episodes,
    separation,
  }
}
