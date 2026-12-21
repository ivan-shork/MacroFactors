/** 社融历史入库与口径差异记录：主口径规则、跨口径切换标记、两口径差校验、macro_raw 回填 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import { openDb } from '../../electron/database'
import { buildAfreCaliberDiff, ingestAfreHistory, mainImpulseRule, type AfreHistoryRow } from '../afre-ingest'
import { ensurePhase2Schema } from '../ddl'

const ROOT = path.resolve(__dirname, '..', '..', '..')
const STAGING = path.join(ROOT, 'data-staging')

function row(month: string, at: number | null, rev: number | null, rec: number | null, mix = 0): AfreHistoryRow {
  return {
    month, incMonthYi: null, incCumYi: null, stockWanyiTushare: null, stockWanyiAtRelease: null, stockYoyAtReleasePct: null,
    rmbLoansYoyAtReleasePct: null, govBondsYoyAtReleasePct: null, stockWanyiDb: null, stockYoyDbPct: null,
    stockYoyTushareLevelsPct: null, stockYoyRevisedPct: null, stockYoyRevisedSource: null, impulseAtReleasePp: at,
    impulseAtReleaseCaliberMix: mix, impulseRevisedPp: rev, impulseRecommendedPp: rec, impulseRecommendedBasis: null,
    flowMonthAtReleaseYi: null, flowAtReleaseHow: null, flowCumAtReleaseYi: null, flow12mYi: null, gdpAsOfQuarter: null,
    gdpTtmAsOfYi: null, gdpAnnualAsOfYi: null, flow12mToGdpTtmPct: null, flow12mToGdpAnnualPct: null, proxyImpulseTtmPp: null,
    proxyImpulseAnnualPp: null, proxyCaliberValid: null, flowCaliber: null, stockCaliberTushare: null, stockReportCaliber: null,
    flowReportCaliber: null, flowPublishDate: null, flowPublishDateSource: null, flowPublishDateIsActual: null,
    stockPublishDate: null, stockPublishDateSource: null, stockPublishDateIsActual: null,
  }
}

test('主口径规则：2019-11 及以前取首次发布口径，2019-12 起取现行口径；2019-12~2020-11 首次发布脉冲两端跨口径切换', () => {
  assert.deepEqual(mainImpulseRule('2016-12'), { basis: 'first_release', crossesSwitch: false })
  assert.deepEqual(mainImpulseRule('2019-11'), { basis: 'first_release', crossesSwitch: false })
  assert.deepEqual(mainImpulseRule('2019-12'), { basis: 'current', crossesSwitch: true })
  assert.deepEqual(mainImpulseRule('2020-11'), { basis: 'current', crossesSwitch: true })
  assert.deepEqual(mainImpulseRule('2020-12'), { basis: 'current', crossesSwitch: false })
})

test('afre_caliber_diff：两口径并存的月份一行；used 按主口径规则；跨切换月份标注；两口径差 > 2.0pp 告警', () => {
  const { diff, warnings } = buildAfreCaliberDiff([
    row('2019-02', -1.1, -2.79, -1.1),
    row('2019-05', -1.5, -1.5, -1.5),
    row('2019-12', 0.9, 0.44, 0.44),
    row('2020-11', 2.9, 2.9, 2.9),
    row('2020-12', 2.6, 2.6, 2.6),
    row('2022-03', -1.7, -1.8, -1.7),
    row('2021-01', 5.0, 2.0, 5.0), // 差 3.0pp → 告警
    row('2016-12', 0.4, null, 0.4), // 只有首次发布口径 → 不进差异表
  ])
  const by = new Map(diff.map((d) => [d.month, d]))
  assert.equal(diff.length, 7)
  assert.equal(by.has('2016-12'), false)
  assert.equal(by.get('2019-02')?.usedBasis, 'first_release')
  assert.equal(by.get('2019-02')?.impulseUsedPp, -1.1)
  assert.match(by.get('2019-02')?.note ?? '', /两口径脉冲相差 1\.69 个百分点；按主口径取首次发布口径/)
  assert.equal(by.get('2019-05')?.note, null)
  assert.equal(by.get('2019-12')?.usedBasis, 'current')
  assert.equal(by.get('2019-12')?.impulseUsedPp, 0.44)
  assert.equal(by.get('2019-12')?.crossesCaliberSwitch, true)
  assert.match(by.get('2019-12')?.note ?? '', /跨 2019-12 报告口径切换/)
  assert.equal(by.get('2020-11')?.crossesCaliberSwitch, true)
  assert.equal(by.get('2020-12')?.crossesCaliberSwitch, false)
  assert.equal(by.get('2022-03')?.impulseUsedPp, -1.8) // §2.3：2019-12 起取现行口径（不取备料 recommended 列的 −1.7）
  assert.match(by.get('2022-03')?.note ?? '', /备料 recommended 列/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /2021-01 两口径脉冲相差 3\.00 个百分点/)
})

test('ingestAfreHistory：data-staging 入库（只读备料）→ 298 篇报告 / 299 个月 / 95 个月口径差 / macro_raw 回填 281 行', () => {
  if (!fs.existsSync(path.join(STAGING, 'afre_history.csv'))) {
    // 备料不在（例如别的机器）时跳过
    return
  }
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'macro-afre-test-'))
  const dbPath = path.join(dir, 'test.db')
  const db = openDb(dbPath)
  try {
    ensurePhase2Schema(db)
    const now = new Date(2026, 11, 21, 12, 0, 0)
    const r = ingestAfreHistory(db, STAGING, now)
    assert.equal(r.reportRows.fetched, 298)
    assert.equal(r.reportRows.inserted, 298)
    assert.equal(r.historyRows, 299)
    assert.equal(r.caliberDiffRows, 95)
    assert.equal(r.macro.inserted, 281)
    assert.equal(r.macro.skippedNoDate, 0)
    assert.equal(r.caliberTagged, 0)
    assert.deepEqual(r.warnings, [])
    // 幂等：再跑一次不新增
    const r2 = ingestAfreHistory(db, STAGING, new Date(2026, 11, 21, 12, 5, 0))
    assert.equal(r2.reportRows.inserted, 0)
    assert.equal(r2.reportRows.unchanged, 298)
    assert.equal(r2.macro.inserted, 0)
    assert.equal(r2.macro.unchanged, 281)

    const cnt = (sql: string, ...p: unknown[]): number => (db.prepare(sql).get(...p) as { n: number }).n
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM raw_pbc_afre_report`), 298)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM raw_pbc_afre_report WHERE period='2026-11' AND report_kind='money_merged'`), 1)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM afre_history_monthly`), 299)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM afre_caliber_diff`), 95)
    // 回填覆盖：afre_flow 2002-01~2018-12（204 个月）；afre_stock_yoy 2016-01~2018-12（36）；afre_stock 14-12~18-12 有值的月份
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM v_macro_latest WHERE indicator='afre_flow' AND period <= '2018-12'`), 204)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM v_macro_latest WHERE indicator='afre_stock_yoy' AND period BETWEEN '2016-01' AND '2018-12'`), 36)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM v_macro_latest WHERE indicator='afre_stock_yoy' AND period = '2016-01'`), 1)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM v_macro_latest WHERE indicator='afre_stock' AND period='2016-12'`), 1)
    const flow = db.prepare(`SELECT value, caliber, publish_date FROM v_macro_latest WHERE indicator='afre_flow' AND period='2016-12'`).get() as { value: number; caliber: string; publish_date: string }
    assert.equal(flow.value, 16260)
    assert.equal(flow.caliber, 'tushare_old_pre2017')
    // 测试库没有 release_calendar → 发布日按保守规则：2014–2020 年次月 21 日
    assert.equal(flow.publish_date, '20170121')
    const yoy = db.prepare(`SELECT value, caliber FROM v_macro_latest WHERE indicator='afre_stock_yoy' AND period='2016-12'`).get() as { value: number; caliber: string }
    assert.equal(yoy.value, 12.8)
    assert.equal(yoy.caliber, 'report_at_release_old')
    // 首次发布值与修订值分表存放：raw_pbc_afre_report（首次）与 raw_pbc_afre_stock（年度表修订值）互不覆盖
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM raw_pbc_afre_report WHERE stock_yoy_pct IS NOT NULL`), 136)
    assert.equal(cnt(`SELECT COUNT(*) AS n FROM raw_pbc_afre_report WHERE report_kind='stock'`), 121)
    // diff 表抽查
    const d19 = db.prepare(`SELECT impulse_used_pp, used_basis, crosses_caliber_switch FROM afre_caliber_diff WHERE month='2019-02'`).get() as { impulse_used_pp: number; used_basis: string; crosses_caliber_switch: number }
    assert.deepEqual(d19, { impulse_used_pp: -1.1, used_basis: 'first_release', crosses_caliber_switch: 0 })
    const d20 = db.prepare(`SELECT impulse_used_pp, used_basis, crosses_caliber_switch FROM afre_caliber_diff WHERE month='2020-06'`).get() as { impulse_used_pp: number; used_basis: string; crosses_caliber_switch: number }
    assert.deepEqual(d20, { impulse_used_pp: 1.6, used_basis: 'current', crosses_caliber_switch: 1 })
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
