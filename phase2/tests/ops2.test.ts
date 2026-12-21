/** 阶段二运维与迁移：migration 4（macro_raw.caliber）、drop-v0、同步锁心跳持有者校验 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { openDb } from '../../electron/database'
import { SyncLock } from '../../scripts/lock'
import { dropProfitV0 } from '../ops'
import { ensurePhase2Schema, tableExists } from '../ddl'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'macro-p2-test-'))
}

test('迁移 4：旧库（user_version 3、macro_raw 无 caliber 列）打开后加列，视图随重建带 caliber；新库直接带列', () => {
  const dir = tmpDir()
  const dbPath = path.join(dir, 'test.db')
  try {
    // 构造旧结构：macro_raw 无 caliber + user_version=3
    const raw = new Database(dbPath)
    raw.exec(`CREATE TABLE raw_trade_cal (exchange TEXT, cal_date TEXT, is_open INTEGER, pretrade_date TEXT)`)
    raw.exec(`CREATE TABLE macro_raw (indicator TEXT NOT NULL, period TEXT NOT NULL, value REAL, unit TEXT, freq TEXT NOT NULL,
      publish_date TEXT, publish_date_est INTEGER NOT NULL DEFAULT 0, vintage TEXT NOT NULL, source TEXT NOT NULL, source_url TEXT,
      ingest_time TEXT NOT NULL, PRIMARY KEY (indicator, period, vintage))`)
    raw.pragma('user_version = 3')
    raw.close()
    const db = openDb(dbPath)
    try {
      assert.equal(db.pragma('user_version', { simple: true }), 4)
      const cols = (db.prepare(`PRAGMA table_info(macro_raw)`).all() as Array<{ name: string }>).map((c) => c.name)
      assert.ok(cols.includes('caliber'))
      const viewCols = (db.prepare(`PRAGMA table_info(v_macro_latest)`).all() as Array<{ name: string }>).map((c) => c.name)
      assert.ok(viewCols.includes('caliber'))
      const pitCols = (db.prepare(`PRAGMA table_info(v_macro_pit)`).all() as Array<{ name: string }>).map((c) => c.name)
      assert.ok(pitCols.includes('caliber'))
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('drop-v0：需要 --confirm；事务内删除并写审计；重复执行幂等', () => {
  const dir = tmpDir()
  const dbPath = path.join(dir, 'test.db')
  try {
    const db = openDb(dbPath)
    db.exec(`CREATE TABLE raw_nbs_industrial_profit_v0 (period TEXT, publish_date TEXT, profit_yoy REAL)`)
    db.prepare(`INSERT INTO raw_nbs_industrial_profit_v0 VALUES ('2021-12','2023-02-03',34.3),('2022-12','2023-02-03',-4.0)`).run()
    db.close()
    assert.throws(() => dropProfitV0(dbPath, { confirm: false }), /--confirm/)
    const r1 = dropProfitV0(dbPath, { confirm: true, now: new Date(2026, 11, 21, 12, 0, 0) })
    assert.equal(r1.dropped, true)
    assert.equal(r1.rowsBefore, 2)
    assert.ok((r1.auditLogId ?? 0) > 0)
    const db2 = openDb(dbPath)
    try {
      assert.equal(tableExists(db2, 'raw_nbs_industrial_profit_v0'), false)
      const log = db2.prepare(`SELECT source, api, run_mode, row_count, status, notes FROM sync_log WHERE id = ?`).get(r1.auditLogId) as Record<string, unknown>
      assert.equal(log.source, '_ops')
      assert.equal(log.api, 'drop:raw_nbs_industrial_profit_v0')
      assert.equal(log.run_mode, 'maintenance')
      assert.equal(log.row_count, 2)
      const notes = JSON.parse(String(log.notes)) as { table: string; rowsBefore: number; backup: string }
      assert.equal(notes.table, 'raw_nbs_industrial_profit_v0')
      assert.equal(notes.rowsBefore, 2)
      assert.match(notes.backup, /data\/backup/)
    } finally {
      db2.close()
    }
    const r2 = dropProfitV0(dbPath, { confirm: true })
    assert.equal(r2.dropped, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('同步锁：另一个活锁持有时拒绝（BEGIN IMMEDIATE 读-判-写）；被接管后心跳抛错、释放不动别人的锁', () => {
  const dir = tmpDir()
  const dbPath = path.join(dir, 'test.db')
  const t0 = new Date('2026-12-21T10:00:00Z')
  const db1 = openDb(dbPath)
  let db2: Database.Database | null = null
  try {
    const a = SyncLock.acquire(db1, 'run-a', t0)
    // 第二个连接（模拟另一个进程）：活锁持有者存在 → 拒绝
    db2 = new Database(dbPath)
    assert.throws(() => SyncLock.acquire(db2 as Database.Database, 'run-b', new Date(t0.getTime() + 60_000)), /已有同步在运行（run_id=run-a/)
    // 心跳续租正常
    a.heartbeat(db1, new Date(t0.getTime() + 60_000))
    assert.equal(SyncLock.read(db1)?.heartbeatAt, new Date(t0.getTime() + 60_000).toISOString())
    // 模拟锁被另一个 run 接管：旧持有者心跳必须抛错，而不是续租
    db2.prepare(`UPDATE app_settings SET value = ? WHERE key = 'sync_lock'`).run(
      JSON.stringify({ pid: process.pid, runId: 'run-other', startedAt: t0.toISOString(), heartbeatAt: new Date(t0.getTime() + 120_000).toISOString() }),
    )
    assert.throws(() => a.heartbeat(db1, new Date(t0.getTime() + 180_000)), /同步锁已丢失/)
    // 旧持有者 release 不得删掉新持有者的锁
    a.release(db1)
    assert.equal(SyncLock.read(db1)?.runId, 'run-other')
    // 清理后可重新获取
    db1.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run()
    const c = SyncLock.acquire(db1, 'run-c', new Date(t0.getTime() + 240_000))
    c.release(db1)
    assert.equal(SyncLock.read(db1), null)
  } finally {
    db2?.close()
    db1.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
