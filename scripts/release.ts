/**
 * 发布日历（release_calendar）：每个发布程序列每一期的"最佳已知发布日"。
 *
 * 规则（2026-12 合并裁决清单 A1，与 data-staging/README.md 第 5 节一致）：估算只升不降、实际优先。
 * - 实际优先：官方日程（cn_schedule）、央行发布列表/报告（pbc_news）、文章页内发布时间（article_page）都算实际（is_est=0），
 *   实际日覆盖估算日，实际日可以早于名义日；
 * - 估算只升不降：估算日永远不覆盖已有的实际日；同为估算时取更晚的日期。
 *   这样同一期的发布日不会在后续同步里回退或提前（此前的社融发布日回退问题）。
 * - 没有实际日时用保守规则（scripts/util.ts estimatePublishDate），宁可晚也不用未来数据。
 *
 * 程列键与 data-staging/release_calendar_unified.csv 一致：pbc_money、pbc_afre_stock、pbc_afre_flow、cpi、ppi、pmi、
 * industrial_va、industrial_profit、gdp；另有本项目的 lpr。
 */
import type Database from 'better-sqlite3'
import { INDICATOR_REGISTRY } from '../shared/schema'
import { estimatePublishDate, normDateCompact, type PublishRule } from './util'

interface SeriesRule {
  rule: PublishRule
  /** true = 规则日就是实际日（如 LPR：发布日即数据日期） */
  exact?: boolean
}

/** 发布程序列 → 规则。indicator_meta.release_series 用这里的键。 */
export const RELEASE_RULES: Record<string, SeriesRule> = {
  cpi: { rule: 'cpi_ppi' },
  ppi: { rule: 'cpi_ppi' },
  pmi: { rule: 'pmi' },
  industrial_va: { rule: 'gy' },
  industrial_profit: { rule: 'profit' },
  gdp: { rule: 'gdp' },
  pbc_money: { rule: 'money' },
  pbc_afre_stock: { rule: 'money' },
  pbc_afre_flow: { rule: 'money' },
  lpr: { rule: 'same_day', exact: true },
}

const SERIES_BY_INDICATOR = new Map(INDICATOR_REGISTRY.map((i) => [i.indicator, i.releaseSeries]))

/** 指标 → 发布程序列；未登记的指标没有发布日规则 */
export function releaseSeriesOf(indicator: string): string | null {
  return SERIES_BY_INDICATOR.get(indicator) ?? null
}

export interface ReleaseEntry {
  series: string
  period: string
  /** YYYYMMDD */
  publishDate: string
  isEst: boolean
  /** 日期来源：cn_schedule / pbc_news / article_page / rule，或 data-staging 的 date_source */
  origin: string
  evidence?: string | null
  note?: string | null
}

export interface ResolvedDate {
  publishDate: string | null
  isEst: boolean
  origin: string | null
}

export function rulePublishDate(series: string, period: string): ResolvedDate | null {
  const sr = RELEASE_RULES[series]
  if (!sr) return null
  const d = estimatePublishDate(sr.rule, period)
  if (!d) return null
  return { publishDate: d, isEst: !sr.exact, origin: sr.exact ? 'rule_exact' : 'rule' }
}

/** 两个候选取更好者：估算只升不降、实际优先；同类取更晚的日期 */
export function betterDate(a: ResolvedDate | null, b: ResolvedDate | null): ResolvedDate | null {
  if (!a || !a.publishDate) return b && b.publishDate ? b : null
  if (!b || !b.publishDate) return a
  if (a.isEst !== b.isEst) return a.isEst ? b : a
  if (a.publishDate === b.publishDate) return a
  return a.publishDate > b.publishDate ? a : b
}

/**
 * next 相对 current 是否值得写入（估算只升不降、实际优先）：实际覆盖估算；估算不覆盖实际；同为估算只升不降；
 * 两个都是实际日而日期不同时，以新抓到的为准（如文章页内发布时间替换库里原先的 URL 日期）。
 */
export function isReleaseUpgrade(
  current: { publishDate: string | null; isEst: boolean } | null | undefined,
  next: ResolvedDate,
): boolean {
  if (!next.publishDate) return false
  if (!current || !current.publishDate) return true
  if (next.isEst !== current.isEst) return !next.isEst
  return next.publishDate !== current.publishDate && (!next.isEst || next.publishDate > current.publishDate)
}

export interface UpsertStats {
  inserted: number
  upgraded: number
  kept: number
  invalid: number
}

/** 批量写入发布日历（估算只升不降、实际优先） */
export function upsertRelease(db: Database.Database, entries: ReleaseEntry[], now: string): UpsertStats {
  const stats: UpsertStats = { inserted: 0, upgraded: 0, kept: 0, invalid: 0 }
  const sel = db.prepare(`SELECT publish_date, is_est FROM release_calendar WHERE release_series = ? AND period = ?`)
  const ins = db.prepare(
    `INSERT INTO release_calendar (release_series, period, publish_date, is_est, origin, evidence, note, first_seen, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const upd = db.prepare(
    `UPDATE release_calendar SET publish_date = ?, is_est = ?, origin = ?, evidence = ?, note = ?, updated_at = ?
     WHERE release_series = ? AND period = ?`,
  )
  db.transaction(() => {
    for (const e of entries) {
      const date = normDateCompact(e.publishDate)
      if (!date || !e.series || !e.period) {
        stats.invalid++
        continue
      }
      const cur = sel.get(e.series, e.period) as { publish_date: string | null; is_est: number } | undefined
      const next: ResolvedDate = { publishDate: date, isEst: Boolean(e.isEst), origin: e.origin }
      if (!cur) {
        ins.run(e.series, e.period, date, next.isEst ? 1 : 0, e.origin, e.evidence ?? null, e.note ?? null, now, now)
        stats.inserted++
      } else if (isReleaseUpgrade({ publishDate: cur.publish_date, isEst: Number(cur.is_est) === 1 }, next)) {
        upd.run(date, next.isEst ? 1 : 0, e.origin, e.evidence ?? null, e.note ?? null, now, e.series, e.period)
        stats.upgraded++
      } else {
        stats.kept++
      }
    }
  })()
  return stats
}

/** 带缓存的读取器：一次同步里同一 (series, period) 只查一次库 */
export class ReleaseResolver {
  private cache = new Map<string, ResolvedDate | null>()
  constructor(private readonly db: Database.Database) {}

  calendar(series: string, period: string): ResolvedDate | null {
    const key = `${series}|${period}`
    if (this.cache.has(key)) return this.cache.get(key) ?? null
    const row = this.db
      .prepare(`SELECT publish_date, is_est, origin FROM release_calendar WHERE release_series = ? AND period = ?`)
      .get(series, period) as { publish_date: string | null; is_est: number; origin: string } | undefined
    const res: ResolvedDate | null = row
      ? { publishDate: normDateCompact(row.publish_date), isEst: Number(row.is_est) === 1, origin: row.origin }
      : null
    this.cache.set(key, res)
    return res
  }

  /** 日历里的发布日与规则日取更好者；fallback 是调用方自带的候选（如文章页实际日） */
  resolve(series: string | null, period: string, fallback: ResolvedDate | null = null): ResolvedDate {
    if (!series) return fallback ?? { publishDate: null, isEst: true, origin: null }
    return (
      betterDate(betterDate(this.calendar(series, period), rulePublishDate(series, period)), fallback) ?? {
        publishDate: null,
        isEst: true,
        origin: null,
      }
    )
  }
}

/**
 * 把规则日补进日历：指标已有的每一期，若日历里还没有行，或只有比当前规则更早的估算日，就按规则写入。
 * 这样 release_calendar 对 macro_raw 的每一期都有一行，阶段二直接读它。
 */
export function backfillRuleReleaseDates(db: Database.Database, now: string): UpsertStats {
  const rows = db
    .prepare(
      `SELECT DISTINCT m.indicator, m.period FROM v_macro_latest m
         JOIN indicator_meta i ON i.indicator = m.indicator AND i.release_series IS NOT NULL`,
    )
    .all() as Array<{ indicator: string; period: string }>
  const entries: ReleaseEntry[] = []
  for (const r of rows) {
    const series = releaseSeriesOf(r.indicator)
    if (!series) continue
    const rule = rulePublishDate(series, r.period)
    if (rule?.publishDate) {
      entries.push({ series, period: r.period, publishDate: rule.publishDate, isEst: rule.isEst, origin: rule.isEst ? 'rule' : 'rule_exact' })
    }
  }
  return upsertRelease(db, entries, now)
}
