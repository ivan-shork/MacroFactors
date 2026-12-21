/** 通用工具：本地时间、日期/期间换算、发布日保守规则、脱敏等（同步脚本用）。日型日期一律 YYYYMMDD。 */

export function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间 YYYY-MM-DD HH:mm:ss */
export function fmtDateTimeLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(
    d.getMinutes(),
  )}:${pad2(d.getSeconds())}`
}

/** 本地紧凑日期 YYYYMMDD */
export function compactDate(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
}

/** 本地紧凑时间 YYYYMMDD-HHmmss（用于 run_id） */
export function compactDateTime(d: Date): string {
  return `${compactDate(d)}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

/** YYYYMMDD → 'YYYY-MM-DD'（仅用于日志与展示；入库和关联都用 YYYYMMDD） */
export function dashedDate(compact: string | null | undefined): string {
  const s = String(compact ?? '')
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

export function daysInMonth(y: number, m: number): number {
  const arr = [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return arr[m - 1]
}

/** 解析 'YYYYMMDD' 或 'YYYY-MM-DD' 为 UTC 时间戳（仅做日期运算，避免时区漂移）；无效返回 null */
export function parseDay(s: string): number | null {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  // 拒绝 20261301、20260230 这类越界日期（Date.UTC 会自动进位）
  const d = new Date(ts)
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null
  return ts
}

export function fmtDayUTC(ts: number, sep = ''): string {
  const d = new Date(ts)
  return sep
    ? `${d.getUTCFullYear()}${sep}${pad2(d.getUTCMonth() + 1)}${sep}${pad2(d.getUTCDate())}`
    : `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`
}

/** 日期加减（输入 YYYYMMDD 或 YYYY-MM-DD，输出 YYYYMMDD） */
export function addDays(date: string, days: number): string {
  const ts = parseDay(date)
  if (ts === null) throw new Error(`无效日期：${date}`)
  return fmtDayUTC(ts + days * 86400000)
}

/** 两个 YYYYMMDD 日期相差的天数（b − a） */
export function dayDiff(a: string, b: string): number | null {
  const ta = parseDay(a)
  const tb = parseDay(b)
  if (ta === null || tb === null) return null
  return Math.round((tb - ta) / 86400000)
}

/** 规范化日期为 YYYYMMDD（接受 YYYYMMDD / YYYY-MM-DD）；无效返回 null */
export function normDateCompact(date: unknown): string | null {
  if (date === null || date === undefined) return null
  const ts = parseDay(String(date))
  return ts === null ? null : fmtDayUTC(ts)
}

/** 某月最后一天（返回 YYYYMMDD） */
export function lastDayOfMonth(y: number, m: number): string {
  return `${y}${pad2(m)}${pad2(daysInMonth(y, m))}`
}

/** 下个月的某一天（自动处理跨年与月末截断），返回 YYYYMMDD */
export function dateInNextMonth(y: number, m: number, day: number): string {
  let ny = y
  let nm = m + 1
  if (nm > 12) {
    nm = 1
    ny += 1
  }
  const dd = Math.min(day, daysInMonth(ny, nm))
  return `${ny}${pad2(nm)}${pad2(dd)}`
}

/** 将 Tushare 月频月份的取值（'202611' / '2026-11'）转为标准 period 'YYYY-MM'；非法返回 null */
export function normalizeMonth(v: unknown): string | null {
  const s = String(v ?? '').trim()
  const m = /^(\d{4})-?(\d{2})$/.exec(s)
  if (!m) return null
  const mm = Number(m[2])
  if (mm < 1 || mm > 12) return null
  return `${m[1]}-${pad2(mm)}`
}

/** period → {y, m}（支持 'YYYY-MM' / 'YYYYMM'） */
export function periodMonth(period: string): { y: number; m: number } | null {
  const p = normalizeMonth(period)
  if (!p) return null
  return { y: Number(p.slice(0, 4)), m: Number(p.slice(5, 7)) }
}

/** 月序号（year*12 + month-1），用于连续性与缺失检查 */
export function monthIndex(period: string): number | null {
  const pm = periodMonth(period)
  return pm ? pm.y * 12 + (pm.m - 1) : null
}

export function monthFromIndex(idx: number): string {
  const y = Math.floor(idx / 12)
  const m = (idx % 12) + 1
  return `${y}-${pad2(m)}`
}

/** 'YYYY-MM' 加减 n 个月 */
export function addMonths(period: string, n: number): string | null {
  const idx = monthIndex(period)
  return idx === null ? null : monthFromIndex(idx + n)
}

/** 季序号（year*4 + q-1） */
export function quarterIndex(period: string): number | null {
  const m = /^(\d{4})Q([1-4])$/.exec(period.trim())
  if (!m) return null
  return Number(m[1]) * 4 + (Number(m[2]) - 1)
}

export function quarterFromIndex(idx: number): string {
  const y = Math.floor(idx / 4)
  const q = (idx % 4) + 1
  return `${y}Q${q}`
}

/** 数据期结束日（YYYYMMDD）：月频取月末，季频取季末，日频取当日。用于校验发布日不早于数据期结束。 */
export function periodEndDate(period: string): string | null {
  const pm = periodMonth(period)
  if (pm) return lastDayOfMonth(pm.y, pm.m)
  const q = /^(\d{4})Q([1-4])$/.exec(period.trim())
  if (q) return lastDayOfMonth(Number(q[1]), Number(q[2]) * 3)
  return normDateCompact(period)
}

/**
 * 发布程序列 → 规则。保守规则的原则：实际发布晚于规则日也不算前视，宁可晚。
 * 有官方日程或文章实际发布日时一律优先用实际日（见 scripts/release.ts）。
 */
export type PublishRule = 'pmi' | 'cpi_ppi' | 'money' | 'gy' | 'profit' | 'gdp' | 'same_day'

/**
 * 规则估算发布日（YYYYMMDD）。规则来自 2026-12 合并裁决清单 A1（用统计局官方日程实测校准）：
 * - pmi：次月 1 日（2 月 PMI 实测 3 月 4 日才发布，月末规则会偏早）；
 * - cpi_ppi：次月 16 日（9 日规则实测 11 次里 4 次偏早，国庆后可到 10 月 13 日）；
 * - gy：次月 21 日（15 日规则实测偏早，实际多在 15–18 日）；
 * - profit：次月 27 日；
 * - money：金融统计数据、社融存量/增量报告。2021 年起次月 15 日（实测无偏早），2014–2020 次月 21 日；
 *   12 月期同规则（首次发布在次年 1 月，随年度/金融统计数据报告）；
 * - gdp：季后次月 20 日；same_day：发布日即数据日（LPR）。
 * 与 data-staging/scripts/rules.py 的名义规则一致。
 */
export function estimatePublishDate(rule: PublishRule, period: string): string | null {
  if (rule === 'same_day') return periodEndDate(period)
  if (rule === 'gdp') {
    const q = /^(\d{4})Q([1-4])$/.exec(period.trim())
    if (!q) return null
    return dateInNextMonth(Number(q[1]), Number(q[2]) * 3, 20)
  }
  const pm = periodMonth(period)
  if (!pm) return null
  switch (rule) {
    case 'pmi':
      return dateInNextMonth(pm.y, pm.m, 1)
    case 'cpi_ppi':
      return dateInNextMonth(pm.y, pm.m, 16)
    case 'gy':
      return dateInNextMonth(pm.y, pm.m, 21)
    case 'profit':
      return dateInNextMonth(pm.y, pm.m, 27)
    case 'money':
      return pm.y < 2021 ? dateInNextMonth(pm.y, pm.m, 21) : dateInNextMonth(pm.y, pm.m, 15)
    default:
      return null
  }
}

/** 错误/日志脱敏：把 token 替换为 ***（永不把 Token 写入日志或数据库） */
export function redact(text: string, token?: string | null): string {
  let out = String(text ?? '')
  if (token && token.length >= 6) out = out.split(token).join('***')
  out = out.replace(/(token["'\s:=]+)[A-Za-z0-9._-]{12,}/gi, '$1***')
  return out
}

export function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v).trim().replace(/,/g, '')
  if (s === '' || s === '-' || s === '--' || s === '—' || s.toLowerCase() === 'nan' || s.toLowerCase() === 'none') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

export function approxEqual(a: unknown, b: unknown): boolean {
  const an = a === null || a === undefined ? null : a
  const bn = b === null || b === undefined ? null : b
  if (an === null && bn === null) return true
  if (an === null || bn === null) return false
  if (typeof an === 'number' && typeof bn === 'number') {
    return Math.abs(an - bn) <= 1e-9 * Math.max(1, Math.abs(an), Math.abs(bn))
  }
  return String(an) === String(bn)
}

/** 解析本地时间字符串 'YYYY-MM-DD HH:mm:ss'（或 ISO）为时间戳；失败返回 null */
export function parseLocalDateTime(s: string | null | undefined): number | null {
  if (!s) return null
  const t = Date.parse(s.replace(' ', 'T'))
  return Number.isFinite(t) ? t : null
}
