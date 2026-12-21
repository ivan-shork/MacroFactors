/**
 * 向前纸面跟踪的每日定时任务（factor-spec-v2 §5.2 / §8.2）：
 * - 应用启动时立即检查一次，此后每 30 分钟检查；appendForwardTracking 是幂等的，只追加新交易日；
 * - 未激活 campaign（无 forward_track_meta 行）时什么都不做；
 * - 追加成功且新增了交易日 → 在 sync_log 写一条 ok 审计；失败 → 写 failed 记录（失败告警）+ 控制台日志。
 * 另外手动同步成功结束时 sync-runner 也会触发一次 tick（数据刚到位）。
 */
import { getDb } from './db'
import { appendForwardTracking } from '../phase2/forward-track'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'

const INTERVAL_MS = 30 * 60 * 1000
let timer: NodeJS.Timeout | null = null

function logSync(db: ReturnType<typeof getDb>, now: Date, status: 'ok' | 'failed', rowCount: number, notes: string, error: string | null): void {
  try {
    const at = fmtDateTimeLocal(now)
    db.prepare(
      `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status, error, notes, duration_ms)
       VALUES (?, 'forward_track', 'forward-track', ?, ?, 'forward', ?, ?, ?, ?, ?, 0)`,
    ).run(`fwd-${compactDateTime(now)}`, at, at, rowCount, rowCount, status, error, notes)
  } catch {
    /* 审计日志写入失败不掩盖主错误 */
  }
}

export function runForwardTick(now: Date = new Date()): { ok: boolean; message: string; appendedDays: number } {
  try {
    const db = getDb()
    const res = appendForwardTracking(db, { now })
    if (res.appendedDays > 0) {
      logSync(db, now, 'ok', res.appendedDays, JSON.stringify({ campaign: res.campaignId, gapDays: res.gapDays, decisionsAdded: res.decisionsAdded, message: res.message }), null)
    }
    return { ok: true, message: res.message, appendedDays: res.appendedDays }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    try {
      const db = getDb()
      logSync(db, now, 'failed', 0, JSON.stringify({ message: '向前跟踪定时追加失败（告警）' }), msg)
    } catch {
      /* ignore */
    }
    console.error(`[forward-track] 定时追加失败：${msg}`)
    return { ok: false, message: msg, appendedDays: 0 }
  }
}

export function startForwardScheduler(): void {
  if (timer) return
  runForwardTick()
  timer = setInterval(() => {
    runForwardTick()
  }, INTERVAL_MS)
  if (typeof timer.unref === 'function') timer.unref()
}

export function stopForwardScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
