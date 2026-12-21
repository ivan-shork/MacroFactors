/** 发布日历：估算只升不降、实际优先 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { INDICATOR_REGISTRY } from '../shared/schema'
import { ReleaseResolver, backfillRuleReleaseDates, betterDate, isReleaseUpgrade, releaseSeriesOf, rulePublishDate, upsertRelease } from '../scripts/release'
import { memoryDb } from './helpers'

const NOW = '2026-12-20 10:00:00'

test('规则日覆盖所有登记的发布程序列', () => {
  for (const i of INDICATOR_REGISTRY) {
    const series = releaseSeriesOf(i.indicator)
    assert.ok(series, `${i.indicator} 没有发布程序列`)
    const period = series === 'gdp' ? '2025Q4' : '2025-12'
    assert.ok(rulePublishDate(series!, period), `${series} 没有规则`)
  }
  assert.deepEqual(rulePublishDate('cpi', '2025-12'), { publishDate: '20260116', isEst: true, origin: 'rule' })
  assert.deepEqual(rulePublishDate('lpr', '20260120'), { publishDate: '20260120', isEst: false, origin: 'rule_exact' })
  assert.equal(releaseSeriesOf('afre_flow'), 'pbc_afre_flow')
  assert.equal(releaseSeriesOf('afre_stock_yoy'), 'pbc_afre_stock')
  assert.equal(releaseSeriesOf('m2_yoy'), 'pbc_money')
})

test('betterDate：实际优先；同为估算取更晚', () => {
  const est = (d: string) => ({ publishDate: d, isEst: true, origin: 'rule' })
  const act = (d: string) => ({ publishDate: d, isEst: false, origin: 'x' })
  assert.equal(betterDate(est('20260116'), act('20260114'))?.publishDate, '20260114')
  assert.equal(betterDate(est('20260110'), est('20260116'))?.publishDate, '20260116')
  assert.equal(betterDate(null, act('20260114'))?.publishDate, '20260114')
  assert.equal(betterDate(null, null), null)
})

test('isReleaseUpgrade：估算不覆盖实际；两个实际日以新抓到的为准', () => {
  const cur = { publishDate: '20260115', isEst: false }
  assert.equal(isReleaseUpgrade(cur, { publishDate: '20260215', isEst: true, origin: 'rule' }), false)
  assert.equal(isReleaseUpgrade({ publishDate: '20260110', isEst: true }, { publishDate: '20260215', isEst: true, origin: 'rule' }), true)
  assert.equal(isReleaseUpgrade({ publishDate: '20260120', isEst: true }, { publishDate: '20260115', isEst: true, origin: 'rule' }), false)
  assert.equal(isReleaseUpgrade(cur, { publishDate: '20260131', isEst: false, origin: 'article_page' }), true)
  assert.equal(isReleaseUpgrade(cur, { publishDate: '20260114', isEst: false, origin: 'article_page' }), true)
})

test('upsertRelease：社融发布日不会回退——占位估算日被实际日替换后，后来的附件估算日不再生效', () => {
  const db = memoryDb()
  const row = () =>
    db.prepare(`SELECT publish_date, is_est, origin FROM release_calendar WHERE release_series = 'pbc_afre_stock' AND period = '2025-12'`).get() as
      | { publish_date: string; is_est: number; origin: string }
      | undefined
  // 附件时间戳式的估算日先入库
  upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '2026-02-16', isEst: true, origin: 'rule' }], NOW)
  assert.equal(row()?.publish_date, '20260216')
  // 央行发布日历：实际 2026-01-15（随 2025 年金融统计数据报告发布）—— 实际日可以早于估算日
  upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '20260115', isEst: false, origin: 'pbc_news' }], NOW)
  assert.deepEqual(row(), { publish_date: '20260115', is_est: 0, origin: 'pbc_news' })
  // 下一期发布后旧逻辑会给出估算日：这里不再覆盖
  const s = upsertRelease(db, [{ series: 'pbc_afre_stock', period: '2025-12', publishDate: '20260115', isEst: true, origin: 'rule' }], NOW)
  assert.equal(s.kept, 1)
  assert.equal(row()?.is_est, 0)
  // 同为估算：只升不降
  upsertRelease(db, [{ series: 'cpi', period: '2025-11', publishDate: '20251209', isEst: true, origin: 'rule' }], NOW)
  upsertRelease(db, [{ series: 'cpi', period: '2025-11', publishDate: '20251201', isEst: true, origin: 'rule' }], NOW)
  upsertRelease(db, [{ series: 'cpi', period: '2025-11', publishDate: '20251216', isEst: true, origin: 'rule' }], NOW)
  assert.equal(
    (db.prepare(`SELECT publish_date FROM release_calendar WHERE release_series = 'cpi' AND period = '2025-11'`).get() as { publish_date: string })
      .publish_date,
    '20251216',
  )
})

test('ReleaseResolver：日历里的日期优先于规则日，没有日历行时退回规则日', () => {
  const db = memoryDb()
  const r = new ReleaseResolver(db)
  assert.equal(r.resolve('ppi', '2025-12').publishDate, '20260116')
  upsertRelease(db, [{ series: 'ppi', period: '2025-12', publishDate: '20260114', isEst: false, origin: 'cn_schedule' }], NOW)
  assert.equal(new ReleaseResolver(db).resolve('ppi', '2025-12').publishDate, '20260114')
  assert.equal(r.resolve(null, '2025-12').publishDate, null)
})

test('backfillRuleReleaseDates：给 macro_raw 的每一期补上规则日', () => {
  const db = memoryDb()
  db.prepare(
    `INSERT INTO macro_raw (indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, ingest_time)
     VALUES ('ppi_yoy', '2025-10', -2.8, '%', 'M', '20251109', 1, 'v0', 'cn_ppi', 't')`,
  ).run()
  const s = backfillRuleReleaseDates(db, NOW)
  assert.equal(s.inserted + s.upgraded, 1)
  const row = db.prepare(`SELECT publish_date, is_est, origin FROM release_calendar WHERE release_series = 'ppi' AND period = '2025-10'`).get() as {
    publish_date: string
    is_est: number
    origin: string
  }
  assert.deepEqual(row, { publish_date: '20251116', is_est: 1, origin: 'rule' })
})
