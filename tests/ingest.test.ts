/** 入库层：append-only / revision / 入库闸门 / macro_raw 发布日 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GateError, ensureRawTable, ingestMacroPoints, ingestRawRows, refreshMacroPublishDates, type Row } from '../scripts/ingest'
import { ReleaseResolver, upsertRelease } from '../scripts/release'
import { memoryDb } from './helpers'

const T0 = '2026-12-20 10:00:00'
const T1 = '2026-12-21 10:00:00'

function spec(rows: Row[], extra: Record<string, unknown> = {}) {
  return {
    table: 'raw_x',
    keyCols: ['k', 'd'],
    fields: ['k', 'd', 'v', 'note'],
    rows,
    source: 'test',
    ingestTime: T0,
    ...extra,
  }
}

function allRows(db: ReturnType<typeof memoryDb>): Row[] {
  return db.prepare(`SELECT k, d, v, note, revision FROM raw_x ORDER BY k, revision`).all() as Row[]
}

test('append-only：新键 revision=1，同值跳过，变值追加 revision+1（旧行保留）', () => {
  const db = memoryDb()
  const r1 = ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 1, note: 'x' }]))
  assert.equal(r1.inserted, 1)
  assert.equal(r1.revised, 0)
  const r2 = ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 1, note: 'x' }]))
  assert.equal(r2.inserted, 0)
  assert.equal(r2.unchanged, 1)
  const r3 = ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 2, note: 'x' }], { ingestTime: T1 }))
  assert.equal(r3.inserted, 1)
  assert.equal(r3.revised, 1)
  const rows = allRows(db)
  assert.deepEqual(
    rows.map((r) => [r.v, r.revision]),
    [
      [1, 1],
      [2, 2],
    ],
  )
})

test('同一批里重复的业务键：后者成为前者的新 revision，并计入 duplicateKeys', () => {
  const db = memoryDb()
  const r = ingestRawRows(
    db,
    spec([
      { k: 'a', d: '20260101', v: 1 },
      { k: 'a', d: '20260101', v: 2 },
    ]),
  )
  assert.equal(r.inserted, 2)
  assert.equal(r.duplicateKeys, 1)
  assert.equal(allRows(db).length, 2)
})

test('skipCompare：只在不参与比对的列上变化不触发修订；新行仍写入该列', () => {
  const db = memoryDb()
  const s = (url: string) => spec([{ k: 'a', d: '20260101', v: 1, note: url }], { skipCompare: ['note'] })
  ingestRawRows(db, s('http://x/1'))
  const r = ingestRawRows(db, s('http://x/2'))
  assert.equal(r.inserted, 0)
  assert.equal(r.unchanged, 1)
  const r3 = ingestRawRows(db, spec([{ k: 'b', d: '20260101', v: 1, note: 'n' }], { skipCompare: ['note'] }))
  assert.equal(r3.inserted, 1)
  assert.equal((db.prepare(`SELECT note FROM raw_x WHERE k = 'b'`).get() as Row).note, 'n')
})

test('闸门：空值率超限 → GateError，整批不写入；新建的表也一并回滚', () => {
  const db = memoryDb()
  assert.throws(
    () =>
      ingestRawRows(
        db,
        spec([{ k: 'a', d: '20260101', v: 1 }, { k: 'b', d: '20260101', v: null }], { gate: { maxNullRate: { v: 0.3 } } }),
      ),
    (e: unknown) => e instanceof GateError && /空值率 50\.0%/.test(e.message),
  )
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'raw_x'`).get() as { n: number }).n, 0)
})

test('闸门：已有表被拒绝时旧数据保持不动', () => {
  const db = memoryDb()
  ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 1 }]))
  assert.throws(
    () => ingestRawRows(db, spec([{ k: 'b', d: '20260102', v: 999 }], { gate: { ranges: [{ col: 'v', min: 0, max: 10 }] } })),
    GateError,
  )
  assert.equal(allRows(db).length, 1)
})

test('闸门：行数下限与自定义检查', () => {
  const db = memoryDb()
  assert.throws(() => ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 1 }], { gate: { minRows: 5 } })), /少于下限 5/)
  assert.throws(
    () =>
      ingestRawRows(db, spec([{ k: 'a', d: '20260101', v: 1 }], { gate: { check: () => ['量级突变'] } })),
    /量级突变/,
  )
  // 空批不触发闸门
  const r = ingestRawRows(db, spec([], { gate: { minRows: 5 } }))
  assert.equal(r.inserted, 0)
})

test('业务键 NOT NULL：缺键的行无法入库', () => {
  const db = memoryDb()
  assert.throws(() => ingestRawRows(db, spec([{ k: null, d: '20260101', v: 1 }] as never)))
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'raw_x'`).get() as { n: number }).n, 0)
})

test('表结构以代码字段清单为准，键列不在清单里时拒绝建表', () => {
  const db = memoryDb()
  assert.throws(
    () => ensureRawTable(db, 'raw_y', ['missing'], ['a', 'b']),
    /业务键列不在字段清单/,
  )
  ensureRawTable(db, 'raw_y', ['a'], ['a', 'b'])
  assert.deepEqual(
    (db.prepare(`PRAGMA table_info(raw_y)`).all() as Array<{ name: string; notnull: number }>).map((c) => [c.name, c.notnull]),
    [['a', 1], ['b', 0], ['source', 1], ['revision', 1], ['ingest_time', 1]],
  )
})

test('macro_raw：发布日取自发布日历的规则日；实际日到来后追加新 vintage，之后估算日不再覆盖它', () => {
  const db = memoryDb()
  const resolver = new ReleaseResolver(db)
  const points = [
    { indicator: 'ppi_yoy', period: '2025-12', value: -2.3, unit: '%', freq: 'M' as const, source: 'cn_ppi' },
    { indicator: 'lpr_1y', period: '20260120', value: 3.0, unit: '%', freq: 'D' as const, source: 'shibor_lpr' },
  ]
  const r1 = ingestMacroPoints(db, points, '2026-12-20T10:00:00', T0, resolver)
  assert.equal(r1.inserted, 2)
  const ppi = () =>
    db.prepare(`SELECT value, publish_date, publish_date_est, vintage FROM macro_raw WHERE indicator = 'ppi_yoy' ORDER BY vintage`).all() as Row[]
  // 规则：CPI/PPI 次月 16 日（估算）
  assert.equal(ppi()[0].publish_date, '20260116')
  assert.equal(ppi()[0].publish_date_est, 1)
  // LPR：发布日即数据日期，规则日就是实际日
  const lpr = db.prepare(`SELECT publish_date, publish_date_est FROM macro_raw WHERE indicator = 'lpr_1y'`).get() as Row
  assert.equal(lpr.publish_date, '20260120')
  assert.equal(lpr.publish_date_est, 0)

  // 同值重复入库：不变
  const r2 = ingestMacroPoints(db, points, '2026-12-21T10:00:00', T1, resolver)
  assert.equal(r2.unchanged, 2)
  assert.equal(r2.inserted, 0)

  // 官方日程到了：实际日 2026-01-14（早于规则日）覆盖估算日
  const resolver2 = new ReleaseResolver(db)
  upsertRelease(db, [{ series: 'ppi', period: '2025-12', publishDate: '20260114', isEst: false, origin: 'cn_schedule' }], T1)
  const r3 = ingestMacroPoints(db, points, '2026-12-22T10:00:00', T1, resolver2)
  assert.equal(r3.revised, 1)
  assert.equal(ppi().length, 2)
  assert.equal(ppi()[1].publish_date, '20260114')
  assert.equal(ppi()[1].publish_date_est, 0)
})

test('refreshMacroPublishDates：发布日只升不降，实际日不会被估算日回退', () => {
  const db = memoryDb()
  const resolver = new ReleaseResolver(db)
  ingestMacroPoints(db, [{ indicator: 'afre_stock_yoy', period: '2025-12', value: 8.0, unit: '%', freq: 'M', source: 'pbc_afre' }], '2026-12-20T10:00:00', T0, resolver)
  const row = () => db.prepare(`SELECT publish_date, publish_date_est FROM v_macro_latest WHERE indicator = 'afre_stock_yoy'`).get() as Row
  assert.equal(row().publish_date, '20260115') // 规则：2021 年起次月 15 日
  // 日历里出现更早的估算日：不采纳
  upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '20260110', isEst: true, origin: 'rule' }], T1)
  assert.equal(refreshMacroPublishDates(db, '2026-12-21T10:00:00', T1, new ReleaseResolver(db)).upgraded, 0)
  // 日历里出现实际日：采纳
  upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '20260115', isEst: false, origin: 'pbc_news' }], T1)
  assert.equal(refreshMacroPublishDates(db, '2026-12-22T10:00:00', T1, new ReleaseResolver(db)).upgraded, 1)
  assert.equal(row().publish_date_est, 0)
  // 之后再来一个更晚的估算日：实际日不被覆盖
  upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '20260215', isEst: true, origin: 'rule' }], T1)
  assert.equal(refreshMacroPublishDates(db, '2026-12-23T10:00:00', T1, new ReleaseResolver(db)).upgraded, 0)
  assert.equal(row().publish_date, '20260115')
  assert.equal(row().publish_date_est, 0)
})
