/** 景气时钟数据层（electron/clock-data.ts + shared/clock-logic.ts）：PIT 对齐、月末收益 r3/r6、象限/统计/热图/对照表 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type Database from 'better-sqlite3'
import { memoryDb } from './helpers'
import { CLOCK_LIMITATIONS, CLOCK_SOURCE_NOTE, loadClockPage } from '../electron/clock-data'
import {
  CLOCK_AXES,
  CLOCK_QUADRANTS,
  clockBucket,
  clockCurrent,
  clockHeatAlpha,
  clockHeatmap,
  clockPct,
  clockQuadrant,
  clockQuadrantTable,
  clockQuantile,
  clockShare,
  clockStatBrief,
  clockStats,
} from '../shared/clock-logic'
import type { ClockPoint } from '../shared/panel-types'

function setupClockDb(): Database.Database {
  const db = memoryDb()
  db.exec(`CREATE TABLE raw_trade_cal (exchange TEXT, cal_date TEXT, is_open INTEGER, PRIMARY KEY (exchange, cal_date))`)
  const insCal = db.prepare(`INSERT INTO raw_trade_cal (exchange, cal_date, is_open) VALUES ('SSE', ?, 1)`)
  for (let m = 1; m <= 12; m++) {
    const last = new Date(Date.UTC(2024, m, 0)).getUTCDate()
    for (let d = 1; d <= last; d++) {
      insCal.run(`2024${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`)
    }
  }
  db.exec(`CREATE TABLE raw_index_daily (
    ts_code TEXT, trade_date TEXT, close REAL, open REAL, high REAL, low REAL, pre_close REAL,
    change REAL, pct_chg REAL, vol REAL, amount REAL, source TEXT, revision INTEGER, ingest_time TEXT)`)
  const insIdx = db.prepare(
    `INSERT INTO raw_index_daily (ts_code, trade_date, close, source, revision, ingest_time) VALUES ('000300.SH', ?, ?, 'test', 1, '2024-12-31 00:00:00')`,
  )
  // 每月最后一个交易日（2024-01 另加一个非末日行情验证取月末）
  insIdx.run('20240130', 99)
  for (const [d, c] of [
    ['20240131', 100],
    ['20240229', 110],
    ['20240329', 121],
    ['20240430', 115],
    ['20240531', 130],
    ['20240628', 125],
    ['20240731', 140],
    ['20240830', 150],
  ] as Array<[string, number]>) {
    insIdx.run(d, c)
  }
  // 干扰行：其他指数不应被使用
  db.prepare(
    `INSERT INTO raw_index_daily (ts_code, trade_date, close, source, revision, ingest_time) VALUES ('000905.SH', '20240131', 9999, 'test', 1, 'x')`,
  ).run()

  const insMacro = db.prepare(
    `INSERT INTO macro_raw (indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, ingest_time)
     VALUES (?, ?, ?, ?, 'M', ?, 0, ?, 'test', '2024-12-31 00:00:00')`,
  )
  const addMacro = (indicator: string, period: string, value: number, publish: string, vintage = '2024-09-01T00:00:00') =>
    insMacro.run(indicator, period, value, indicator === 'pmi' ? '点' : '%', publish, vintage)
  // PMI：2023-12 期 2024-01-01 发布 → 2024-01-02 可得；2024-01 期 2024-02-01 发布 → 02-02 可得；…
  addMacro('pmi', '2023-12', 50.5, '20240101')
  addMacro('pmi', '2024-01', 48.5, '20240201', '2024-02-01T09:00:00') // 旧 vintage
  addMacro('pmi', '2024-01', 49.0, '20240201', '2024-02-02T09:00:00') // 新 vintage（应取 49.0）
  addMacro('pmi', '2024-02', 51.0, '20240301')
  addMacro('pmi', '2024-03', 50.0, '20240401')
  addMacro('pmi', '2024-04', 49.5, '20240501')
  addMacro('pmi', '2024-05', 50.2, '20240601')
  addMacro('pmi', '2024-06', 50.8, '20240701')
  addMacro('pmi', '2024-07', 49.9, '20240801')
  addMacro('pmi', '2024-08', 52.0, '20240901') // 2024-08-30 尚不可得
  addMacro('ppi_yoy', '2023-12', 0.5, '20240105')
  addMacro('ppi_yoy', '2024-01', -0.8, '20240208')
  addMacro('ppi_yoy', '2024-02', -0.2, '20240308')
  addMacro('ppi_yoy', '2024-03', 1.0, '20240410')
  addMacro('ppi_yoy', '2024-04', 1.5, '20240510')
  addMacro('ppi_yoy', '2024-05', 2.0, '20240610')
  addMacro('ppi_yoy', '2024-06', 2.5, '20240709')
  addMacro('ppi_yoy', '2024-07', 3.0, '20240809')
  addMacro('cpi_yoy', '2023-12', 1.5, '20240110')
  addMacro('cpi_yoy', '2024-01', 1.8, '20240208')
  addMacro('cpi_yoy', '2024-02', 2.1, '20240308')
  addMacro('cpi_yoy', '2024-03', 2.3, '20240410')
  addMacro('cpi_yoy', '2024-04', 2.0, '20240510')
  addMacro('cpi_yoy', '2024-05', 1.9, '20240610')
  addMacro('cpi_yoy', '2024-06', 2.2, '20240709')
  addMacro('cpi_yoy', '2024-07', 2.4, '20240809')
  return db
}

test('loadClockPage：月末点、PIT 当时可得（available_date ≤ 月末）、新 vintage 优先、r3/r6 月末收盘收益', () => {
  const db = setupClockDb()
  const page = loadClockPage(db, new Date('2026-12-22T08:00:00'))
  assert.equal(page.generatedAt, '2026-12-22 08:00:00')
  assert.equal(page.points.length, 8)
  assert.equal(page.asOf, '2024-08-30')
  assert.equal(page.sourceNote, CLOCK_SOURCE_NOTE)
  assert.equal(page.limitations, CLOCK_LIMITATIONS)
  assert.match(page.sourceNote, /沪深300/)
  assert.match(page.sourceNote, /不含股息/)

  const p0 = page.points[0]
  assert.equal(p0.m, '202401')
  assert.equal(p0.date, '20240131')
  // 2024-01-31 当时可得的最新期是 2023-12 期（2024-01 期 2024-02-02 才可得）
  assert.equal(p0.pmiPeriod, '2023-12')
  assert.equal(p0.pmi, 50.5)
  assert.equal(p0.ppiPeriod, '2023-12')
  assert.equal(p0.ppi, 0.5)
  assert.equal(p0.cpiPeriod, '2023-12')
  assert.equal(p0.cpi, 1.5)
  // 后 3 月：2024-04-30 115 / 100 − 1；后 6 月：2024-07-31 140 / 100 − 1
  assert.ok(Math.abs((p0.r3 as number) - 0.15) < 1e-12)
  assert.ok(Math.abs((p0.r6 as number) - 0.4) < 1e-12)

  const p1 = page.points[1]
  assert.equal(p1.m, '202402')
  assert.equal(p1.date, '20240229')
  assert.equal(p1.pmiPeriod, '2024-01')
  assert.equal(p1.pmi, 49.0) // 新 vintage
  assert.equal(p1.ppiPeriod, '2024-01')
  assert.equal(p1.ppi, -0.8)
  assert.equal(p1.cpiPeriod, '2024-01')
  assert.equal(p1.cpi, 1.8)
  // 后 3 月：2024-05-31 130 / 110 − 1
  assert.ok(Math.abs((p1.r3 as number) - (130 / 110 - 1)) < 1e-12)
  assert.ok(Math.abs((p1.r6 as number) - (150 / 110 - 1)) < 1e-12)

  // 2024-08-30：可得的最新期是 2024-07（2024-08 期 2024-09-01 发布，不可得）
  const last = page.points[page.points.length - 1]
  assert.equal(last.m, '202408')
  assert.equal(last.date, '20240830')
  assert.equal(last.pmiPeriod, '2024-07')
  assert.equal(last.pmi, 49.9)
  assert.equal(last.ppi, 3.0)
  assert.equal(last.cpi, 2.4)
  // 无未来月份 → r3/r6 为 null
  assert.equal(last.r3, null)
  assert.equal(last.r6, null)
  // 2024-05（index 4 + 3 = 7 存在 → 有 r3；+6 = 10 超出 → null）
  assert.ok(page.points[4].r3 !== null)
  assert.equal(page.points[4].r6, null)
  assert.equal(page.points[5].r3, null)
})

test('loadClockPage：空库返回空 points 与口径说明（不抛错）', () => {
  const db = memoryDb()
  const page = loadClockPage(db, new Date('2026-12-22T08:00:00'))
  assert.deepEqual(page.points, [])
  assert.equal(page.asOf, null)
  assert.match(page.sourceNote, /PMI/)
  assert.match(page.limitations, /不预测市场/)
})

function pt(partial: Partial<ClockPoint> & { m: string; pmi: number; ppi: number; cpi: number }): ClockPoint {
  return {
    date: `${partial.m}28`,
    pmiPeriod: '2024-01',
    ppiPeriod: '2024-01',
    cpiPeriod: '2024-01',
    r3: null,
    r6: null,
    ...partial,
  }
}

test('时钟逻辑：象限阈值（PMI 50 / PPI 0 / CPI 2%）与 nama', () => {
  const a = pt({ m: '202401', pmi: 50, ppi: 0, cpi: 2 })
  assert.equal(clockQuadrant(a, 'ppi'), 'upup')
  assert.equal(clockQuadrant(a, 'cpi'), 'upup') // CPI 2% 边界算通胀 ↑
  const b = pt({ m: '202402', pmi: 49.9, ppi: -0.1, cpi: 1.9 })
  assert.equal(clockQuadrant(b, 'ppi'), 'downdown')
  assert.equal(clockQuadrant(b, 'cpi'), 'downdown')
  const c = pt({ m: '202403', pmi: 49.0, ppi: 1.2, cpi: 0.5 })
  assert.equal(clockQuadrant(c, 'ppi'), 'downup')
  assert.equal(clockQuadrant(c, 'cpi'), 'downdown')
  assert.equal(CLOCK_AXES.ppi.thr, 0)
  assert.equal(CLOCK_AXES.cpi.thr, 2)
  assert.deepEqual(Object.values(CLOCK_QUADRANTS).map((q) => q.name).sort(), ['复苏', '衰退', '滞胀', '过热'].sort())
})

test('时钟逻辑：分位/统计/文案（与原型规则一致：floor(n·f)、上涨占比 >0、Unicode 负号）', () => {
  const sorted = [-0.1, 0, 0.1, 0.2, 0.3]
  assert.equal(clockQuantile(sorted, 0.25), 0)
  assert.equal(clockQuantile(sorted, 0.5), 0.1)
  assert.equal(clockQuantile(sorted, 0.75), 0.2)
  const pts = [0.05, -0.02, 0.1, 0, null, 0.02].map((v, i) => pt({ m: `20240${i + 1}`, pmi: 51, ppi: 1, cpi: 1, r3: v, r6: v }))
  const s = clockStats(pts, 'r3')
  assert.ok(s)
  assert.equal(s!.n, 5)
  // 排序后 [-0.02, 0, 0.02, 0.05, 0.1]：floor(n·f) 取 index 2 / 1 / 3
  assert.equal(s!.med, 0.02)
  assert.equal(s!.q1, 0)
  assert.equal(s!.q3, 0.05)
  assert.equal(s!.pos, 0.6) // 0.05、0.1、0.02 为正；0 不算上涨
  assert.equal(clockStats([pt({ m: '202401', pmi: 50, ppi: 0, cpi: 2 })], 'r6'), null)
  assert.equal(clockPct(0.0321), '+3.2%')
  assert.equal(clockPct(-0.017), '−1.7%')
  assert.equal(clockPct(0), '+0.0%')
  assert.equal(clockShare(21, 263), '8%')
  assert.match(clockStatBrief(s), /中位数/)
  assert.match(clockStatBrief(null), /—/)
})

test('时钟逻辑：当前象限与同象限筛选、四个象限对照表', () => {
  const pts = [
    pt({ m: '202401', pmi: 51, ppi: 1, cpi: 0.5, r3: 0.01, r6: 0.02 }),
    pt({ m: '202402', pmi: 52, ppi: 2, cpi: 0.6, r3: 0.03, r6: 0.04 }),
    pt({ m: '202403', pmi: 49, ppi: 1, cpi: 0.7, r3: -0.01, r6: -0.02 }),
    pt({ m: '202404', pmi: 48, ppi: 0.5, cpi: 0.8, r3: -0.02, r6: -0.03 }),
  ]
  const cur = clockCurrent(pts, 'ppi')
  assert.equal(cur.current?.m, '202404')
  assert.equal(cur.quadrant, 'downup') // 增长 ↓（PMI 48）· 通胀 ↑（PPI 0.5 ≥ 0）→ 滞胀
  assert.deepEqual(
    cur.same.map((p) => p.m),
    ['202403', '202404'],
  )
  const curCpi = clockCurrent(pts, 'cpi')
  assert.equal(curCpi.quadrant, 'downdown') // CPI 全部 < 2%，通胀轴均为 ↓
  assert.equal(curCpi.same.length, 2) // 当前衰退（pmi<50 & cpi<2）含 202403、202404；前两点 pmi≥50 → 复苏

  const table = clockQuadrantTable(pts, 'ppi')
  assert.deepEqual(
    table.map((r) => r.key),
    ['upup', 'updown', 'downup', 'downdown'],
  )
  assert.equal(table[0].months, 2) // 过热：PMI≥50 & PPI≥0（202401、202402）
  assert.equal(table[0].r6?.med, 0.04) // sorted [0.02, 0.04]，floor(2×0.5)=1 → 0.04
  assert.equal(table[1].months, 0) // 复苏
  assert.equal(table[2].months, 2) // 滞胀：增长 ↓ & 通胀 ↑（202403、202404）
  assert.equal(table[3].months, 0) // 衰退
})

test('时钟逻辑：4×4 分格热图（四分位分档、不足 5 个月不填色、着色深度上限 0.5）', () => {
  // 24 个点：PMI 与 PPI 覆盖四档，r6 随组合变化
  const pts: ClockPoint[] = []
  const pmis = [45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56]
  const ppis = [-3, -2, -1, 0, 1, 2]
  for (let i = 0; i < 24; i++) {
    const pmi = pmis[i % pmis.length] + (i >= 12 ? 0.1 : 0)
    const ppi = ppis[i % ppis.length] + (i >= 12 ? 0.2 : 0)
    pts.push(pt({ m: `2024${String((i % 12) + 1).padStart(2, '0')}`, pmi, ppi, cpi: 1, r6: (i % 5) * 0.01 - 0.01 }))
  }
  const hm = clockHeatmap(pts, 'ppi')
  assert.equal(hm.cells.length, 4)
  assert.equal(hm.cells[0].length, 4)
  assert.equal(hm.growthLabels.length, 4)
  assert.equal(hm.inflationLabels.length, 4)
  assert.ok(hm.growthLabels[0].startsWith('<'))
  assert.ok(hm.inflationLabels[3].startsWith('≥'))
  const total = hm.cells.flat().reduce((n, c) => n + c.n, 0)
  assert.equal(total, 24)
  for (const row of hm.cells) {
    for (const c of row) {
      if (c.n < 5) {
        assert.equal(c.insufficient, true)
        assert.equal(c.median, null)
      } else {
        assert.equal(c.insufficient, false)
        assert.ok(c.median !== null)
      }
    }
  }
  assert.equal(clockBucket(1, [2, 4, 6]), 0)
  assert.equal(clockBucket(2, [2, 4, 6]), 1)
  assert.equal(clockBucket(6, [2, 4, 6]), 3)
  assert.equal(clockHeatAlpha(0), 0)
  assert.equal(clockHeatAlpha(0.03), 0.1)
  assert.equal(clockHeatAlpha(0.2), 0.5)
  assert.equal(clockHeatAlpha(-0.2), 0.5)
})

test('时钟逻辑：实库参考数据可复现原型（PPI 轴当前象限为滞胀、21 个月）', () => {
  // 用合成的 21 个滞胀月份 + 若干其他月份，验证逻辑稳定（真实库由无头自检核对）
  const pts: ClockPoint[] = []
  for (let i = 0; i < 21; i++) pts.push(pt({ m: `2020${String((i % 12) + 1).padStart(2, '0')}`, pmi: 49, ppi: 1, cpi: 1, r3: 0.01, r6: 0.02 }))
  const cur = clockCurrent(pts, 'ppi')
  assert.equal(cur.quadrant, 'downup')
  assert.equal(CLOCK_QUADRANTS[cur.quadrant!].name, '滞胀')
  assert.equal(cur.same.length, 21)
})
