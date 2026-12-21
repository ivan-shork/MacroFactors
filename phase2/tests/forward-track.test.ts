/** factor-spec-v2 向前纸面跟踪账本：激活/起点月、只追加、缺日不插值、修订不重写、覆盖与解锁评估 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../electron/database'
import { ensurePhase2Schema } from '../ddl'
import {
  activateForwardTrack,
  addMonths,
  appendForwardTracking,
  campaignTradingDays,
  computeTrackingStartMonth,
  evaluateForwardTrack,
  getLatestCampaign,
  type ForwardMarketData,
} from '../forward-track'
import { readPanelStateInputs } from '../panel-state'

function setupDb(): ReturnType<typeof openDb> {
  const db = openDb(':memory:')
  ensurePhase2Schema(db)
  return db
}

function addBattery(db: ReturnType<typeof openDb>, passed: boolean, groupId = 'bt-v2-in-test', at = '2026-12-21 22:00:00'): void {
  db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, 'main5', 'v2_battery_passed', ?, ?, ?)`,
  ).run(groupId, passed ? 1 : 0, passed ? '通过' : '未通过', at)
}

function monthDays(ym: string): string[] {
  const [y, m] = ym.split('-').map(Number)
  const out: string[] = []
  for (const d of [4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 25, 26, 27, 28]) {
    out.push(`${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`)
  }
  return out
}

function calendarFrom(months: Array<{ y: number; m: number }>): string[] {
  return months.flatMap(({ y, m }) => monthDays(`${y}-${String(m).padStart(2, '0')}`))
}

test('起点月规则：签核日之后第一个完整日历月（该月第一个交易日严格晚于签核日）', () => {
  const cal = ['20261102', '20261130', '20261201', '20261202', '20261231', '20270104', '20270105']
  assert.equal(computeTrackingStartMonth(cal, '2026-12-21'), '2027-01')
  assert.equal(computeTrackingStartMonth(cal, '2026-12-01'), '2027-01') // 当月首个交易日在签核日当天（不严格晚于）→ 下月
  assert.equal(computeTrackingStartMonth(cal, '2026-11-29'), '2026-12') // 11 月首个交易日 11-02 不晚于签核日 → 12 月（12-01 严格晚于）
  assert.equal(computeTrackingStartMonth(cal, '2026-11-30'), '2026-12')
  assert.equal(computeTrackingStartMonth(cal, '2026-10-30'), '2026-11') // 11 月首个交易日 11-02 严格晚于签核日
  assert.equal(addMonths('2027-01', 23), '2028-12')
  assert.equal(addMonths('2027-01', 1), '2027-02')
  assert.equal(addMonths('2027-12', 1), '2028-01')
})

test('激活：需电池已通过；签核后写入 meta（start/end 24 个月）并刷新 panel_state；不得覆盖已有 campaign', () => {
  const cal = calendarFrom([{ y: 2026, m: 12 }, ...Array.from({ length: 24 }, (_, i) => ({ y: 2027 + Math.floor(i / 12), m: (i % 12) + 1 }))])
  // 未跑电池 → 拒绝
  const db0 = setupDb()
  assert.throws(() => activateForwardTrack(db0, { signoffAt: '2026-12-21', now: new Date(2026, 11, 21), calendarDays: cal }), /电池状态为 not_run/)
  // 电池未通过 → 拒绝
  const db1 = setupDb()
  addBattery(db1, false)
  assert.throws(() => activateForwardTrack(db1, { signoffAt: '2026-12-21', now: new Date(2026, 11, 21), calendarDays: cal }), /电池状态为 failed/)
  // 电池通过 → 激活
  const db = setupDb()
  addBattery(db, true, 'bt-v2-in-20261221-220000')
  const meta = activateForwardTrack(db, { signoffAt: '2026-12-21', now: new Date(2026, 11, 21, 22, 0, 0), calendarDays: cal })
  assert.equal(meta.campaign_id, 'fwd-v2-2027-01')
  assert.equal(meta.spec_version, 'factor-spec-v2')
  assert.equal(meta.start_month, '2027-01')
  assert.equal(meta.end_month, '2028-12')
  assert.equal(meta.implementation_signoff_at, '2026-12-21 00:00:00')
  assert.equal(meta.status, 'running')
  assert.ok(meta.params_hash.length === 16)
  const inp = readPanelStateInputs(db)
  assert.equal(inp.batteryStatus, 'passed')
  assert.equal(inp.forwardStatus, 'running')
  assert.equal(inp.campaignId, 'fwd-v2-2027-01')
  assert.throws(() => activateForwardTrack(db, { signoffAt: '2026-12-21', calendarDays: cal }), /已有跟踪 campaign/)
  assert.equal(getLatestCampaign(db)?.campaign_id, 'fwd-v2-2027-01')
})

function janMarket(fullCal: string[]): ForwardMarketData {
  const days = fullCal.filter((d) => d.startsWith('202701'))
  const n = days.length
  const assetRet = days.map((_, k) => (k === 0 ? 0 : k % 3 === 0 ? 0.01 : k % 3 === 1 ? -0.004 : 0.002))
  const cash = days.map((_, k) => (k === 0 ? 0 : 0.0001))
  const assetOk = days.map((_, k) => k !== 6) // 20270112（下标 6）缺数据（首日首次入库可计成本）
  const cashOk = days.map(() => true)
  return {
    calendarDays: fullCal,
    days,
    assetRet,
    cash,
    assetOk,
    cashOk,
    overlayState: {},
    latestDataDate: days[days.length - 1],
  }
}

test('账本追加：只追加、幂等、缺日 nav 沿用前值且 data_gap=1、月末决策行、修订不重写历史', () => {
  const fullCal = calendarFrom([{ y: 2026, m: 12 }, ...Array.from({ length: 24 }, (_, i) => ({ y: 2027 + Math.floor(i / 12), m: (i % 12) + 1 }))])
  const db = setupDb()
  addBattery(db, true, 'bt-v2-in-20261221-220000')
  activateForwardTrack(db, { signoffAt: '2026-12-21', now: new Date(2026, 11, 21), calendarDays: fullCal })
  const market = janMarket(fullCal)
  const now = new Date(2027, 0, 28, 18, 0, 0)

  // 未传 market 时对空库也能跑（返回未激活/无数据），这里用合成 market
  const r1 = appendForwardTracking(db, { market, now })
  assert.equal(r1.appendedDays, 19)
  assert.equal(r1.gapDays, 1)
  assert.equal(r1.decisionsAdded, 1)
  assert.equal(r1.monthsDone, 1)

  const rows = db
    .prepare(`SELECT trade_date, layer, held_weight, asset_ret, cash_ret, cost, nav, data_gap FROM forward_track_daily WHERE campaign_id = 'fwd-v2-2027-01' ORDER BY trade_date, layer`)
    .all() as Array<{ trade_date: string; layer: string; held_weight: number; asset_ret: number | null; cash_ret: number | null; cost: number; nav: number; data_gap: number }>
  assert.equal(rows.length, 19 * 2)
  const cand = rows.filter((r) => r.layer === 'candidate')
  const b2 = rows.filter((r) => r.layer === 'b2')
  assert.equal(cand.length, 19)
  assert.equal(b2.length, 19)
  // 首日：期初建仓成本 |0.5|×0.001，收益为 0
  assert.equal(cand[0].trade_date, '20270104')
  assert.ok(Math.abs(cand[0].cost - 0.0005) < 1e-12)
  assert.ok(Math.abs(cand[0].nav - 0.9995) < 1e-12)
  assert.ok(Math.abs((cand[0].held_weight as number) - 0.5) < 1e-12)
  assert.ok(Math.abs((b2[0].nav as number) - 0.9995) < 1e-12)
  // 第 2 个交易日：candidate 逐日 |ΔW| 成本 + 组合收益；b2 仅漂移无成本
  const c1 = cand[1]
  const w1 = c1.held_weight as number
  const ret1 = market.assetRet[1]
  const port1 = w1 * ret1 + (1 - w1) * 0.0001
  const cost1 = Math.abs(w1 - 0.5) * 0.001
  assert.ok(Math.abs((c1.cost as number) - cost1) < 1e-12)
  assert.ok(Math.abs((c1.nav as number) - 0.9995 * (1 - cost1) * (1 + port1)) < 1e-12)
  assert.equal(c1.asset_ret, ret1)
  // 第 3 个交易日（前一日有正收益 → sleeve 漂移）：W 变化并按 |ΔW| 收成本
  const c2 = cand[2]
  assert.ok(Math.abs((c2.held_weight as number) - w1) > 1e-6)
  assert.ok(Math.abs((c2.cost as number) - Math.abs((c2.held_weight as number) - w1) * 0.001) < 1e-12)
  // 缺日（20270112）：data_gap=1、nav 沿用前值、成本 0、收益空
  const gapC = cand.find((r) => r.trade_date === '20270112')!
  const gapB = b2.find((r) => r.trade_date === '20270112')!
  const prevC = cand.find((r) => r.trade_date === '20270111')!
  assert.equal(gapC.data_gap, 1)
  assert.equal(gapB.data_gap, 1)
  assert.equal(gapC.asset_ret, null)
  assert.equal(gapC.cash_ret, null)
  assert.equal(gapC.cost, 0)
  assert.equal(gapC.nav, prevC.nav)
  assert.equal(gapB.nav, b2.find((r) => r.trade_date === '20270111')!.nav)
  // 缺日之后恢复：权重沿用/继续正常计算（nav 继续）
  const afterGap = cand.find((r) => r.trade_date === '20270113')!
  assert.equal(afterGap.data_gap, 0)
  assert.ok((afterGap.nav as number) !== (gapC.nav as number))
  // 月末决策行
  const dec = db.prepare(`SELECT * FROM forward_track_decision WHERE campaign_id = 'fwd-v2-2027-01'`).all() as Array<Record<string, unknown>>
  assert.equal(dec.length, 1)
  assert.equal(dec[0].asof_date, '20270128')
  assert.equal(dec[0].sleeve_after, 0.5)
  assert.equal(dec[0].overlay_state, 0)
  assert.equal(dec[0].overlay_factor, 1)
  assert.equal(dec[0].held_position, 0.5)
  assert.ok(Math.abs((dec[0].reset_cost as number) - Math.abs(0.5 - (dec[0].sleeve_before as number)) * 0.001) < 1e-12)
  assert.equal(dec[0].note, null)

  // 幂等：再次追加不新增
  const r2 = appendForwardTracking(db, { market, now })
  assert.equal(r2.appendedDays, 0)
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM forward_track_daily`).get() as { n: number }).n, 38)
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM forward_track_decision`).get() as { n: number }).n, 1)

  // 修订不重写历史：篡改已有交易日的资产收益后再追加（并新增下一天数据）→ 历史行一字不改
  const before = JSON.stringify(db.prepare(`SELECT * FROM forward_track_daily ORDER BY trade_date, layer`).all())
  const revised = JSON.parse(JSON.stringify(market)) as ForwardMarketData
  revised.assetRet[1] = 0.5
  revised.assetRet[2] = -0.4
  const r3 = appendForwardTracking(db, { market: revised, now })
  assert.equal(r3.appendedDays, 0)
  const after = JSON.stringify(db.prepare(`SELECT * FROM forward_track_daily ORDER BY trade_date, layer`).all())
  assert.equal(after, before)
})

test('覆盖率与解锁评估：满足→passed/advice；表现不达标→failed/b2_fallback；覆盖缺口→invalid/b2_fallback', () => {
  const months = Array.from({ length: 24 }, (_, i) => ({ y: 2027 + Math.floor(i / 12), m: (i % 12) + 1 }))
  const fullCal = calendarFrom(months)
  const planned = campaignTradingDays(fullCal, '2027-01', '2028-12')
  assert.equal(planned.length, 24 * 19)

  function seededSetup(): ReturnType<typeof openDb> {
    const db = setupDb()
    addBattery(db, true, 'bt-v2-in-20261221-220000')
    activateForwardTrack(db, { signoffAt: '2026-12-21', now: new Date(2026, 11, 21), calendarDays: fullCal })
    return db
  }
  function insertLedger(db: ReturnType<typeof openDb>, navFor: (layer: 'candidate' | 'b2', i: number) => number, gapDays: Set<number> = new Set()): void {
    const ins = db.prepare(
      `INSERT OR REPLACE INTO forward_track_daily (campaign_id, trade_date, layer, held_weight, asset_ret, cash_ret, cost, nav, data_gap) VALUES ('fwd-v2-2027-01', ?, ?, 0.5, 0, 0, 0, ?, ?)`,
    )
    planned.forEach((d, i) => {
      const gap = gapDays.has(i) ? 1 : 0
      ins.run(d, 'candidate', navFor('candidate', i), gap)
      ins.run(d, 'b2', navFor('b2', i), gap)
    })
    const insDec = db.prepare(
      `INSERT OR REPLACE INTO forward_track_decision (campaign_id, asof_date, sleeve_before, sleeve_after, overlay_state, overlay_factor, held_position, reset_cost, note) VALUES ('fwd-v2-2027-01', ?, 0.5, 0.5, 0, 1, 0.5, 0, NULL)`,
    )
    for (let m = 0; m < 24; m++) {
      const monthDaysArr = planned.filter((d) => d.slice(0, 6) === `${months[m].y}${String(months[m].m).padStart(2, '0')}`)
      insDec.run(monthDaysArr[monthDaysArr.length - 1])
    }
  }
  // 候选：温和上涨+小回撤；B2：较大回撤 → 候选 MDD 更小、Calmar 更高
  const goodCand = (i: number): number => {
    let v = 1
    for (let k = 1; k <= i; k++) v *= k >= 180 && k < 190 ? 0.999 : 1.0004
    return v
  }
  const goodB2 = (i: number): number => {
    let v = 1
    for (let k = 1; k <= i; k++) v *= k >= 180 && k < 200 ? 0.995 : 1.0003
    return v
  }

  // 1) 通过 → passed / advice
  const dbPass = seededSetup()
  insertLedger(dbPass, (layer, i) => (layer === 'candidate' ? goodCand(i) : goodB2(i)), new Set([50, 51, 52])) // 3 日缺口：覆盖 98.9%，最长 3 ≤ 5
  const evPass = evaluateForwardTrack(dbPass, { calendarDays: fullCal, now: new Date(2028, 11, 31, 18, 0, 0) })
  assert.equal(evPass.conditions.batteryPassed, true)
  assert.equal(evPass.conditions.coverageValid, true)
  assert.equal(evPass.conditions.mddLt, true)
  assert.equal(evPass.conditions.calmarGe, true)
  assert.equal(evPass.passed, true)
  assert.equal(evPass.status, 'passed')
  assert.deepEqual(evPass.judgements.map((j) => [j.criterion, j.passed]), [['v2_6_forward_track', true], ['v2_unlock_advice', true]])
  assert.equal(getLatestCampaign(dbPass)?.status, 'passed')
  const psPass = dbPass.prepare(`SELECT * FROM panel_state WHERE id = 1`).get() as Record<string, unknown>
  assert.equal(psPass.position_mode, 'advice')
  assert.equal(psPass.executable_layer, 'candidate')
  assert.equal(psPass.forward_status, 'passed')
  assert.equal(psPass.forward_months_done, 24)
  assert.ok(Math.abs((evPass.coverage.candidate.ratio as number) - 453 / 456) < 1e-12)

  // 2) 表现不达标（候选回撤更大）→ failed / baseline_reference + b2_fallback
  const dbFail = seededSetup()
  insertLedger(dbFail, (layer, i) => (layer === 'candidate' ? goodB2(i) : goodCand(i)))
  const evFail = evaluateForwardTrack(dbFail, { calendarDays: fullCal, now: new Date(2028, 11, 31, 18, 0, 0) })
  assert.equal(evFail.status, 'failed')
  assert.equal(evFail.passed, false)
  assert.equal(evFail.conditions.batteryPassed, true)
  assert.equal(evFail.conditions.coverageValid, true)
  assert.deepEqual(evFail.judgements.map((j) => [j.criterion, j.passed]), [['v2_6_forward_track', false], ['v2_unlock_advice', false]])
  const psFail = dbFail.prepare(`SELECT * FROM panel_state WHERE id = 1`).get() as Record<string, unknown>
  assert.equal(psFail.position_mode, 'baseline_reference')
  assert.equal(psFail.executable_layer, 'b2_fallback')
  assert.equal(psFail.forward_status, 'failed')

  // 3) 覆盖缺口：连续 6 个交易日缺口 → invalid
  const dbInv = seededSetup()
  insertLedger(dbInv, (layer, i) => (layer === 'candidate' ? goodCand(i) : goodB2(i)), new Set([100, 101, 102, 103, 104, 105]))
  const evInv = evaluateForwardTrack(dbInv, { calendarDays: fullCal, now: new Date(2028, 11, 31, 18, 0, 0) })
  assert.equal(evInv.conditions.coverageValid, false)
  assert.equal(evInv.status, 'invalid')
  assert.equal(evInv.passed, false)
  assert.equal(getLatestCampaign(dbInv)?.status, 'invalid')
  const psInv = dbInv.prepare(`SELECT * FROM panel_state WHERE id = 1`).get() as Record<string, unknown>
  assert.equal(psInv.position_mode, 'baseline_reference')
  assert.equal(psInv.executable_layer, 'b2_fallback')
  assert.equal(psInv.forward_status, 'invalid')

  // 4) 覆盖率 <95%（缺 25/456=5.5%）→ invalid，即使最长连续缺口 ≤5
  const dbInv2 = seededSetup()
  const many = new Set<number>(Array.from({ length: 25 }, (_, k) => 300 + k * 2)) // 25 天不连续（间隔 1 天）
  insertLedger(dbInv2, (layer, i) => (layer === 'candidate' ? goodCand(i) : goodB2(i)), many)
  const evInv2 = evaluateForwardTrack(dbInv2, { calendarDays: fullCal, now: new Date(2028, 11, 31, 18, 0, 0) })
  assert.ok(evInv2.coverage.candidate.ratio < 0.95)
  assert.equal(evInv2.coverage.candidate.maxGap, 1)
  assert.equal(evInv2.status, 'invalid')

  // 5) 电池未通过（如电池失败）→ 即使账本达标也不得解锁（fail-closed）
  const dbNoBat = seededSetup()
  addBattery(dbNoBat, false, 'bt-v2-in-20261222-000000', '2026-12-22 00:00:00')
  insertLedger(dbNoBat, (layer, i) => (layer === 'candidate' ? goodCand(i) : goodB2(i)))
  const evNoBat = evaluateForwardTrack(dbNoBat, { calendarDays: fullCal, now: new Date(2028, 11, 31, 18, 0, 0) })
  assert.equal(evNoBat.conditions.batteryPassed, false)
  assert.equal(evNoBat.passed, false)
  assert.equal((dbNoBat.prepare(`SELECT position_mode FROM panel_state WHERE id = 1`).get() as { position_mode: string } | undefined)?.position_mode, 'baseline_reference')
})
