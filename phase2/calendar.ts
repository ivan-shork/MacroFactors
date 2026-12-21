/** 交易日历工具：日期一律 YYYYMMDD 字符串，按字典序比较即按时间比较。 */

/** 第一个 > x 的下标 */
export function upperBound(arr: string[], x: string): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 第一个 >= x 的下标 */
export function lowerBound(arr: string[], x: string): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** 最后一个 <= x 的下标；没有则 -1 */
export function lastLE(arr: string[], x: string): number {
  return upperBound(arr, x) - 1
}

/** 发布日之后第 k 个交易日（严格在发布日之后；k=1 就是 v_macro_pit 的 available_date 口径）。找不到返回 null */
export function kthTradingDayAfter(days: string[], date: string, k: number): string | null {
  if (k < 1) return null
  const j = upperBound(days, date) + k - 1
  return j < days.length ? days[j] : null
}

/** 从 from 到 to 之间的交易日个数（不含 from、含 to；from 不是交易日也按字符串比较） */
export function tradingDayLag(days: string[], from: string, to: string): number {
  const i = upperBound(days, from)
  const j = upperBound(days, to)
  return Math.max(0, j - i)
}

function dayToUtc(date: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(date)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

/** 自然日差：to − from */
export function calendarDayDiff(from: string, to: string): number {
  const a = dayToUtc(from)
  const b = dayToUtc(to)
  if (a === null || b === null) return NaN
  return Math.round((b - a) / 86400000)
}

/** 某月最后一个交易日；该月没有交易日返回 null */
export function lastTradingDayOfMonth(days: string[], yearMonth: string): string | null {
  const prefix = yearMonth.replace('-', '')
  const start = lowerBound(days, prefix + '00')
  let last: string | null = null
  for (let i = start; i < days.length && days[i].startsWith(prefix); i++) last = days[i]
  return last
}

/** 每月最后一个交易日（升序）。days 应是完整交易日历（含当月剩余交易日），这样月末判断才准确 */
export function monthEndDecisionDays(days: string[]): string[] {
  const res: string[] = []
  for (let i = 0; i < days.length; i++) {
    const next = days[i + 1]
    if (!next || next.slice(0, 6) !== days[i].slice(0, 6)) res.push(days[i])
  }
  return res
}

/** 比较 YYYY-MM 字符串是否合法 */
export function isMonthPeriod(p: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(p)
}
