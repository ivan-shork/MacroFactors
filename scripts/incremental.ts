/**
 * 日历驱动的增量起点（A2/A4）：
 * 不再是"最大日期 − 固定天数"，而是
 *   1) 至少回看 overlapTradingDays 个交易日（修订比对窗口，要求 ≥ 30）；
 *   2) 在最近 scanTradingDays 个交易日里找缺口，回退到最早的那个缺口日；
 *   3) 若补抓队列里有更早的缺口，再往前退到那里。
 * 这样交易所披露不同步、漏跑造成的缺口在窗口内会被自动补上，而不是永久留存。
 */
import type Database from 'better-sqlite3'
import { openDays } from './validate'
import { addDays, compactDate } from './util'

export interface IncrementalPlanArgs {
  full: boolean
  now: Date
  /** 全量起点（YYYYMMDD） */
  defaultStart: string
  /** 库内最大日期（YYYYMMDD）；没有数据时为 null，表示全量 */
  lastDate: string | null
  /** 至少回看的交易日数 */
  overlapTradingDays: number
  /** 向前扫描缺口的交易日数 */
  scanTradingDays: number
  /** 库内已有的日期集合（YYYYMMDD）；提供后会在扫描窗口里找缺口 */
  presentDates?: Set<string>
  /** 补抓队列里更早的缺口（YYYYMMDD） */
  earliestGap?: string | null
}

export function planIncrementalStart(db: Database.Database, a: IncrementalPlanArgs): string {
  if (a.full || !a.lastDate) return a.defaultStart
  const cal = openDays(db, compactDate(a.now))
  const lastDate = a.lastDate as string
  const upToLast = cal.filter((c) => c <= lastDate)
  if (upToLast.length === 0) return a.defaultStart
  const overlapStart =
    upToLast.length > a.overlapTradingDays ? upToLast[upToLast.length - 1 - a.overlapTradingDays] : upToLast[0]
  let start = overlapStart < lastDate ? overlapStart : lastDate
  if (a.presentDates && a.presentDates.size > 0) {
    // 重叠窗口内的日子本来就会重抓；只在窗口之前、扫描范围之内找缺口，回退到最早的那个
    const scanStart =
      upToLast.length > a.scanTradingDays ? upToLast[upToLast.length - a.scanTradingDays] : upToLast[0]
    for (const day of upToLast) {
      if (day < scanStart || day >= overlapStart) continue
      if (!a.presentDates.has(day)) {
        start = day
        break
      }
    }
  }
  if (a.earliestGap && a.earliestGap < start) start = a.earliestGap
  if (start < a.defaultStart) start = a.defaultStart
  return start
}

/** 某张表（可按条件过滤）里出现过的日期集合（YYYYMMDD） */
export function presentDates(
  db: Database.Database,
  sql: string,
  params: unknown[] = [],
): Set<string> {
  const out = new Set<string>()
  for (const r of db.prepare(sql).all(...params) as Array<{ d: unknown }>) {
    const s = String(r.d ?? '')
    if (/^\d{8}$/.test(s)) out.add(s)
  }
  return out
}

/** 今天之前第 n 个自然日（YYYYMMDD） */
export function daysAgo(now: Date, n: number): string {
  return addDays(compactDate(now), -n)
}
