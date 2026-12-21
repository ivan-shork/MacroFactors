/** 校验：按组逐日完整性、日历连续性、发布滞后上限、关联冒烟 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ingestRawRows } from '../scripts/ingest'
import { tushareSources } from '../scripts/tushare-sources'
import { freeSources } from '../scripts/free-sources'
import { expectedUpto, openDays, runSmokeChecks, validateSource } from '../scripts/validate'
import { memoryDb } from './helpers'

const src = (key: string) => {
  const s = [...tushareSources, ...freeSources].find((x) => x.key === key)
  if (!s) throw new Error(`unknown source ${key}`)
  return s
}

const ctx = (now: Date, extra: Record<string, unknown> = {}) => ({
  rowCountThisRun: 0,
  runStatus: 'ok',
  prevLog: null,
  coverage: null,
  now,
  ...extra,
})

function seedCalendar(db: ReturnType<typeof memoryDb>, openDaysList: string[]): void {
  ingestRawRows(db, {
    table: 'raw_trade_cal',
    keyCols: ['exchange', 'cal_date'],
    fields: ['exchange', 'cal_date', 'is_open', 'pretrade_date'],
    rows: openDaysList.map((d) => ({ exchange: 'SSE', cal_date: d, is_open: 1, pretrade_date: null })),
    source: 'test',
    ingestTime: 't',
  })
}

function seedMargin(db: ReturnType<typeof memoryDb>, rows: Array<[string, string]>): void {
  ingestRawRows(db, {
    table: 'raw_margin',
    keyCols: ['trade_date', 'exchange_id'],
    fields: ['trade_date', 'exchange_id', 'rzye', 'rzmre', 'rzche', 'rqye', 'rqmcl', 'rzrqye', 'rqyl'],
    rows: rows.map(([d, e]) => ({ trade_date: d, exchange_id: e, rzye: 1e12, rzmre: 1e11, rzche: 1e9, rqye: 1e10, rqmcl: 1e8, rzrqye: 1e9, rqyl: 1e8 })),
    source: 'test',
    ingestTime: 't',
  })
}

const DEC = ['20261214', '20261215', '20261216', '20261217', '20261218', '20261221', '20261222']

test('两融按交易所逐日完整性：最新一日单边（披露不同步）只算 provisional，不告警', () => {
  const db = memoryDb()
  seedCalendar(db, DEC)
  const rows: Array<[string, string]> = []
  for (const d of DEC.slice(0, 4)) for (const e of ['SSE', 'SZSE', 'BSE']) rows.push([d, e])
  rows.push(['20261218', 'SSE'])
  seedMargin(db, rows)
  const v = validateSource(db, src('margin').validation!, ctx(new Date(2026, 11, 21, 10, 0)))
  assert.equal(v.status, 'ok', v.issues.join('\n'))
  const info = v.summary.raw_margin as { completeness: { provisionalDays: number; incompleteDays: number } }
  assert.equal(info.completeness.incompleteDays, 0)
  assert.equal(info.completeness.provisionalDays, 1)
  const view = db.prepare(`SELECT is_complete, provisional, exchange_count, expected_exchange_count FROM v_margin_daily WHERE trade_date = '20261218'`).get() as Record<string, number>
  assert.deepEqual(view, { is_complete: 0, provisional: 1, exchange_count: 1, expected_exchange_count: 3 })
})

test('两融按交易所逐日完整性：窗口之外缺交易所会告警', () => {
  const db = memoryDb()
  seedCalendar(db, DEC)
  const rows: Array<[string, string]> = []
  for (const d of DEC) for (const e of ['SSE', 'SZSE', 'BSE']) rows.push([d, e])
  seedMargin(db, rows.filter(([d, e]) => !(d === '20261215' && e === 'SZSE')))
  const v = validateSource(db, src('margin').validation!, ctx(new Date(2026, 11, 22, 10, 0)))
  assert.equal(v.status, 'warn')
  assert.ok(v.issues.some((s) => /两融（按交易所）: 1 个交易日数据不齐全.*20261215 缺 SZSE/.test(s)), v.issues.join('\n'))
})

test('两融完整性按日期判断应有交易所数：2023-02-13 前 2 所即齐全', () => {
  const db = memoryDb()
  const days = ['20230209', '20230210', '20230213', '20230214', '20230215']
  seedCalendar(db, days)
  seedMargin(db, [
    ['20230209', 'SSE'], ['20230209', 'SZSE'],
    ['20230210', 'SSE'], ['20230210', 'SZSE'],
    ['20230213', 'SSE'], ['20230213', 'SZSE'], ['20230213', 'BSE'],
    ['20230214', 'SSE'], ['20230214', 'SZSE'], ['20230214', 'BSE'],
    ['20230215', 'SSE'],
  ])
  const v = validateSource(db, src('margin').validation!, ctx(new Date(2023, 1, 15, 10, 0)))
  assert.equal(v.status, 'ok', v.issues.join('\n'))
  const view = db.prepare(`SELECT expected_exchange_count, is_complete FROM v_margin_daily WHERE trade_date = '20230210'`).get() as Record<string, number>
  assert.equal(view.expected_exchange_count, 2)
  assert.equal(view.is_complete, 1)
})

test('日历连续性：以"应已可得"的交易日为准，盘中运行不把当天算作落后', () => {
  assert.equal(expectedUpto(new Date(2026, 11, 18, 10, 0)), '20261217')
  assert.equal(expectedUpto(new Date(2026, 11, 18, 19, 0)), '20261218')
  const db = memoryDb()
  seedCalendar(db, DEC)
  ingestRawRows(db, {
    table: 'raw_index_daily',
    keyCols: ['ts_code', 'trade_date'],
    fields: ['ts_code', 'trade_date', 'close', 'open', 'high', 'low', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
    rows: DEC.slice(0, 4).map((d) => ({ ts_code: '000300.SH', trade_date: d, close: 4000, open: 3990, high: 4010, low: 3980, pre_close: 3985, change: 15, pct_chg: 0.4, vol: 1, amount: 1 })),
    source: 'test',
    ingestTime: 't',
  })
  // 12-18 上午：数据到 12-17 即为最新
  assert.equal(validateSource(db, src('index_daily').validation!, ctx(new Date(2026, 11, 18, 10, 0))).status, 'ok')
  // 12-18 晚间：当天的数据应有而未到 → 告警；同时缺 12-18 一天
  const evening = validateSource(db, src('index_daily').validation!, ctx(new Date(2026, 11, 18, 19, 0)))
  assert.equal(evening.status, 'warn')
  assert.ok(evening.issues.some((s) => /最新数据 20261217 落后/.test(s)), evening.issues.join('\n'))
  assert.equal(openDays(db, '20261219').at(-1), '20261218')
})

test('月频连续性与 ignoreMonths：工业增加值 1 月不发布、2 月合并发布', () => {
  const db = memoryDb()
  const months = ['2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10']
  ingestRawRows(db, {
    table: 'raw_ak_gyzjz',
    keyCols: ['month'],
    fields: ['month', 'yoy', 'accu', 'source_publish_hint'],
    rows: months.map((m) => ({ month: m, yoy: m === '2026-02' ? null : 5, accu: 6, source_publish_hint: null })),
    source: 'test',
    ingestTime: 't',
  })
  const cfg = src('gy_zjz').validation!
  // macro 侧指标尚未入库会报「尚无数据」，这里只看 raw 表的月频连续性
  assert.ok(!validateSource(db, cfg, ctx(new Date())).issues.some((x) => /raw_ak_gyzjz: 月频缺失/.test(x)))
  // 宏观表里 2 月当月同比为空属正常；若 5 月整期缺失则告警
  db.prepare(`DELETE FROM raw_ak_gyzjz WHERE month = '2026-05'`).run()
  const v = validateSource(db, cfg, ctx(new Date()))
  assert.ok(v.issues.some((s) => /raw_ak_gyzjz: 月频缺失 1 期（2026-05/.test(s)), v.issues.join('\n'))
})

test('发布日校验：不得早于期末，且滞后有上限（迁移日 2023-02-03 这类错误会被拦下）', () => {
  const db = memoryDb()
  const ins = db.prepare(
    `INSERT INTO macro_raw (indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, ingest_time)
     VALUES (?, ?, 1, '%', 'M', ?, ?, 'v', 'x', 't')`,
  )
  ins.run('industrial_profit_yoy', '2023-06', '20230727', 0) // 滞后 27 天：正常
  ins.run('industrial_profit_yoy', '2022-12', '20230203', 0) // 迁移日：滞后 34 天，仍在窗口内（靠入库闸门与页内发布时间纠正）
  ins.run('industrial_profit_yoy', '2022-02', '20230203', 0) // 滞后 340 天：告警
  ins.run('ppi_yoy', '2026-11', '20261120', 1) // 早于期末：前视风险
  const cfg = src('nbs_industrial_profit').validation!
  const v = validateSource(db, cfg, ctx(new Date()))
  assert.ok(v.issues.some((s) => /industrial_profit_yoy: 1 期发布滞后超过 60 天.*2022-02/.test(s)), v.issues.join('\n'))
  const v2 = validateSource(db, src('cn_ppi').validation!, ctx(new Date()))
  assert.ok(v2.issues.some((s) => /ppi_yoy: 1 期发布日期早于数据期结束日/.test(s)), v2.issues.join('\n'))
})

test('跨表关联冒烟：空库上不抛错且判为不通过', () => {
  const db = memoryDb()
  const res = runSmokeChecks(db)
  assert.equal(res.length, 4)
  assert.ok(res.every((r) => !r.ok))
})
