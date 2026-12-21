/** 同步锁加固（LOW 修复）：心跳持有者校验、拒绝时不清理别人的 running 记录、残留 running 在拿锁后标失败 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { SyncLock } from '../scripts/lock'
import { runSync } from '../scripts/sync'
import { tushareSources } from '../scripts/tushare-sources'
import { cleanupDb, memoryDb, tempDbPath } from './helpers'

test('锁的心跳与释放都校验持有者：锁被接管后旧持有者心跳抛错，释放不动新持有者的锁', () => {
  const db = memoryDb()
  const t0 = new Date('2026-12-21T10:00:00Z')
  const a = SyncLock.acquire(db, 'run-a', t0)
  a.heartbeat(db, new Date(t0.getTime() + 60_000))
  assert.equal(SyncLock.read(db)?.heartbeatAt, new Date(t0.getTime() + 60_000).toISOString())
  // 模拟锁被另一个 run 接管（例如租约过期后别人获取）
  db.prepare(`UPDATE app_settings SET value = ? WHERE key = 'sync_lock'`).run(
    JSON.stringify({ pid: process.pid, runId: 'run-b', startedAt: t0.toISOString(), heartbeatAt: t0.toISOString() }),
  )
  assert.throws(() => a.heartbeat(db, new Date(t0.getTime() + 120_000)), /同步锁已丢失/)
  a.release(db)
  assert.equal(SyncLock.read(db)?.runId, 'run-b')
  // 锁被删除后心跳也抛错
  db.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run()
  assert.throws(() => a.heartbeat(db), /同步锁已丢失/)
})

test('同步锁：另一个活锁持有者存在时拒绝第二个同步（BEGIN IMMEDIATE 读-判-写）', () => {
  const dbPath = tempDbPath()
  const db1 = new Database(dbPath)
  db1.exec(`CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  const db2 = new Database(dbPath)
  try {
    SyncLock.acquire(db1, 'run-a', new Date('2026-12-21T10:00:00Z'))
    assert.throws(() => SyncLock.acquire(db2, 'run-b', new Date('2026-12-21T10:01:00Z')), /已有同步在运行（run_id=run-a/)
  } finally {
    db1.close()
    db2.close()
    cleanupDb(dbPath)
  }
})

function withNoToken<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.TUSHARE_TOKEN
  delete process.env.TUSHARE_TOKEN
  return fn().finally(() => {
    if (saved !== undefined) process.env.TUSHARE_TOKEN = saved
  })
}

test('拒绝启动时不清理对方正在运行的 running 记录；无锁运行才把残留 running 标成失败', async () => {
  const dbPath = tempDbPath()
  const sources = tushareSources.filter((s) => s.key === 'trade_cal')
  const opts = { full: true, only: null, skip: [] as string[], limitDays: 0, minIntervalMs: 0, dbPath }
  try {
    // 先建库（没有 Token → 数据源 skipped，仅用于初始化 schema）
    await withNoToken(() => runSync(opts, { sources, log: () => undefined }))
    const holder = new Database(dbPath)
    const lock = SyncLock.acquire(holder, 'run-other', new Date())
    holder
      .prepare(`INSERT INTO sync_log (run_id, source, api, started_at, run_mode, row_count, inserted, status) VALUES ('run-other', 'trade_cal', 'trade_cal', '2026-12-21 10:00:00', 'incremental', 0, 0, 'running')`)
      .run()
    await assert.rejects(withNoToken(() => runSync(opts, { sources, log: () => undefined })), /已有同步在运行（run_id=run-other/)
    const still = holder.prepare(`SELECT status, error FROM sync_log WHERE run_id = 'run-other'`).get() as { status: string; error: string | null }
    assert.equal(still.status, 'running') // 没被误标成失败
    assert.equal(still.error, null)
    lock.release(holder)
    // 没有活锁时再次运行：残留 running 在拿锁之后被标成失败
    await withNoToken(() => runSync({ ...opts, only: ['trade_cal'] }, { sources, log: () => undefined }))
    const after = holder.prepare(`SELECT status, error FROM sync_log WHERE run_id = 'run-other'`).get() as { status: string; error: string | null }
    assert.equal(after.status, 'failed')
    assert.match(String(after.error), /同步进程中断/)
    holder.close()
  } finally {
    cleanupDb(dbPath)
  }
})
