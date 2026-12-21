/**
 * 待补抓队列（sync_gap）：某个源里抓失败或不完整的片段。
 * 增量同步优先补它：抓取起点会回退到最早的缺口，补齐后记 resolved_at。
 */
import type Database from 'better-sqlite3'

export interface GapInput {
  key: string
  reason?: string | null
}

export interface OpenGap {
  source: string
  gap_key: string
  reason: string | null
  first_seen: string
  last_attempt: string | null
  attempts: number
}

/** 记录缺口：新缺口写入；已记录且未解决的更新 last_attempt 并累加 attempts。返回写入条数。 */
export function recordGaps(db: Database.Database, source: string, gaps: GapInput[], now: string): number {
  const upsert = db.prepare(
    `INSERT INTO sync_gap (source, gap_key, reason, first_seen, last_attempt, attempts)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(source, gap_key) DO UPDATE SET
       reason = COALESCE(excluded.reason, sync_gap.reason),
       last_attempt = excluded.last_attempt,
       attempts = sync_gap.attempts + 1,
       resolved_at = NULL`,
  )
  let n = 0
  const tx = db.transaction(() => {
    for (const g of gaps) {
      if (!g.key) continue
      upsert.run(source, g.key, g.reason ?? null, now, now)
      n++
    }
  })
  tx()
  return n
}

/** 把若干缺口标记为已补齐；keys 为空数组时不动，传 null 表示解决该源全部未解决缺口 */
export function resolveGaps(db: Database.Database, source: string, keys: string[] | null, now: string): number {
  if (keys === null) {
    return db.prepare(`UPDATE sync_gap SET resolved_at = ? WHERE source = ? AND resolved_at IS NULL`).run(now, source).changes
  }
  if (keys.length === 0) return 0
  const stmt = db.prepare(`UPDATE sync_gap SET resolved_at = ? WHERE source = ? AND gap_key = ? AND resolved_at IS NULL`)
  let n = 0
  const tx = db.transaction(() => {
    for (const k of keys) n += stmt.run(now, source, k).changes
  })
  tx()
  return n
}

export function openGaps(db: Database.Database, source?: string): OpenGap[] {
  const table = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_gap'`).get() as
    | { name: string }
    | undefined
  if (!table) return []
  const rows = source
    ? db.prepare(`SELECT * FROM sync_gap WHERE source = ? AND resolved_at IS NULL ORDER BY gap_key`).all(source)
    : db.prepare(`SELECT * FROM sync_gap WHERE resolved_at IS NULL ORDER BY source, gap_key`).all()
  return rows as OpenGap[]
}

/** 某个源最早的未解决缺口键（按字典序，日期型键即最早日期）；没有缺口返回 null */
export function oldestOpenGapKey(db: Database.Database, source: string): string | null {
  const gaps = openGaps(db, source)
  return gaps.length ? gaps[0].gap_key : null
}

/**
 * 让某源"当前仍未解决"的缺口集合恰好等于 desired：新出现的记录，已消失的标记解决。
 * 适用于每次同步后都能完整重算的缺口（如两融不完整日、daily_info 缺失序列）。
 */
export function syncGapSet(
  db: Database.Database,
  source: string,
  desired: Map<string, string | null>,
  now: string,
): { added: number; resolved: number } {
  const current = new Map(openGaps(db, source).map((g) => [g.gap_key, g]))
  const added: GapInput[] = []
  const resolved: string[] = []
  for (const [key, reason] of desired) {
    const cur = current.get(key)
    if (!cur || cur.reason !== (reason ?? null)) added.push({ key, reason })
  }
  for (const key of current.keys()) if (!desired.has(key)) resolved.push(key)
  return { added: recordGaps(db, source, added, now), resolved: resolveGaps(db, source, resolved, now) }
}
