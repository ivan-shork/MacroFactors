/** 三态面板 IPC 数据层（electron/v2-status）：panel_state、电池判定、静态参考曲线、纸面跟踪账本 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../electron/database'
import { ensurePhase2Schema } from '../ddl'
import { loadV2Battery, loadV2Forward, loadV2Reference, loadV2Status } from '../../electron/v2-status'

function setup() {
  const db = openDb(':memory:')
  ensurePhase2Schema(db)
  return db
}

test('无数据：缺省 research；电池未运行（五条占位）；无参考曲线与跟踪记录', () => {
  const db = setup()
  const st = loadV2Status(db, new Date(2026, 11, 21, 23, 0, 0))
  assert.equal(st.panelState.position_mode, 'research')
  assert.equal(st.panelState.executable_layer, 'candidate')
  assert.equal(st.panelState.battery_status, 'not_run')
  assert.equal(st.panelState.forward_status, 'not_started')
  assert.equal(st.battery.found, false)
  assert.equal(st.battery.status, 'not_run')
  assert.equal(st.battery.criteria.length, 5)
  assert.ok(st.battery.criteria.every((c) => c.passed === null && c.label.length > 0))
  assert.deepEqual(st.reference.monthly, [])
  assert.equal(st.forward.campaign, null)
  assert.equal(st.adviceDisclaimer, '')
  assert.ok(st.researchNote.includes('综合分'))
})

test('电池通过 + 无跟踪：baseline_reference / candidate；静态参考曲线由 backtest_result 月度收益累乘', () => {
  const db = setup()
  const group = 'bt-v2-in-20261221-220853'
  const insJ = db.prepare(
    `INSERT INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, ?, ?, ?, ?, '2026-12-21 22:08:53')`,
  )
  const crits: Array<[string, number, string]> = [
    ['v2_1_mdd_lt_B2_and_B1', 1, '候选最大回撤 18.31%；B2 19.49%；B1 40.15%'],
    ['v2_2_calmar_gt_B2', 1, '候选 Calmar 0.190；B2 0.185（要求候选严格高于 B2）'],
    ['v2_3_sensitivity_robust', 1, '敏感性 10 项中不满足的有 0 项（最多允许 1 项）：无'],
    ['v2_4_bootstrap', 1, '年化差（候选−B2）90% CI [−0.93pp, +0.73pp]，要求下界 ≥ −1.00pp：满足'],
    ['v2_5_ticker_switch', 1, '510050.SH：满足；510880.SH：满足'],
    ['v2_battery_passed', 1, 'v2 电池五条判定全部满足：通过。'],
  ]
  for (const [c, p, d] of crits) insJ.run(group, 'main5', c, p, d)
  const insRun = db.prepare(
    `INSERT INTO backtest_run (run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, decision_start, spec_version, params_hash, is_in_sample, params_json, created_at)
     VALUES (?, ?, 'v2_main', 'baseline', ?, '510300.SH', '20160301', '20231229', NULL, 'factor-spec-v2', 'ph', 1, '{}', '2026-12-21 22:08:53')`,
  )
  insRun.run('r-cand', group, 'candidate')
  insRun.run('r-b2', group, 'B2')
  const insRes = db.prepare(`INSERT INTO backtest_result (run_id, metric, period, value) VALUES (?, 'monthly_return', ?, ?)`)
  insRes.run('r-cand', '2016-03', 0.06)
  insRes.run('r-cand', '2016-04', -0.01)
  insRes.run('r-b2', '2016-03', 0.05)
  insRes.run('r-b2', '2016-04', -0.02)

  const st = loadV2Status(db, new Date(2026, 11, 21, 23, 0, 0))
  assert.equal(st.battery.found, true)
  assert.equal(st.battery.status, 'passed')
  assert.equal(st.battery.passedCount, 5)
  assert.equal(st.battery.total, 5)
  assert.equal(st.battery.criteria.find((c) => c.criterion === 'v2_1_mdd_lt_B2_and_B1')?.detail.includes('18.31%'), true)
  assert.equal(st.battery.note, 'v2 电池五条判定全部满足：通过。')
  // panel_state：passed + not_started → baseline_reference / candidate
  assert.equal(st.panelState.position_mode, 'baseline_reference')
  assert.equal(st.panelState.executable_layer, 'candidate')
  assert.equal(st.panelState.source_group_id, group)
  assert.equal(st.panelState.forward_months_done, 0)
  assert.equal(st.adviceDisclaimer, '')
  // 静态参考曲线（月度累乘）
  assert.equal(st.reference.windowStart, '20160301')
  assert.equal(st.reference.windowEnd, '20231229')
  assert.equal(st.reference.monthly.length, 2)
  assert.ok(Math.abs((st.reference.monthly[0].b2 as number) - 1.05) < 1e-12)
  assert.ok(Math.abs((st.reference.monthly[1].b2 as number) - 1.05 * 0.98) < 1e-12)
  assert.ok(Math.abs((st.reference.monthly[0].candidate as number) - 1.06) < 1e-12)
  assert.ok(Math.abs((st.reference.monthly[1].candidate as number) - 1.06 * 0.99) < 1e-12)
})

test('纸面跟踪进行中、达标解锁（advice）与最新电池失败回退（b2_fallback）', () => {
  const db = setup()
  const group = 'bt-v2-in-20261221-220853'
  const insJ = db.prepare(
    `INSERT INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  )
  for (const c of ['v2_1_mdd_lt_B2_and_B1', 'v2_2_calmar_gt_B2', 'v2_3_sensitivity_robust', 'v2_4_bootstrap', 'v2_5_ticker_switch', 'v2_battery_passed']) {
    insJ.run(group, 'main5', c, 1, `${c} 通过`, '2026-12-21 22:08:53')
  }
  db.prepare(
    `INSERT INTO forward_track_meta (campaign_id, spec_version, params_hash, start_month, end_month, implementation_signoff_at, status, created_at, updated_at)
     VALUES ('fwd-v2-2027-01', 'factor-spec-v2', 'ph', '2027-01', '2028-12', '2026-12-21 00:00:00', 'running', '2026-12-21 23:00:00', '2026-12-21 23:00:00')`,
  ).run()
  const insD = db.prepare(
    `INSERT INTO forward_track_decision (campaign_id, asof_date, sleeve_before, sleeve_after, overlay_state, overlay_factor, held_position, reset_cost, note)
     VALUES ('fwd-v2-2027-01', ?, 0.51, 0.5, ?, ?, ?, 0.00012, NULL)`,
  )
  insD.run('20270129', 0, 1, 0.5)
  insD.run('20270226', 1, 0.8, 0.4)
  const insDay = db.prepare(
    `INSERT INTO forward_track_daily (campaign_id, trade_date, layer, held_weight, asset_ret, cash_ret, cost, nav, data_gap) VALUES ('fwd-v2-2027-01', ?, ?, ?, 0.01, 0.0001, 0.0005, ?, 0)`,
  )
  insDay.run('20270104', 'candidate', 0.5, 1.0001)
  insDay.run('20270104', 'b2', 0.5, 1.0002)
  insDay.run('20270105', 'candidate', 0.5, 1.0009)
  insDay.run('20270105', 'b2', 0.5, 1.0011)

  const st = loadV2Status(db, new Date(2027, 1, 26, 18, 0, 0))
  assert.equal(st.panelState.position_mode, 'baseline_reference')
  assert.equal(st.panelState.executable_layer, 'candidate')
  assert.equal(st.panelState.forward_status, 'running')
  assert.equal(st.panelState.forward_months_done, 2)
  assert.equal(st.forward.campaign?.campaignId, 'fwd-v2-2027-01')
  assert.equal(st.forward.curve.length, 2)
  assert.equal(st.forward.curve[0].candidate, 1.0001)
  assert.equal(st.forward.curve[1].b2, 1.0011)
  assert.equal(st.forward.decisions.length, 2)
  assert.equal(st.forward.decisions[1].overlayState, true)
  assert.equal(st.forward.decisions[1].heldPosition, 0.4)
  assert.equal(st.adviceDisclaimer, '')

  // 跟踪达标 → advice + 永久免责声明
  db.prepare(`UPDATE forward_track_meta SET status = 'passed' WHERE campaign_id = 'fwd-v2-2027-01'`).run()
  insJ.run(group, 'forward', 'v2_6_forward_track', 1, '跟踪期通过', '2028-12-31 18:00:00')
  insJ.run(group, 'forward', 'v2_unlock_advice', 1, '解锁', '2028-12-31 18:00:00')
  const adv = loadV2Status(db, new Date(2028, 11, 31, 18, 0, 0))
  assert.equal(adv.panelState.position_mode, 'advice')
  assert.equal(adv.panelState.executable_layer, 'candidate')
  assert.equal(adv.panelState.forward_status, 'passed')
  assert.ok(adv.adviceDisclaimer.includes('24 个月纸面跟踪'))
  assert.equal(adv.forward.trackingJudgements.length, 2)
  assert.equal(adv.forward.trackingJudgements[1].passed, true)

  // 更新的电池未通过 → baseline_reference / b2_fallback，免责声明撤回
  insJ.run('bt-v2-in-20261222-100000', 'main5', 'v2_battery_passed', 0, '未通过', '2026-12-22 10:00:00')
  insJ.run('bt-v2-in-20261222-100000', 'main5', 'v2_1_mdd_lt_B2_and_B1', 0, '未通过', '2026-12-22 10:00:00')
  const fail = loadV2Status(db, new Date(2028, 11, 31, 18, 1, 0))
  assert.equal(fail.panelState.position_mode, 'baseline_reference')
  assert.equal(fail.panelState.executable_layer, 'b2_fallback')
  assert.equal(fail.battery.status, 'failed')
  assert.equal(fail.battery.passedCount, 0)
  assert.equal(fail.adviceDisclaimer, '')
})

test('分拆查询：loadV2Battery / loadV2Reference / loadV2Forward 在空库上安全返回', () => {
  const db = setup()
  const b = loadV2Battery(db)
  assert.equal(b.status, 'not_run')
  assert.deepEqual(loadV2Reference(db, b).monthly, [])
  assert.equal(loadV2Forward(db, b).campaign, null)
})
