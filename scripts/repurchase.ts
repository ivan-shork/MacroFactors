/**
 * Tushare repurchase（回购）全历史逐月汇总（市场温度辅助层 · 回购预案事件温度计）：
 * - 口径：按公告日 ann_date 归月（ann_date 所在 YYYY-MM），proc 分「预案 / 完成 / 股东大会通过 / 其他」；
 *   金额 amount（源单位元）换算为亿元并保留 2 位小数；不使用东财「最新公告日期」口径（该日期是最新进度更新日，
 *   会严重低估回购预案潮的首次公告月）。
 * - 逐月抓取（Tushare repurchase 单次返回上限约 2000 行，接近上限时按日期二分避免截断）；
 *   精确重复行去重（同一记录在分段拉取边界可能重复返回）。
 * - append-only + revision 由 ingestRawRows 负责；这里只做纯汇总/月份规划，便于测试。
 */

export const REPURCHASE_FIELDS: readonly string[] = [
  'ts_code',
  'ann_date',
  'end_date',
  'proc',
  'exp_date',
  'vol',
  'amount',
  'high_limit',
  'low_limit',
]

export const REPURCHASE_MONTHLY_FIELDS: readonly string[] = [
  'month',
  'n_ann_rows',
  'n_board_plan',
  'plan_amount_yi',
  'n_completed',
  'completed_amount_yi',
  'n_shareholder_approved',
  'n_other',
]

export interface RepurchaseMonthlyRow {
  month: string
  n_ann_rows: number
  n_board_plan: number
  plan_amount_yi: number
  n_completed: number
  completed_amount_yi: number
  n_shareholder_approved: number
  n_other: number
}

export function repurchaseMonthOf(annDate: unknown): string | null {
  const d = String(annDate ?? '')
    .trim()
    .replace(/-/g, '')
  if (!/^\d{8}$/.test(d)) return null
  const mm = Number(d.slice(4, 6))
  if (mm < 1 || mm > 12) return null
  return `${d.slice(0, 4)}-${d.slice(4, 6)}`
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

function rowSignature(r: Record<string, unknown>): string {
  return REPURCHASE_FIELDS.map((f) => String(r[f] ?? '')).join('\u0001')
}

/** 逐条去重后按月汇总（预案/完成分开；n_other = 其余 proc） */
export function aggregateRepurchaseMonthly(rows: Array<Record<string, unknown>>): RepurchaseMonthlyRow[] {
  const seen = new Set<string>()
  const byMonth = new Map<
    string,
    { n: number; planN: number; planAmt: number; doneN: number; doneAmt: number; approvedN: number }
  >()
  for (const r of rows) {
    const month = repurchaseMonthOf(r.ann_date)
    if (!month) continue
    const sig = rowSignature(r)
    if (seen.has(sig)) continue
    seen.add(sig)
    let box = byMonth.get(month)
    if (!box) {
      box = { n: 0, planN: 0, planAmt: 0, doneN: 0, doneAmt: 0, approvedN: 0 }
      byMonth.set(month, box)
    }
    const proc = String(r.proc ?? '').trim()
    const amt = Number(r.amount)
    const amtYi = Number.isFinite(amt) ? amt / 1e8 : 0
    box.n += 1
    if (proc === '预案') {
      box.planN += 1
      box.planAmt += amtYi
    } else if (proc === '完成') {
      box.doneN += 1
      box.doneAmt += amtYi
    } else if (proc === '股东大会通过') {
      box.approvedN += 1
    }
  }
  return Array.from(byMonth.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([month, b]) => ({
      month,
      n_ann_rows: b.n,
      n_board_plan: b.planN,
      plan_amount_yi: round2(b.planAmt),
      n_completed: b.doneN,
      completed_amount_yi: round2(b.doneAmt),
      n_shareholder_approved: b.approvedN,
      n_other: Math.max(0, b.n - b.planN - b.doneN - b.approvedN),
    }))
}

export function parseYm(ym: string): { y: number; m: number } | null {
  const m = /^(\d{4})-?(\d{2})$/.exec(ym.trim())
  if (!m) return null
  const y = Number(m[1])
  const mm = Number(m[2])
  if (mm < 1 || mm > 12) return null
  return { y, m: mm }
}

export function fmtYm(y: number, m: number): string {
  let yy = y
  let mm = m
  while (mm > 12) {
    yy += 1
    mm -= 12
  }
  while (mm < 1) {
    yy -= 1
    mm += 12
  }
  return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}`
}

export function addMonthsYm(ym: string, delta: number): string {
  const p = parseYm(ym)
  if (!p) throw new Error(`非法月份：${ym}`)
  return fmtYm(p.y, p.m + delta)
}

export function listMonths(startYm: string, endYm: string, max = 400): string[] {
  const a = parseYm(startYm)
  const b = parseYm(endYm)
  if (!a || !b) throw new Error(`非法月份范围：${startYm} ~ ${endYm}`)
  const out: string[] = []
  let cur = startYm
  while (cur <= endYm && out.length < max) {
    out.push(cur)
    cur = addMonthsYm(cur, 1)
  }
  return out
}

export function monthBounds(ym: string): { start: string; end: string } {
  const p = parseYm(ym)
  if (!p) throw new Error(`非法月份：${ym}`)
  const last = new Date(Date.UTC(p.y, p.m, 0)).getUTCDate()
  return { start: `${p.y}${String(p.m).padStart(2, '0')}01`, end: `${p.y}${String(p.m).padStart(2, '0')}${String(last).padStart(2, '0')}` }
}

/**
 * 计划抓取的月份：
 * - 全量（--full 或表内尚无数据）：2005-01 .. 当前月；
 * - 增量：最新已入库月往前回看 2 个月（捕获修订/当月未完成），再追到当前月。
 */
export function planRepurchaseMonths(latestMonth: string | null, currentMonth: string, full: boolean): string[] {
  const start = full || !latestMonth ? '2005-01' : addMonthsYm(latestMonth, -2)
  const boundedStart = start < '2005-01' ? '2005-01' : start
  return listMonths(boundedStart, currentMonth, 300)
}
