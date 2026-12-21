/** 运维机制：补抓队列、同步锁、日历驱动增量、schema 迁移、重置、发布日历导入 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { MIGRATIONS, openDb } from '../electron/database'
import { oldestOpenGapKey, openGaps, recordGaps, resolveGaps, syncGapSet } from '../scripts/gaps'
import { planIncrementalStart } from '../scripts/incremental'
import { SyncLock } from '../scripts/lock'
import { parseCsv, runImportReleaseCalendar, runReset } from '../scripts/sync'
import { ingestRawRows } from '../scripts/ingest'
import { compactDate } from '../scripts/util'
import { cleanupDb, memoryDb, tempDbPath } from './helpers'

test('补抓队列：记录、累加尝试、解决；syncGapSet 让未解决集合与实际一致', () => {
  const db = memoryDb()
  recordGaps(db, 'bond_china_yield', [{ key: '2010', reason: 'timeout' }], 't1')
  recordGaps(db, 'bond_china_yield', [{ key: '2010', reason: null }, { key: '2015', reason: 'http 500' }], 't2')
  const open = openGaps(db, 'bond_china_yield')
  assert.deepEqual(
    open.map((g) => [g.gap_key, g.attempts, g.reason]),
    [
      ['2010', 2, 'timeout'],
      ['2015', 1, 'http 500'],
    ],
  )
  assert.equal(oldestOpenGapKey(db, 'bond_china_yield'), '2010')
  assert.equal(resolveGaps(db, 'bond_china_yield', ['2010'], 't3'), 1)
  assert.equal(oldestOpenGapKey(db, 'bond_china_yield'), '2015')
  assert.equal(oldestOpenGapKey(db, 'nope'), null)

  // 两融不完整日：每次同步后重算
  syncGapSet(db, 'margin', new Map([['20261218', '缺 深交所']]), 't4')
  assert.deepEqual(openGaps(db, 'margin').map((g) => g.gap_key), ['20261218'])
  const r2 = syncGapSet(db, 'margin', new Map([['20261218', '缺 深交所'], ['20261221', '缺 北交所']]), 't5')
  assert.deepEqual(r2, { added: 1, resolved: 0 })
  const r3 = syncGapSet(db, 'margin', new Map([['20261221', '缺 北交所']]), 't6')
  assert.deepEqual(r3, { added: 0, resolved: 1 })
  assert.deepEqual(openGaps(db, 'margin').map((g) => g.gap_key), ['20261221'])
})

test('同步锁：活着的持有者会拒绝第二个同步；过期或进程已死的锁可接管；释放后可再获取', () => {
  const db = memoryDb()
  const t0 = new Date('2026-12-20T10:00:00')
  const a = SyncLock.acquire(db, 'run-a', t0)
  assert.throws(() => SyncLock.acquire(db, 'run-b', new Date(t0.getTime() + 60_000)), /已有同步在运行（run_id=run-a/)
  // 心跳超过 120 分钟：视为过期
  const c = SyncLock.acquire(db, 'run-c', new Date(t0.getTime() + 180 * 60_000))
  c.release(db)
  assert.equal(SyncLock.read(db), null)
  // 持有进程已不存在
  db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('sync_lock', ?)`).run(
    JSON.stringify({ pid: 99999999, runId: 'dead', startedAt: '', heartbeatAt: new Date().toISOString() }),
  )
  const d = SyncLock.acquire(db, 'run-d', new Date())
  d.heartbeat(db, new Date('2026-12-20T11:00:00'))
  assert.equal(SyncLock.read(db)?.runId, 'run-d')
  d.release(db)
  assert.equal(SyncLock.read(db), null)
  void a
})

/** 从 2026-09-01 起的工作日（不含法定节假日，测试够用） */
function weekdays(count: number): string[] {
  const out: string[] = []
  const d = new Date(Date.UTC(2026, 8, 1))
  while (out.length < count) {
    const dow = d.getUTCDay()
    if (dow !== 0 && dow !== 6) out.push(compactDate(d))
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}

function seedCal(db: ReturnType<typeof memoryDb>, days: string[]): void {
  ingestRawRows(db, {
    table: 'raw_trade_cal',
    keyCols: ['exchange', 'cal_date'],
    fields: ['exchange', 'cal_date', 'is_open', 'pretrade_date'],
    rows: days.map((d) => ({ exchange: 'SSE', cal_date: d, is_open: 1, pretrade_date: null })),
    source: 'test',
    ingestTime: 't',
  })
}

test('日历驱动增量：至少回看 30 个交易日，并向更早的缺口回退', () => {
  const db = memoryDb()
  const days = weekdays(120)
  seedCal(db, days)
  const now = new Date(2027, 2, 1) // 晚于最后一个交易日，日历不被截断
  const last = days[days.length - 1]
  const base = { full: false, now, defaultStart: '20050101', overlapTradingDays: 30, scanTradingDays: 60 }
  // 数据齐全：回看 30 个交易日（含最新一天共 31 天在修订窗口内）
  assert.equal(planIncrementalStart(db, { ...base, lastDate: last, presentDates: new Set(days) }), days[days.length - 31])
  // 40 个交易日前缺一天：回退到那一天
  const hole = days[days.length - 40]
  const present = new Set(days.filter((d) => d !== hole))
  assert.equal(planIncrementalStart(db, { ...base, lastDate: last, presentDates: present }), hole)
  // 缺口在修订窗口之内：本来就会重抓，起点不变
  const recentHole = days[days.length - 3]
  assert.equal(
    planIncrementalStart(db, { ...base, lastDate: last, presentDates: new Set(days.filter((d) => d !== recentHole)) }),
    days[days.length - 31],
  )
  // 缺口在扫描窗口（60 个交易日）之外：不回退那么远，交给补抓队列
  const oldHole = days[days.length - 80]
  assert.equal(
    planIncrementalStart(db, { ...base, lastDate: last, presentDates: new Set(days.filter((d) => d !== oldHole)) }),
    days[days.length - 31],
  )
  // 补抓队列里有更早的缺口：回退到那里
  assert.equal(planIncrementalStart(db, { ...base, lastDate: last, presentDates: new Set(days), earliestGap: days[10] }), days[10])
  // 全量、没有数据、久未同步
  assert.equal(planIncrementalStart(db, { ...base, full: true, lastDate: last }), '20050101')
  assert.equal(planIncrementalStart(db, { ...base, lastDate: null }), '20050101')
  // 库内最新日期早于修订窗口：从最新日期起抓，不会跳过中间的日子
  // 库内只有最早 21 个交易日：整段都在修订窗口里，从头回看
  assert.equal(planIncrementalStart(db, { ...base, lastDate: days[20], presentDates: new Set(days.slice(0, 21)) }), days[0])
})

test('schema 迁移：旧库加列、利润表换业务键、日期统一 YYYYMMDD，重复打开无副作用', () => {
  const dbPath = tempDbPath()
  const raw = new Database(dbPath)
  raw.exec(`CREATE TABLE sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, source TEXT NOT NULL, api TEXT, started_at TEXT NOT NULL,
    finished_at TEXT, last_date TEXT, min_date TEXT, max_date TEXT, row_count INTEGER DEFAULT 0, inserted INTEGER DEFAULT 0,
    total_rows INTEGER, status TEXT NOT NULL, error TEXT, notes TEXT, duration_ms INTEGER)`)
  raw.exec(`CREATE TABLE indicator_meta (indicator TEXT PRIMARY KEY, name_zh TEXT NOT NULL, unit TEXT, freq TEXT NOT NULL, source TEXT NOT NULL,
    category TEXT, direction_hint TEXT, publish_rule TEXT, notes TEXT, sort_order INTEGER NOT NULL DEFAULT 100)`)
  raw.exec(`CREATE TABLE raw_nbs_industrial_profit (period TEXT NOT NULL, publish_date TEXT NOT NULL, revenue_ytd REAL, revenue_yoy REAL,
    cost_ytd REAL, cost_yoy REAL, profit_ytd REAL, profit_yoy REAL, title TEXT, source_url TEXT, source TEXT NOT NULL,
    revision INTEGER NOT NULL, ingest_time TEXT NOT NULL, PRIMARY KEY (period, publish_date, revision))`)
  raw.exec(`CREATE TABLE raw_bond_china_yield (date TEXT NOT NULL, curve_name TEXT NOT NULL, y_3m REAL, y_6m REAL, y_1y REAL, y_3y REAL, y_5y REAL,
    y_7y REAL, y_10y REAL, y_30y REAL, source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (date, curve_name, revision))`)
  raw.exec(`CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  raw.prepare(`INSERT INTO sync_log (run_id, source, started_at, last_date, min_date, max_date, status) VALUES ('r0','bond_china_yield','t','2026-12-18','2006-03-01','2026-12-18','ok')`).run()
  // 已被压成 YYYYMM 的月份会被恢复成 YYYY-MM
  raw.prepare(`INSERT INTO sync_log (run_id, source, started_at, last_date, min_date, max_date, status) VALUES ('r0','cn_gdp','t','202611','1952Q4','2026Q3','ok')`).run()
  raw.prepare(`INSERT INTO sync_log (run_id, source, started_at, last_date, status) VALUES ('r0','gy_zjz','t','2026-11','ok')`).run()
  raw.prepare(`INSERT INTO raw_nbs_industrial_profit VALUES ('2022-12','2023-02-03',1,2,3,4,5,-4.0,'t','https://x','s',1,'t')`).run()
  raw.prepare(`INSERT INTO raw_bond_china_yield VALUES ('2026-12-18','中债国债收益率曲线',1,1,1,1,1,1,1.5054,1,'s',1,'t')`).run()
  raw.close()

  const db = openDb(dbPath)
  try {
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name)
    for (const c of ['run_mode', 'fetched_max_date']) assert.ok(cols('sync_log').includes(c), `sync_log 缺列 ${c}`)
    for (const c of ['release_series', 'caliber_breaks']) assert.ok(cols('indicator_meta').includes(c), `indicator_meta 缺列 ${c}`)
    const nbsSql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'raw_nbs_industrial_profit'`).get() as { sql: string }).sql
    assert.ok(/PRIMARY KEY \(period, revision\)/.test(nbsSql))
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_nbs_industrial_profit_v0`).get() as { n: number }).n, 1)
    assert.equal((db.prepare(`SELECT date FROM raw_bond_china_yield`).get() as { date: string }).date, '20261218')
    const logs = db.prepare(`SELECT source, last_date FROM sync_log ORDER BY source`).all() as Array<{ source: string; last_date: string }>
    assert.deepEqual(logs, [
      { source: 'bond_china_yield', last_date: '20261218' },
      { source: 'cn_gdp', last_date: '2026-11' }, // 季频列（YYYYQn）不受影响
      { source: 'gy_zjz', last_date: '2026-11' },
    ])
    assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length)
    for (const v of ['v_macro_latest', 'v_macro_pit', 'v_margin_daily', 'v_margin_sh_sz_daily', 'v_market_turnover_daily']) {
      assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE name = ?`).get(v), `缺视图 ${v}`)
    }
    assert.ok((db.prepare(`SELECT COUNT(*) AS n FROM column_meta`).get() as { n: number }).n > 50)
    assert.ok((db.prepare(`SELECT COUNT(*) AS n FROM series_meta WHERE dataset = 'daily_info' AND is_stable = 1`).get() as { n: number }).n >= 7)
    const m1 = db.prepare(`SELECT caliber_breaks FROM indicator_meta WHERE indicator = 'm1_yoy'`).get() as { caliber_breaks: string }
    assert.ok(/2024-12/.test(m1.caliber_breaks))

    // 重置：把利润源清空并留审计记录；旧表备份不动
    assert.throws(() => runReset({ source: 'nbs_industrial_profit', confirm: false, dbPath }), /--confirm/)
    const res = runReset({ source: 'nbs_industrial_profit', confirm: true, dbPath })
    assert.equal(res.deleted.raw_nbs_industrial_profit, 0)
    assert.equal(
      (db.prepare(`SELECT api, run_mode, status FROM sync_log WHERE api = 'reset:nbs_industrial_profit'`).get() as { api: string; run_mode: string }).run_mode,
      'reset',
    )

    // 发布日历导入：占位估算日先入库，真实日到达后替换；带引号的逗号字段能正确解析
    const csvPath = path.join(path.dirname(dbPath), 'cal.csv')
    fs.writeFileSync(
      csvPath,
      [
        'series,period,publish_date,date_source,date_type,is_actual,nominal_publish_date,rule_code,pit_t1,pit_t3,pit_t5,source_title,source_url,note',
        'pbc_afre_stock,2025-12,2026-02-16,nominal_rule,nominal_rule,0,2026-02-16,X,,,,"a, b",https://e,附件时间戳',
        'industrial_profit,2022-12,2023-01-27,placeholder_rule,placeholder,0,2023-01-27,X,,,,,,,占位',
      ].join('\n'),
      'utf8',
    )
    const imp = runImportReleaseCalendar(csvPath, dbPath)
    assert.equal(imp.rows, 2)
    assert.equal(imp.stats.inserted, 2)
    const row = () =>
      db.prepare(`SELECT publish_date, is_est, origin, note FROM release_calendar WHERE release_series = 'pbc_afre_stock' AND period = '2025-12'`).get() as {
        publish_date: string
        is_est: number
        origin: string
        note: string
      }
    assert.deepEqual(row(), { publish_date: '20260216', is_est: 1, origin: 'rule', note: '附件时间戳；来源 nominal_rule' })
    fs.writeFileSync(
      csvPath,
      'series,period,publish_date,date_source,date_type,is_actual,nominal_publish_date,rule_code,pit_t1,pit_t3,pit_t5,source_title,source_url,note\npbc_afre_stock,2025-12,2026-01-15,pbc_money_report_merged,observed_article_date,1,2026-01-15,X,,,,t,u,并入金融统计数据报告',
    )
    const imp2 = runImportReleaseCalendar(csvPath, dbPath)
    assert.equal(imp2.stats.upgraded, 1)
    assert.equal(row().publish_date, '20260115')
    assert.equal(row().is_est, 0)
    assert.equal(parseCsv('a,"b""c",d\n1,2,3')[0].join('|'), 'a|b"c|d')
  } finally {
    db.close()
    cleanupDb(dbPath)
  }
})

test('schema 迁移 3：利润表从 (period, source_url, revision) 改为 (period, revision)，同期多篇文章保留 revision 最大的一篇', () => {
  const dbPath = tempDbPath()
  openDb(dbPath).close()
  // 退回到过渡结构（A 组实施期间的中间版本）
  const raw = new Database(dbPath)
  raw.exec(`DROP TABLE raw_nbs_industrial_profit`)
  raw.exec(`CREATE TABLE raw_nbs_industrial_profit (
    period TEXT NOT NULL, source_url TEXT NOT NULL, publish_date TEXT, publish_date_est INTEGER NOT NULL DEFAULT 1,
    revenue_ytd REAL, revenue_yoy REAL, cost_ytd REAL, cost_yoy REAL, profit_ytd REAL, profit_yoy REAL, title TEXT,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL, PRIMARY KEY (period, source_url, revision))`)
  const ins = raw.prepare(
    `INSERT INTO raw_nbs_industrial_profit VALUES (?, ?, '20261127', 0, 1, 2, 3, 4, 5, ?, 't', 's', ?, 'ing')`,
  )
  ins.run('2026-10', 'https://a/first', 15.0, 1)
  ins.run('2026-10', 'https://a/corrected', 16.0, 2)
  ins.run('2026-09', 'https://a/sep', 15.5, 1)
  raw.pragma('user_version = 2')
  raw.close()
  const db = openDb(dbPath)
  try {
    const nbsSql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'raw_nbs_industrial_profit'`).get() as { sql: string }).sql
    assert.ok(/PRIMARY KEY \(period, revision\)/.test(nbsSql))
    const rows = db.prepare(`SELECT period, source_url, profit_yoy, revision FROM raw_nbs_industrial_profit ORDER BY period DESC`).all() as Array<Record<string, unknown>>
    assert.deepEqual(rows, [
      { period: '2026-10', source_url: 'https://a/corrected', profit_yoy: 16.0, revision: 2 },
      { period: '2026-09', source_url: 'https://a/sep', profit_yoy: 15.5, revision: 1 },
    ])
  } finally {
    db.close()
    cleanupDb(dbPath)
  }
})

test('在全新库上重复执行迁移不报错（幂等）', () => {
  const db = memoryDb()
  for (const m of MIGRATIONS) db.transaction(() => m.up(db))()
  assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length)
})

test('临时目录辅助函数可用', () => {
  const p = tempDbPath()
  assert.ok(fs.existsSync(path.dirname(p)))
  assert.equal(path.basename(p), 'test.db')
  assert.ok(path.dirname(p).startsWith(os.tmpdir()))
  cleanupDb(p)
  assert.ok(!fs.existsSync(path.dirname(p)))
})
