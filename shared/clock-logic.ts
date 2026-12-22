/**
 * 景气时钟纯逻辑（design-spec §5.6）：象限判定、描述性统计、分格热图分档与 4×4 对照表。
 * 只读 ClockPayload.points，不访问数据库与 DOM；供渲染进程与测试共用。
 * 口径：增长轴 PMI 阈值 50；通胀轴默认 PPI 同比阈值 0，可切 CPI 同比阈值 2%。
 * 后续表现 r3 / r6 为沪深300 价格指数月末收盘收益（不含股息），null 表示尚无未来月份。
 */
import type { ClockPoint } from './panel-types'

export type ClockAxisKey = 'ppi' | 'cpi'

export interface ClockAxisDef {
  key: ClockAxisKey
  periodKey: 'ppiPeriod' | 'cpiPeriod'
  label: string
  /** 通胀轴阈值（%） */
  thr: number
  /** 散点 y 轴显示范围（%） */
  lo: number
  hi: number
  step: number
}

export const CLOCK_AXES: Record<ClockAxisKey, ClockAxisDef> = {
  ppi: { key: 'ppi', periodKey: 'ppiPeriod', label: 'PPI 同比', thr: 0, lo: -10, hi: 14, step: 2 },
  cpi: { key: 'cpi', periodKey: 'cpiPeriod', label: 'CPI 同比', thr: 2, lo: -2, hi: 9, step: 1 },
}

export type QuadrantKey = 'upup' | 'updown' | 'downup' | 'downdown'

export const CLOCK_QUADRANT_ORDER: QuadrantKey[] = ['upup', 'updown', 'downup', 'downdown']

/** 象限名用通用叫法，只作解释 */
export const CLOCK_QUADRANTS: Record<QuadrantKey, { name: string; desc: string }> = {
  upup: { name: '过热', desc: '增长 ↑ · 通胀 ↑' },
  updown: { name: '复苏', desc: '增长 ↑ · 通胀 ↓' },
  downup: { name: '滞胀', desc: '增长 ↓ · 通胀 ↑' },
  downdown: { name: '衰退', desc: '增长 ↓ · 通胀 ↓' },
}

export function clockAxisValue(p: ClockPoint, axis: ClockAxisKey): number {
  return axis === 'ppi' ? p.ppi : p.cpi
}

export function clockAxisPeriod(p: ClockPoint, axis: ClockAxisKey): string {
  return axis === 'ppi' ? p.ppiPeriod : p.cpiPeriod
}

/** 象限：PMI ≥ 50 为增长 ↑；通胀读数 ≥ 阈值 为通胀 ↑ */
export function clockQuadrant(p: ClockPoint, axis: ClockAxisKey): QuadrantKey {
  const def = CLOCK_AXES[axis]
  const growth = p.pmi >= 50 ? 'up' : 'down'
  const inflation = clockAxisValue(p, axis) >= def.thr ? 'up' : 'down'
  return `${growth}${inflation}` as QuadrantKey
}

export interface ClockStat {
  n: number
  med: number
  q1: number
  q3: number
  /** 上涨占比（>0 的月份 / 非空月份） */
  pos: number
}

/** 与原型一致的分位取值：排序后取 floor(n·f)（上限 n−1） */
export function clockQuantile(sorted: number[], f: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))]
}

export function clockStats(points: ClockPoint[], key: 'r3' | 'r6'): ClockStat | null {
  const a = points
    .map((p) => p[key])
    .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
    .sort((x, y) => x - y)
  if (!a.length) return null
  return {
    n: a.length,
    med: clockQuantile(a, 0.5),
    q1: clockQuantile(a, 0.25),
    q3: clockQuantile(a, 0.75),
    pos: a.filter((v) => v > 0).length / a.length,
  }
}

/** 带符号百分比：+3.2% / −1.4%（负号用 U+2212） */
export function clockPct(v: number, digits = 1): string {
  const s = Math.abs(v * 100).toFixed(digits)
  return `${v >= 0 ? '+' : '−'}${s}%`
}

export function clockNum(v: number, digits = 1): string {
  return v.toFixed(digits)
}

export function clockShare(part: number, total: number): string {
  if (!total) return '—'
  return `${Math.round((part / total) * 100)}%`
}

export type BucketEdges = [number, number, number]

export function clockBucket(v: number, edges: BucketEdges): number {
  return v < edges[0] ? 0 : v < edges[1] ? 1 : v < edges[2] ? 2 : 3
}

export interface ClockHeatCell {
  /** 增长档 0–3（低 → 高） */
  g: number
  /** 通胀档 0–3（低 → 高） */
  i: number
  n: number
  median: number | null
  insufficient: boolean
}

export interface ClockHeatmap {
  growthEdges: BucketEdges
  inflationEdges: BucketEdges
  growthLabels: string[]
  inflationLabels: string[]
  /** cells[i][g]，i = 通胀档 0–3（低→高），g = 增长档 0–3（低→高） */
  cells: ClockHeatCell[][]
}

function fmtEdge(v: number): string {
  return v.toFixed(1)
}

export function clockHeatmap(points: ClockPoint[], axis: ClockAxisKey): ClockHeatmap {
  const gSorted = points.map((p) => p.pmi).sort((a, b) => a - b)
  const fSorted = points.map((p) => clockAxisValue(p, axis)).sort((a, b) => a - b)
  const growthEdges: BucketEdges = gSorted.length
    ? [clockQuantile(gSorted, 0.25), clockQuantile(gSorted, 0.5), clockQuantile(gSorted, 0.75)]
    : [0, 0, 0]
  const inflationEdges: BucketEdges = fSorted.length
    ? [clockQuantile(fSorted, 0.25), clockQuantile(fSorted, 0.5), clockQuantile(fSorted, 0.75)]
    : [0, 0, 0]
  const buckets: number[][][] = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => []))
  for (const p of points) {
    if (p.r6 === null || p.r6 === undefined) continue
    const i = clockBucket(clockAxisValue(p, axis), inflationEdges)
    const g = clockBucket(p.pmi, growthEdges)
    buckets[i][g].push(p.r6)
  }
  const cells: ClockHeatCell[][] = buckets.map((row, i) =>
    row.map((vals, g) => {
      const n = vals.length
      if (n < 5) return { g, i, n, median: null, insufficient: true }
      const sorted = vals.slice().sort((a, b) => a - b)
      return { g, i, n, median: clockQuantile(sorted, 0.5), insufficient: false }
    }),
  )
  const gl = growthEdges.map(fmtEdge)
  const fl = inflationEdges.map(fmtEdge)
  const growthLabels = [`< ${gl[0]}`, `${gl[0]} ~ ${gl[1]}`, `${gl[1]} ~ ${gl[2]}`, `≥ ${gl[2]}`]
  const inflationLabels = [`< ${fl[0]}%`, `${fl[0]} ~ ${fl[1]}%`, `${fl[1]} ~ ${fl[2]}%`, `≥ ${fl[2]}%`]
  return { growthEdges, inflationEdges, growthLabels, inflationLabels, cells }
}

/** 热图着色深度（与原型一致：|中位| 到 15% 饱和，最大透明度 0.5） */
export function clockHeatAlpha(median: number): number {
  return Math.min(0.5, (Math.abs(median) / 0.15) * 0.5)
}

export interface ClockQuadrantRow {
  key: QuadrantKey
  name: string
  desc: string
  months: number
  r3: ClockStat | null
  r6: ClockStat | null
}

export function clockQuadrantTable(points: ClockPoint[], axis: ClockAxisKey): ClockQuadrantRow[] {
  return CLOCK_QUADRANT_ORDER.map((key) => {
    const sel = points.filter((p) => clockQuadrant(p, axis) === key)
    return {
      key,
      name: CLOCK_QUADRANTS[key].name,
      desc: CLOCK_QUADRANTS[key].desc,
      months: sel.length,
      r3: clockStats(sel, 'r3'),
      r6: clockStats(sel, 'r6'),
    }
  })
}

export function clockCurrent(points: ClockPoint[], axis: ClockAxisKey): { current: ClockPoint | null; quadrant: QuadrantKey | null; same: ClockPoint[] } {
  if (!points.length) return { current: null, quadrant: null, same: [] }
  const current = points[points.length - 1]
  const quadrant = clockQuadrant(current, axis)
  const same = points.filter((p) => clockQuadrant(p, axis) === quadrant)
  return { current, quadrant, same }
}

/** 格式化一条统计摘要（当前象限卡） */
export function clockStatBrief(s: ClockStat | null): string {
  if (!s) return '—'
  return `${clockPct(s.med)} 中位数 · 四分位 ${clockPct(s.q1)} ~ ${clockPct(s.q3)} · 上涨 ${Math.round(s.pos * 100)}% · ${s.n} 个月`
}

/** 规格文案：四分位带 / 分布点带截断范围 */
export const CLOCK_STRIP_CLIP: [number, number] = [-0.45, 0.65]
