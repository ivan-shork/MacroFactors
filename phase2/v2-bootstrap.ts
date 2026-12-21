/**
 * factor-spec-v2 §4.3 预登记 bootstrap（只用于主段 2016-03-01~2023-12-29，样本内）：
 * - 候选与 B2 日收益配对重采样；块 = 日历季度（2016–2023 共 32 块）；
 * - 有放回抽块拼接至原长度 N（块可重复，末块截断）；1000 次；
 * - RNG = mulberry32，种子 20261221；90% CI 用排序后最近秩：下界 sorted[50]、上界 sorted[950]（0 起，1000 次）；
 * - 每次重算两条净值路径的年化与 MDD 取差：年化差 = 候选 − B2；回撤差 = 候选 − B2。
 * 判定④（§4.4）：回撤差 90% CI 上界 < 0，且年化差 90% CI 下界 ≥ −1.0pp。
 */
import { TRADING_DAYS_PER_YEAR } from './spec'
import { V2_BOOTSTRAP_RUNS, V2_BOOTSTRAP_SEED } from './v2-spec'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 按日历季度切块（如 2016-03-01~2023-12-29 → 2016Q1..2023Q4 共 32 块） */
export function buildQuarterBlocks(dates: string[]): number[][] {
  const quarters: Array<{ key: string; from: number; to: number }> = []
  for (let i = 0; i < dates.length; i++) {
    const d = dates[i]
    const q = Math.floor((Number(d.slice(4, 6)) - 1) / 3) + 1
    const key = `${d.slice(0, 4)}Q${q}`
    const last = quarters[quarters.length - 1]
    if (last && last.key === key) last.to = i
    else quarters.push({ key, from: i, to: i })
  }
  return quarters.map((q) => {
    const idx: number[] = []
    for (let i = q.from; i <= q.to; i++) idx.push(i)
    return idx
  })
}

function dailyReturns(eq: number[], eqBase: number): number[] {
  const out = new Array<number>(eq.length)
  let prev = eqBase
  for (let j = 0; j < eq.length; j++) {
    out[j] = eq[j] / prev - 1
    prev = eq[j]
  }
  return out
}

export function pathStatsFromReturns(returns: number[], indices: number[], eqBase: number): { ann: number; mdd: number } {
  const n = indices.length
  let e = eqBase
  let peak = eqBase
  let mdd = 0
  for (let t = 0; t < n; t++) {
    e *= 1 + returns[indices[t]]
    if (e > peak) peak = e
    const dd = 1 - e / peak
    if (dd > mdd) mdd = dd
  }
  const ann = n > 0 ? Math.pow(e / eqBase, TRADING_DAYS_PER_YEAR / n) - 1 : 0
  return { ann, mdd }
}

export interface V2BootstrapOptions {
  runs?: number
  seed?: number
  ciLevel?: number
}

export interface V2BootstrapResult {
  method: { runs: number; seed: number; ciLevel: number; blocks: number; blockLengths: number[]; ciRanks: [number, number] }
  window: { startDate: string; endDate: string; days: number }
  point: {
    candidateAnn: number
    b2Ann: number
    candidateMdd: number
    b2Mdd: number
    annDiff: number
    mddDiff: number
  }
  ci: {
    annLow: number
    annHigh: number
    mddLow: number
    mddHigh: number
  }
}

/** 最近秩分位（0 起下标）：下界 round(alpha×runs)，上界 round((1−alpha)×runs)；runs=1000、90% → 50 / 950 */
export function nearestRankIndex(runs: number, p: number): number {
  return Math.max(0, Math.min(runs - 1, Math.round(p * runs)))
}

export function v2BlockBootstrap(
  dates: string[],
  candEq: number[],
  candEqBase: number,
  b2Eq: number[],
  b2EqBase: number,
  opts: V2BootstrapOptions = {},
): V2BootstrapResult {
  const runs = Math.max(1, Math.floor(opts.runs ?? V2_BOOTSTRAP_RUNS))
  const seed = opts.seed ?? V2_BOOTSTRAP_SEED
  const ciLevel = opts.ciLevel ?? 0.9
  const n = dates.length
  if (candEq.length !== n || b2Eq.length !== n) {
    throw new Error(`v2 bootstrap 输入长度不一致：dates ${n}，candidate ${candEq.length}，B2 ${b2Eq.length}`)
  }
  if (n < 2) throw new Error('v2 bootstrap 需要至少 2 个交易日')
  const blocks = buildQuarterBlocks(dates)
  const rC = dailyReturns(candEq, candEqBase)
  const rB = dailyReturns(b2Eq, b2EqBase)
  const allIdx = Array.from({ length: n }, (_, i) => i)
  const ptC = pathStatsFromReturns(rC, allIdx, candEqBase)
  const ptB = pathStatsFromReturns(rB, allIdx, b2EqBase)

  const rng = mulberry32(seed)
  const annDiffs: number[] = new Array(runs)
  const mddDiffs: number[] = new Array(runs)
  const sample: number[] = new Array(n)
  for (let r = 0; r < runs; r++) {
    let filled = 0
    while (filled < n) {
      const b = blocks[Math.floor(rng() * blocks.length)]
      for (let k = 0; k < b.length && filled < n; k++) sample[filled++] = b[k]
    }
    const c = pathStatsFromReturns(rC, sample, candEqBase)
    const b2 = pathStatsFromReturns(rB, sample, b2EqBase)
    annDiffs[r] = c.ann - b2.ann
    mddDiffs[r] = c.mdd - b2.mdd
  }
  annDiffs.sort((a, b) => a - b)
  mddDiffs.sort((a, b) => a - b)
  const alpha = (1 - ciLevel) / 2
  const lo = nearestRankIndex(runs, alpha)
  const hi = nearestRankIndex(runs, 1 - alpha)
  return {
    method: {
      runs,
      seed,
      ciLevel,
      blocks: blocks.length,
      blockLengths: blocks.map((b) => b.length),
      ciRanks: [lo, hi],
    },
    window: { startDate: dates[0], endDate: dates[n - 1], days: n },
    point: {
      candidateAnn: ptC.ann,
      b2Ann: ptB.ann,
      candidateMdd: ptC.mdd,
      b2Mdd: ptB.mdd,
      annDiff: ptC.ann - ptB.ann,
      mddDiff: ptC.mdd - ptB.mdd,
    },
    ci: {
      annLow: annDiffs[lo],
      annHigh: annDiffs[hi],
      mddLow: mddDiffs[lo],
      mddHigh: mddDiffs[hi],
    },
  }
}
