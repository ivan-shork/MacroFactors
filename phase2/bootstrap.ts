/**
 * 块 bootstrap 统计（factor-spec-v1 §6.4 统计项）：主回测段 main5 相对 B2 固定五成的
 * 年化收益差与最大回撤差的 90% 置信区间。
 * - 3 个日历月为一块（按交易日所属自然月切块，块内日期连续），有放回重采样；
 * - 1,000 次，固定种子 20261220（BOOTSTRAP_SEED），确定性可复现；
 * - 策略与 B2 用同一组抽到的块（配对重采样，保留同期相关性）；
 * - 年化收益差 = main − B2；最大回撤差 = main − B2（负值表示策略回撤更小）。
 * 只读：数据库以 readonly 打开，不写任何表；--write 只写 data/phase2 下的报告文件。
 */
import Database from 'better-sqlite3'
import fs from 'fs'
import { fmtDateTimeLocal } from '../scripts/util'
import { IN_SAMPLE_LAST_DATE, loadFull, makeModel, runControls, runMain } from './backtest-suite'
import { baselineParams, BOOTSTRAP_SEED, SPEC_VERSION, TRADING_DAYS_PER_YEAR } from './spec'
import { MAIN_ETF } from './etf'
import { upperBound } from './calendar'

export interface BootstrapCI {
  low: number
  high: number
}

export interface BootstrapResult {
  generatedAt: string
  specVersion: string
  segment: string
  tsCode: string
  window: { startDate: string; endDate: string; days: number }
  method: { blockMonths: number; runs: number; ciLevel: number; seed: number; blocks: number; blockLengths: number[] }
  point: {
    mainAnnReturn: number
    b2AnnReturn: number
    mainMdd: number
    b2Mdd: number
    annReturnDiff: number
    mddDiff: number
  }
  ci: { annReturnDiff: BootstrapCI; mddDiff: BootstrapCI }
}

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

/** 线性插值分位数（q ∈ [0,1]） */
export function quantile(sorted: number[], q: number): number {
  const n = sorted.length
  if (!n) return NaN
  if (n === 1) return sorted[0]
  const pos = Math.max(0, Math.min(1, q)) * (n - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

/** 按连续自然月切块，每 blockMonths 个月为一块（返回每天索引的块列表） */
export function buildMonthBlocks(dates: string[], blockMonths = 3): number[][] {
  const months: Array<{ ym: string; from: number; to: number }> = []
  for (let i = 0; i < dates.length; i++) {
    const ym = dates[i].slice(0, 6)
    const last = months[months.length - 1]
    if (last && last.ym === ym) last.to = i
    else months.push({ ym, from: i, to: i })
  }
  const blocks: number[][] = []
  for (let m = 0; m < months.length; m += blockMonths) {
    const chunk = months.slice(m, m + blockMonths)
    const from = chunk[0].from
    const to = chunk[chunk.length - 1].to
    const idx: number[] = []
    for (let i = from; i <= to; i++) idx.push(i)
    blocks.push(idx)
  }
  return blocks
}

/** 日收益序列：r[0] = eq[0]/eqBase − 1；r[j] = eq[j]/eq[j−1] − 1 */
function dailyReturns(eq: number[], eqBase: number): number[] {
  const out = new Array<number>(eq.length)
  let prev = eqBase
  for (let j = 0; j < eq.length; j++) {
    out[j] = eq[j] / prev - 1
    prev = eq[j]
  }
  return out
}

function pathFromReturns(returns: number[], indices: number[], eqBase: number): { ann: number; mdd: number } {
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

export interface BlockBootstrapOptions {
  blockMonths?: number
  runs?: number
  ciLevel?: number
  seed?: number
}

/**
 * 配对块 bootstrap：输入同一窗口的日期、两条净值序列（含初始净值 eqBase，口径同日频回测）。
 * 返回点估计与分位数置信区间。
 */
export function blockBootstrapCI(
  dates: string[],
  mainEq: number[],
  mainEqBase: number,
  b2Eq: number[],
  b2EqBase: number,
  opts: BlockBootstrapOptions = {},
): Pick<BootstrapResult, 'method' | 'point' | 'ci' | 'window'> {
  const blockMonths = opts.blockMonths ?? 3
  const runs = Math.max(1, Math.floor(opts.runs ?? 1000))
  const ciLevel = opts.ciLevel ?? 0.9
  const seed = opts.seed ?? BOOTSTRAP_SEED
  if (dates.length !== mainEq.length || dates.length !== b2Eq.length) {
    throw new Error(`bootstrap 输入长度不一致：dates ${dates.length}，main ${mainEq.length}，B2 ${b2Eq.length}`)
  }
  const n = dates.length
  if (n < 2) throw new Error('bootstrap 需要至少 2 个交易日')
  const blocks = buildMonthBlocks(dates, blockMonths)
  const rM = dailyReturns(mainEq, mainEqBase)
  const rB = dailyReturns(b2Eq, b2EqBase)

  const actualM = pathFromReturns(rM, Array.from({ length: n }, (_, i) => i), mainEqBase)
  const actualB = pathFromReturns(rB, Array.from({ length: n }, (_, i) => i), b2EqBase)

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
    const m = pathFromReturns(rM, sample, mainEqBase)
    const b2 = pathFromReturns(rB, sample, b2EqBase)
    annDiffs[r] = m.ann - b2.ann
    mddDiffs[r] = m.mdd - b2.mdd
  }
  annDiffs.sort((a, b) => a - b)
  mddDiffs.sort((a, b) => a - b)
  const alpha = (1 - ciLevel) / 2
  return {
    window: { startDate: dates[0], endDate: dates[n - 1], days: n },
    method: {
      blockMonths,
      runs,
      ciLevel,
      seed,
      blocks: blocks.length,
      blockLengths: blocks.map((b) => b.length),
    },
    point: {
      mainAnnReturn: actualM.ann,
      b2AnnReturn: actualB.ann,
      mainMdd: actualM.mdd,
      b2Mdd: actualB.mdd,
      annReturnDiff: actualM.ann - actualB.ann,
      mddDiff: actualM.mdd - actualB.mdd,
    },
    ci: {
      annReturnDiff: { low: quantile(annDiffs, alpha), high: quantile(annDiffs, 1 - alpha) },
      mddDiff: { low: quantile(mddDiffs, alpha), high: quantile(mddDiffs, 1 - alpha) },
    },
  }
}

export interface RunBootstrapOptions extends BlockBootstrapOptions {
  dbPath: string
  tsCode?: string
  now?: Date
}

/** 从只读数据库重算主回测段（样本内）main 与 B2 日频净值并做块 bootstrap；不写库 */
export function runBootstrap(opts: RunBootstrapOptions): BootstrapResult {
  const now = opts.now ?? new Date()
  const db = new Database(opts.dbPath, { readonly: true })
  try {
    const full = loadFull(db)
    const inSampleLast = full.days[upperBound(full.days, IN_SAMPLE_LAST_DATE) - 1]
    const model = makeModel(db, full, inSampleLast)
    const base = baselineParams('main5')
    base.tsCode = opts.tsCode ?? MAIN_ETF
    const main = runMain(model, base, 'main5')
    if (!main) throw new Error('主回测段 main5 无法运行（信号为空或窗口不足）')
    const ctl = runControls(model, main.windowStartIdx, main.windowEndIdx, base.tsCode, base.prelistingDivRate, base.costRate)
    if (!ctl) throw new Error('主回测段对照 B2 无法运行')
    const stat = blockBootstrapCI(main.result.dates, main.result.eq, main.result.eqBase, ctl.B2.eq, ctl.B2.eqBase, opts)
    return {
      generatedAt: fmtDateTimeLocal(now),
      specVersion: SPEC_VERSION,
      segment: 'main5',
      tsCode: base.tsCode,
      ...stat,
    }
  } finally {
    db.close()
  }
}

function pp(v: number, signed = true): string {
  const x = v * 100
  const s = Math.abs(x).toFixed(2)
  if (!signed) return `${s}pp`
  return `${x > 0 ? '+' : x < 0 ? '−' : ''}${s}pp`
}

/** 报告里的统计段落（Markdown；与 JSON 同源） */
export function renderBootstrapMarkdown(res: BootstrapResult): string {
  const L: string[] = []
  L.push('## 统计：块 bootstrap（3 个月块、1,000 次、90% 置信区间）')
  L.push('')
  L.push(`- 口径：${res.segment} 样本内 ${res.window.startDate}~${res.window.endDate}（${res.window.days} 个交易日），标的 ${res.tsCode}；${res.specVersion}`)
  L.push(
    `- 方法：按自然月每 ${res.method.blockMonths} 个月为一块（共 ${res.method.blocks} 块），有放回配对重采样 ${res.method.runs} 次（策略与 B2 抽同一组块）；${(res.method.ciLevel * 100).toFixed(0)}% 分位数置信区间；确定性种子 ${res.method.seed}`,
  )
  L.push(`- 年化收益差（main − B2）：点估计 ${pp(res.point.annReturnDiff)}，90% CI [${pp(res.ci.annReturnDiff.low)}, ${pp(res.ci.annReturnDiff.high)}]`)
  L.push(
    `- 最大回撤差（main − B2）：点估计 ${pp(res.point.mddDiff)}（负值表示策略回撤更小），90% CI [${pp(res.ci.mddDiff.low)}, ${pp(res.ci.mddDiff.high)}]`,
  )
  L.push(
    `- 对照点估计：main 年化 ${(res.point.mainAnnReturn * 100).toFixed(2)}%、最大回撤 ${(res.point.mainMdd * 100).toFixed(2)}%；B2 年化 ${(res.point.b2AnnReturn * 100).toFixed(2)}%、最大回撤 ${(res.point.b2Mdd * 100).toFixed(2)}%`,
  )
  L.push('- 说明：bootstrap 只回答“在同期相关性下，相对 B2 的收益差与回撤差有多稳定”，属 §6.4 统计项，不参与五条判定，也不用于调参。')
  return L.join('\n')
}

const BEGIN = '<!-- bootstrap:begin -->'
const END = '<!-- bootstrap:end -->'

/** 把统计段落插入/更新到既有报告（幂等；以标记包住） */
export function upsertBootstrapSection(reportPath: string, res: BootstrapResult): void {
  const section = `${BEGIN}\n${renderBootstrapMarkdown(res)}\n${END}`
  if (!fs.existsSync(reportPath)) {
    fs.writeFileSync(reportPath, `${section}\n`, 'utf8')
    return
  }
  const text = fs.readFileSync(reportPath, 'utf8')
  const i0 = text.indexOf(BEGIN)
  const i1 = text.indexOf(END)
  let next: string
  if (i0 >= 0 && i1 > i0) next = text.slice(0, i0) + section + text.slice(i1 + END.length)
  else next = `${text.replace(/\s*$/, '')}\n\n${section}\n`
  fs.writeFileSync(reportPath, next, 'utf8')
}
