/** raw 数据保留策略：默认预演不删；--confirm 才先备份后清理；受保护表不动；锁内执行；审计入 sync_log */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { openDb } from '../../electron/database'
import { ensurePhase2Schema } from '../ddl'
import { SyncLock } from '../../scripts/lock'
import { applyRawRetention, planRawRetention, renderRetentionPlan, PROTECTED_TABLES, MIN_KEEP_DAYS } from '../retention'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'macro-retention-'))
}

function setupRetentionDb(): { dir: string; dbPath: string; dates: string[] } {
  const dir = tmpDir()
  const dbPath = path.join(dir, 'macro.db')
  const db = openDb(dbPath)
  ensurePhase2Schema(db)
  db.exec(`CREATE TABLE raw_daily (ts_code TEXT, trade_date TEXT, close REAL, source TEXT, revision INTEGER, ingest_time TEXT)`)
  db.exec(`CREATE TABLE raw_stk_limit (trade_date TEXT, ts_code TEXT, up_limit REAL, down_limit REAL, source TEXT, revision INTEGER, ingest_time TEXT)`)
  db.exec(`CREATE TABLE raw_daily_basic (ts_code TEXT, trade_date TEXT, close REAL, source TEXT, revision INTEGER, ingest_time TEXT)`)
  db.exec(`CREATE TABLE raw_index_daily (ts_code TEXT, trade_date TEXT, close REAL)`)
  const insD = db.prepare(`INSERT INTO raw_daily VALUES ('000001.SZ', ?, 10, 't', 1, 'x')`)
  const insL = db.prepare(`INSERT INTO raw_stk_limit VALUES (?, '000001.SZ', 11, 9, 't', 1, 'x')`)
  const insB = db.prepare(`INSERT INTO raw_daily_basic VALUES ('000001.SZ', ?, 10, 't', 1, 'x')`)
  const dates: string[] = []
  for (let i = 0; i < 300; i++) {
    const d = new Date(Date.UTC(2025, 0, 1) + i * 86400000)
    const ds = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
    dates.push(ds)
    insD.run(ds)
    insD.run(ds)
    insL.run(ds)
    insL.run(ds)
  }
  for (let i = 0; i < 10; i++) {
    insB.run(dates[290 + i])
    insB.run(dates[290 + i])
  }
  // 受保护表：最早日期也必须原样保留
  db.prepare(`INSERT INTO raw_index_daily VALUES ('000300.SH', '20050104', 1000)`).run()
  db.close()
  return { dir, dbPath, dates }
}

test('计划：raw_daily/raw_stk_limit 默认保留最近 250 交易日、raw_daily_basic 最近 5 日；下限 120 日', () => {
  const { dir, dbPath, dates } = setupRetentionDb()
  try {
    const db = openDb(dbPath)
    try {
      const plan = planRawRetention(db)
      assert.equal(plan.keepTradingDays, 250)
      const d = plan.tables.find((t) => t.table === 'raw_daily')!
      assert.equal(d.totalRows, 600)
      assert.equal(d.deleteRows, 100)
      assert.equal(d.keepRows, 500)
      assert.equal(d.cutoffDate, dates[50])
      const l = plan.tables.find((t) => t.table === 'raw_stk_limit')!
      assert.equal(l.deleteRows, 100)
      const b = plan.tables.find((t) => t.table === 'raw_daily_basic')!
      assert.equal(b.totalRows, 20)
      assert.equal(b.deleteRows, 10)
      assert.equal(b.keepRows, 10)
      assert.equal(b.cutoffDate, dates[295])
      assert.ok(PROTECTED_TABLES.includes('raw_index_daily'))
      assert.ok(PROTECTED_TABLES.includes('factor_value'))
      assert.ok(PROTECTED_TABLES.includes('factor_meta'))
      assert.ok(renderRetentionPlan(plan).includes('raw_daily'))
      assert.throws(() => planRawRetention(db, { keepDays: MIN_KEEP_DAYS - 1 }), /必须 ≥ 120/)
      assert.throws(() => planRawRetention(db, { dailyBasicKeepDays: 0 }), /必须 ≥ 1/)
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('默认预演不删数据；--confirm 才备份→清理→审计；受保护表与保留窗口内数据不动', () => {
  const { dir, dbPath, dates } = setupRetentionDb()
  try {
    const db = openDb(dbPath)
    try {
      const dry = applyRawRetention(db, dbPath, { confirm: false, now: new Date('2026-12-22T10:00:00') })
      assert.equal(dry.applied, false)
      assert.equal(dry.deletedTotal, 0)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_daily`).get() as { n: number }).n, 600)
      assert.equal(fs.existsSync(path.join(dir, 'backup')), false)

      const now = new Date('2026-12-22T10:05:00')
      const res = applyRawRetention(db, dbPath, { confirm: true, now, log: () => undefined })
      assert.equal(res.applied, true)
      assert.equal(res.deletedTotal, 210)
      assert.equal(res.deletedByTable.raw_daily, 100)
      assert.equal(res.deletedByTable.raw_stk_limit, 100)
      assert.equal(res.deletedByTable.raw_daily_basic, 10)
      assert.ok(res.backupPath && fs.existsSync(res.backupPath))
      // 备份包含删除前的完整数据（可回滚）
      const bak = new Database(res.backupPath!, { readonly: true })
      try {
        assert.equal((bak.prepare(`SELECT COUNT(*) AS n FROM raw_daily`).get() as { n: number }).n, 600)
        assert.equal((bak.prepare(`SELECT COUNT(*) AS n FROM forward_track_meta`).get() as { n: number }).n, (db.prepare(`SELECT COUNT(*) AS n FROM forward_track_meta`).get() as { n: number }).n)
      } finally {
        bak.close()
      }
      // 目标表保留窗口内数据；窗口外被删
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_daily`).get() as { n: number }).n, 500)
      assert.equal((db.prepare(`SELECT MIN(trade_date) AS d FROM raw_daily`).get() as { d: string }).d, dates[50])
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_stk_limit`).get() as { n: number }).n, 500)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_daily_basic`).get() as { n: number }).n, 10)
      // 受保护表原样
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_index_daily`).get() as { n: number }).n, 1)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM factor_meta`).get() as { n: number }).n, 6)
      // 审计行
      const audit = db.prepare(`SELECT source, api, run_mode, row_count, status, notes FROM sync_log WHERE api = 'prune:raw' ORDER BY id DESC LIMIT 1`).get() as
        | Record<string, unknown>
        | undefined
      assert.ok(audit)
      assert.equal(audit!.source, '_ops')
      assert.equal(audit!.run_mode, 'maintenance')
      assert.equal(audit!.row_count, 210)
      const notes = JSON.parse(String(audit!.notes)) as Record<string, unknown>
      assert.equal(notes.backup, res.backupPath)
      assert.equal((notes.deleted as Record<string, number>).raw_daily, 100)
      // 再次执行无新增删除
      const again = applyRawRetention(db, dbPath, { confirm: true, now: new Date('2026-12-22T10:10:00') })
      assert.equal(again.applied, false)
      assert.equal(again.deletedTotal, 0)
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('同步锁被占用时拒绝清理且不写备份；释放后可清理', () => {
  const { dir, dbPath } = setupRetentionDb()
  try {
    const db = openDb(dbPath)
    const holder = new Database(dbPath)
    try {
      SyncLock.acquire(holder, 'run-other', new Date())
      assert.throws(() => applyRawRetention(db, dbPath, { confirm: true, keepDays: 250 }), /已有同步在运行/)
      assert.equal(fs.existsSync(path.join(dir, 'backup')), false)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_daily`).get() as { n: number }).n, 600)
      holder.prepare(`DELETE FROM app_settings WHERE key = 'sync_lock'`).run()
      const ok = applyRawRetention(db, dbPath, { confirm: true, now: new Date('2026-12-22T11:00:00') })
      assert.equal(ok.applied, true)
      assert.equal(ok.deletedTotal, 210)
    } finally {
      holder.close()
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
