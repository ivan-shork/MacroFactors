/**
 * 端到端：用本地假 Tushare 服务跑一遍同步流程（不出网、不调 Python）。
 * 验证故障隔离：某个源抛错或被闸门拒绝时，该源写入 0 行，其他源照常入库。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'http'
import type { AddressInfo } from 'net'
import { SyncLock } from '../scripts/lock'
import { tushareSources } from '../scripts/tushare-sources'
import { ingestRawRows } from '../scripts/ingest'
import { NO_TOKEN_MESSAGE, runSync } from '../scripts/sync'
import type { SourceDef } from '../scripts/types'
import { cleanupDb, tempDbPath } from './helpers'

const TOKEN = 'e2e-dummy-token'

function startFakeTushare(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c: Buffer) => (data += c.toString('utf8')))
    req.on('end', () => {
      const body = JSON.parse(data) as { api_name: string; fields: string; params: Record<string, unknown> }
      const send = (fields: string[], items: unknown[][]) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 0, msg: '', data: { fields, items } }))
      }
      if (body.api_name === 'trade_cal') {
        const y = Number(String(body.params.start_date).slice(0, 4))
        const items: unknown[][] = []
        for (let m = 1; m <= 12; m++) {
          for (let d = 1; d <= 28; d++) {
            const mm = String(m).padStart(2, '0')
            const dd = String(d).padStart(2, '0')
            items.push(['SSE', `${y}${mm}${dd}`, d % 7 === 0 || d % 7 === 6 ? 0 : 1, null])
          }
        }
        send(body.fields.split(','), items)
      } else if (body.api_name === 'cn_pmi') {
        const fields = body.fields.split(',')
        const items: unknown[][] = []
        for (let y = 2005; y <= 2026; y++) {
          for (let m = 1; m <= 12; m++) {
            if (y === 2026 && m > 11) break
            items.push(fields.map((f) => (f === 'month' ? `${y}${String(m).padStart(2, '0')}` : f === 'pmi010000' ? 49.4 : null)))
          }
        }
        send(fields, items)
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 40001, msg: '权限不足（测试）', data: null }))
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() })
    })
  })
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k]
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
  return fn().finally(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
}

const baseOpts = (dbPath: string) => ({ full: true, only: null, skip: [] as string[], limitDays: 0, minIntervalMs: 0, dbPath })

test('端到端：某源报错时只影响自己——它写入 0 行，其他源照常入库；running 记录都会收尾', async () => {
  const srv = await startFakeTushare()
  const dbPath = tempDbPath()
  try {
    const sources = tushareSources.filter((s) => ['trade_cal', 'cn_pmi', 'margin'].includes(s.key))
    assert.equal(sources.length, 3)
    const res = await withEnv({ TUSHARE_TOKEN: TOKEN, TUSHARE_API_URL: srv.url }, () =>
      runSync(baseOpts(dbPath), { sources, log: () => undefined }),
    )
    const byKey = Object.fromEntries(res.summaries.map((s) => [s.key, s]))
    assert.equal(byKey.trade_cal.status, 'ok')
    assert.equal(byKey.cn_pmi.status, 'ok')
    assert.equal(byKey.margin.status, 'failed')
    assert.match(String(byKey.margin.validation), /warn|fail|ok/)

    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath, { readonly: true })
    try {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_trade_cal`).get() as { n: number }).n, 22 * 336)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_cn_pmi`).get() as { n: number }).n, 22 * 12 - 1)
      // 两融整源失败：表都不该建出来
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'raw_margin'`).get() as { n: number }).n, 0)
      // 宏观指标入库，发布日按规则（PMI 次月 1 日），PIT 可得日 = 发布日之后首个交易日
      const pmi = db.prepare(`SELECT period, value, publish_date, publish_date_est FROM v_macro_latest WHERE indicator = 'pmi' ORDER BY period`).all() as Array<Record<string, unknown>>
      assert.deepEqual(
        pmi.slice(-3).map((r) => [r.period, r.publish_date, r.publish_date_est]),
        [
          ['2026-09', '20261001', 1],
          ['2026-10', '20261101', 1],
          ['2026-11', '20261201', 1],
        ],
      )
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM v_macro_pit WHERE indicator = 'pmi' AND available_date IS NOT NULL`).get() as { n: number }).n, 22 * 12 - 1)
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM release_calendar WHERE release_series = 'pmi'`).get() as { n: number }).n, 22 * 12 - 1)
      // 同步日志：没有残留的 running；失败原因落库且不含 Token
      const logs = db.prepare(`SELECT source, api, status, error, run_mode FROM sync_log ORDER BY id`).all() as Array<Record<string, unknown>>
      assert.equal(logs.filter((l) => l.status === 'running').length, 0)
      const failed = logs.find((l) => l.source === 'margin' && l.api === 'margin')!
      assert.equal(failed.status, 'failed')
      assert.match(String(failed.error), /权限不足/)
      assert.ok(!JSON.stringify(logs).includes(TOKEN))
      assert.equal(logs.find((l) => l.source === 'cn_pmi' && l.api === 'cn_pmi')!.run_mode, 'full')
      assert.ok(logs.some((l) => l.api === 'release:refresh'))
      assert.ok(logs.some((l) => l.api === 'validate:joins'))
      // 锁已释放
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM app_settings WHERE key = 'sync_lock'`).get() as { n: number }).n, 0)
    } finally {
      db.close()
    }
    assert.equal(res.exitCode, 1)
  } finally {
    srv.close()
    cleanupDb(dbPath)
  }
})

test('端到端：入库闸门拒绝的批次写入 0 行，状态记为 failed 并说明原因', async () => {
  const gated: SourceDef = {
    key: 'gated_demo',
    apiName: 'gated_demo',
    rawTables: [{ table: 'raw_gated_demo', keyCols: ['k'], dateCol: 'd' }],
    run: async (ctx) => {
      const r = ingestRawRows(ctx.db, {
        table: 'raw_gated_demo',
        keyCols: ['k'],
        fields: ['k', 'd', 'v'],
        rows: [
          { k: 'a', d: '20260101', v: 1 },
          { k: 'b', d: '20260102', v: null },
        ],
        source: 'demo',
        ingestTime: ctx.startedAt,
        gate: { maxNullRate: { v: 0.1 } },
      })
      return { status: 'ok', rowCount: r.fetched, inserted: r.inserted }
    },
  }
  const dbPath = tempDbPath()
  try {
    const res = await withEnv({ TUSHARE_TOKEN: undefined }, () => runSync(baseOpts(dbPath), { sources: [gated], log: () => undefined }))
    const s = res.summaries[0]
    assert.equal(s.status, 'failed')
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath, { readonly: true })
    try {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'raw_gated_demo'`).get() as { n: number }).n, 0)
      assert.match(String((db.prepare(`SELECT error FROM sync_log WHERE source = 'gated_demo'`).get() as { error: string }).error), /入库闸门拒绝.*空值率 50\.0%/)
    } finally {
      db.close()
    }
  } finally {
    cleanupDb(dbPath)
  }
})

test('端到端：没有 Token 时需要 Token 的源记为 skipped 并给出一次清晰提示；残留的 running 记录被标成失败', async () => {
  const dbPath = tempDbPath()
  try {
    const sources = tushareSources.filter((s) => s.key === 'trade_cal')
    // 先放一条"上一个同步进程被杀"留下的 running 记录
    const Database = (await import('better-sqlite3')).default
    const pre = new Database(dbPath)
    pre.exec(`CREATE TABLE sync_log (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, source TEXT NOT NULL, api TEXT, started_at TEXT NOT NULL, finished_at TEXT, last_date TEXT, min_date TEXT, max_date TEXT, row_count INTEGER DEFAULT 0, inserted INTEGER DEFAULT 0, total_rows INTEGER, status TEXT NOT NULL, error TEXT, notes TEXT, duration_ms INTEGER)`)
    pre.prepare(`INSERT INTO sync_log (run_id, source, started_at, status) VALUES ('run-dead', 'trade_cal', '2026-12-19 21:00:00', 'running')`).run()
    pre.close()
    const res = await withEnv({ TUSHARE_TOKEN: undefined }, () => runSync(baseOpts(dbPath), { sources, log: () => undefined }))
    assert.equal(res.summaries[0].status, 'skipped')
    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db.prepare(`SELECT run_id, status, error FROM sync_log WHERE source = 'trade_cal' ORDER BY id`).all() as Array<Record<string, unknown>>
      assert.equal(rows[0].status, 'failed')
      assert.match(String(rows[0].error), /同步进程中断/)
      const skipped = rows.find((r) => r.status === 'skipped')!
      assert.equal(skipped.error, NO_TOKEN_MESSAGE)
    } finally {
      db.close()
    }
  } finally {
    cleanupDb(dbPath)
  }
})

test('端到端：另一个同步正在运行时拒绝启动', async () => {
  const dbPath = tempDbPath()
  try {
    const Database = (await import('better-sqlite3')).default
    const sources = tushareSources.filter((s) => s.key === 'trade_cal')
    // 先跑一次把库建好（没有 Token，源会被跳过，但建表、迁移都会执行）
    await withEnv({ TUSHARE_TOKEN: undefined }, () => runSync({ ...baseOpts(dbPath), only: ['trade_cal'] }, { sources, log: () => undefined }))
    const holder = new Database(dbPath)
    try {
      // 模拟另一个进程持有锁（pid 用本进程，保证"活着"）
      const lock = SyncLock.acquire(holder, 'run-other', new Date())
      await assert.rejects(
        withEnv({ TUSHARE_TOKEN: undefined }, () => runSync({ ...baseOpts(dbPath), only: ['trade_cal'] }, { sources, log: () => undefined })),
        /已有同步在运行（run_id=run-other/,
      )
      lock.release(holder)
    } finally {
      holder.close()
    }
  } finally {
    cleanupDb(dbPath)
  }
})

/** 假的 shibor_lpr：2013-10-25 起每个工作日一行，5 年期 2019-08-20 起才有 */
function fakeLprRows(): unknown[][] {
  const items: unknown[][] = []
  const d = new Date(Date.UTC(2013, 9, 25))
  const end = Date.UTC(2026, 10, 20)
  while (d.getTime() <= end) {
    const dow = d.getUTCDay()
    if (dow !== 0 && dow !== 6) {
      const iso = d.toISOString().slice(0, 10)
      items.push([iso, 4.3, iso >= '2019-08-20' ? 4.85 : null])
    }
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return items
}

test('端到端：LPR 主源——Tushare 单次全量调用成功，发布日即数据日期', async () => {
  let calls = 0
  const srv = await startFakeTushare()
  srv.close()
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c: Buffer) => (data += c.toString('utf8')))
    req.on('end', () => {
      calls++
      const body = JSON.parse(data) as { params: Record<string, unknown> }
      assert.equal(body.params.limit, undefined, 'LPR 不能翻页：必须单次全量')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, msg: '', data: { fields: ['date', '1y', '5y'], items: fakeLprRows() } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const dbPath = tempDbPath()
  try {
    const sources = tushareSources.filter((s) => s.key === 'shibor_lpr')
    const res = await withEnv({ TUSHARE_TOKEN: TOKEN, TUSHARE_API_URL: url }, () => runSync(baseOpts(dbPath), { sources, log: () => undefined }))
    assert.equal(calls, 1)
    assert.equal(res.summaries[0].status, 'ok')
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath, { readonly: true })
    try {
      const expected = fakeLprRows().length
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM raw_shibor_lpr`).get() as { n: number }).n, expected)
      const row = db.prepare(`SELECT source FROM raw_shibor_lpr LIMIT 1`).get() as { source: string }
      assert.equal(row.source, 'tushare:shibor_lpr')
      const latest = db.prepare(`SELECT period, value, publish_date, publish_date_est FROM v_macro_latest WHERE indicator = 'lpr_1y' ORDER BY period DESC LIMIT 1`).get() as Record<string, unknown>
      assert.deepEqual([latest.period, latest.value, latest.publish_date, latest.publish_date_est], ['20261120', 4.3, '20261120', 0])
      const n5 = (db.prepare(`SELECT COUNT(*) AS n FROM v_macro_latest WHERE indicator = 'lpr_5y'`).get() as { n: number }).n
      assert.ok(n5 > 1500 && n5 < expected, '5 年期只在 2019-08-20 之后有值')
    } finally {
      db.close()
    }
  } finally {
    server.close()
    cleanupDb(dbPath)
  }
})

test('端到端：LPR 主源被按天配额拒绝时不空等，立即回退 akshare，并记下冷却时长', async () => {
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c: Buffer) => (data += c.toString('utf8')))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 40203, msg: '抱歉，您访问接口(shibor_lpr)频率超限(5次/天)', data: null }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const srv = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
  const py = await import('../scripts/python')
  const original = py.runFreeSource
  let pythonCalls = 0
  py.runFreeSource = async (source: string) => {
    pythonCalls++
    assert.equal(source, 'lpr')
    return { ok: true, json: { rows: fakeLprRows().map((it) => ({ date: String(it[0]).replace(/-/g, ''), lpr_1y: it[1], lpr_5y: it[2] })) }, error: null, stderrTail: '', durationMs: 1 }
  }
  const dbPath = tempDbPath()
  try {
    const sources = tushareSources.filter((s) => s.key === 'shibor_lpr')
    const t0 = Date.now()
    const res = await withEnv({ TUSHARE_TOKEN: TOKEN, TUSHARE_API_URL: srv.url }, () => runSync(baseOpts(dbPath), { sources, log: () => undefined }))
    assert.ok(Date.now() - t0 < 20000, '按天配额不应等待')
    assert.equal(pythonCalls, 1)
    assert.equal(res.summaries[0].status, 'warn')
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath, { readonly: true })
    try {
      const notes = JSON.parse(
        (db.prepare(`SELECT notes FROM sync_log WHERE source = 'shibor_lpr' AND api = 'shibor_lpr' ORDER BY id DESC LIMIT 1`).get() as { notes: string }).notes,
      ) as { provider: string; tushareAttempted: boolean; tushareRateLimitWait: number }
      assert.equal(notes.provider, 'akshare:macro_china_lpr')
      assert.equal(notes.tushareAttempted, true)
      assert.ok(notes.tushareRateLimitWait > 3600)
    } finally {
      db.close()
    }
  } finally {
    py.runFreeSource = original
    srv.close()
    cleanupDb(dbPath)
  }
})
