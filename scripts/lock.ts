/**
 * 同步锁：同一时间只允许一个同步进程写库。
 * 锁是 app_settings 里的一行租约（pid + runId + 心跳时间）。进程退出时释放；
 * 进程被杀时租约残留，由"pid 已不存在"或"心跳超过 staleMinutes"判定为过期后接管。
 * 并发安全：acquire 的读-判-写整个包在 BEGIN IMMEDIATE 事务里（先拿写锁再读，两个进程同时启动也只有一个能拿到）。
 * 心跳与释放都校验持有者（pid + runId）：锁被别人接管后，旧持有者的心跳会抛错而不是静静续租。
 */
import type Database from 'better-sqlite3'

const LOCK_KEY = 'sync_lock'

export interface LockInfo {
  pid: number
  runId: string
  startedAt: string
  heartbeatAt: string
}

export function processAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM：进程存在但无权限发信号
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export class SyncLock {
  private constructor(
    readonly runId: string,
    readonly pid: number,
  ) {}

  static read(db: Database.Database): LockInfo | null {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(LOCK_KEY) as { value: string } | undefined
    if (!row) return null
    try {
      const info = JSON.parse(row.value) as LockInfo
      return info && Number.isFinite(info.pid) ? info : null
    } catch {
      return null
    }
  }

  /** 拿不到锁（另一个同步正在运行）时抛错，并说明是谁持有 */
  static acquire(db: Database.Database, runId: string, now: Date, staleMinutes = 120): SyncLock {
    const nowStr = now.toISOString()
    const lock = new SyncLock(runId, process.pid)
    const info: LockInfo = { pid: lock.pid, runId, startedAt: nowStr, heartbeatAt: nowStr }
    const attempt = db.transaction(() => {
      const cur = SyncLock.read(db)
      if (cur) {
        const hb = Date.parse(cur.heartbeatAt)
        const fresh = Number.isFinite(hb) && now.getTime() - hb < staleMinutes * 60000
        if (fresh && processAlive(cur.pid)) {
          throw new Error(
            `已有同步在运行（run_id=${cur.runId}，pid ${cur.pid}，心跳 ${cur.heartbeatAt}），本次不启动。` +
              `若确认没有同步在跑，可删除 data 目录下的锁（app_settings.sync_lock）后重试。`,
          )
        }
      }
      db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`).run(LOCK_KEY, JSON.stringify(info))
    })
    // BEGIN IMMEDIATE：先拿库的写锁再读-判-写，两个进程同时启动时只有一个能通过"没有活锁"的检查
    attempt.immediate()
    return lock
  }

  /** 续租。锁已经被别人接管（或已不存在）时抛错：本进程不该再写库 */
  heartbeat(db: Database.Database, now: Date = new Date()): void {
    const beat = db.transaction(() => {
      const cur = SyncLock.read(db)
      if (!cur || cur.pid !== this.pid || cur.runId !== this.runId) {
        throw new Error(
          `同步锁已丢失：当前持有者 ${cur ? `run_id=${cur.runId}，pid=${cur.pid}` : '无'}，本进程 run_id=${this.runId}，pid=${this.pid}`,
        )
      }
      const info: LockInfo = { pid: this.pid, runId: this.runId, startedAt: cur.startedAt, heartbeatAt: now.toISOString() }
      db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`).run(LOCK_KEY, JSON.stringify(info))
    })
    beat.immediate()
  }

  release(db: Database.Database): void {
    const done = db.transaction(() => {
      const cur = SyncLock.read(db)
      if (cur && cur.pid === this.pid && cur.runId === this.runId) {
        db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(LOCK_KEY)
      }
    })
    done.immediate()
  }
}
