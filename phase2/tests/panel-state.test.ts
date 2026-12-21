/** panel_state（factor-spec-v2 §7）：五条派生规则 + 单行缓存刷新/读取 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../electron/database'
import { ensurePhase2Schema } from '../ddl'
import { derivePanelState, loadPanelState, refreshPanelState, type BatteryStatus, type ForwardStatus } from '../panel-state'

test('position_mode 五条派生规则（§7.2，冻结查表）', () => {
  const cases: Array<[BatteryStatus, ForwardStatus, string, string]> = [
    ['not_run', 'not_started', 'research', 'candidate'],
    ['not_run', 'running', 'research', 'candidate'],
    ['failed', 'not_started', 'baseline_reference', 'b2_fallback'],
    ['failed', 'running', 'baseline_reference', 'b2_fallback'],
    ['passed', 'not_started', 'baseline_reference', 'candidate'],
    ['passed', 'running', 'baseline_reference', 'candidate'],
    ['passed', 'passed', 'advice', 'candidate'],
    ['passed', 'failed', 'baseline_reference', 'b2_fallback'],
    ['passed', 'invalid', 'baseline_reference', 'b2_fallback'],
  ]
  for (const [batteryStatus, forwardStatus, mode, layer] of cases) {
    const d = derivePanelState({ batteryStatus, forwardStatus })
    assert.equal(d.position_mode, mode, `battery=${batteryStatus} forward=${forwardStatus}`)
    assert.equal(d.executable_layer, layer, `battery=${batteryStatus} forward=${forwardStatus}`)
  }
})

test('refreshPanelState：写单行 id=1 缓存；电池未跑=research；取最新 v2_battery_passed 组；跟踪决策计数（上限 24）', () => {
  const db = openDb(':memory:')
  ensurePhase2Schema(db)
  // 无判定、无跟踪 → research/candidate/not_run/not_started
  let ps = refreshPanelState(db, new Date(2026, 11, 21, 22, 0, 0))
  assert.equal(ps.position_mode, 'research')
  assert.equal(ps.executable_layer, 'candidate')
  assert.equal(ps.battery_status, 'not_run')
  assert.equal(ps.forward_status, 'not_started')
  assert.equal(ps.forward_months_done, 0)
  assert.equal(ps.source_group_id, null)
  assert.equal(ps.source_campaign_id, null)
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM panel_state`).get() as { n: number }).n, 1)

  // 电池未通过 → baseline_reference + b2_fallback
  const insJ = db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, 'main5', 'v2_battery_passed', ?, ?, ?)`,
  )
  insJ.run('bt-v2-in-20261221-220000', 0, '未通过', '2026-12-21 22:00:00')
  ps = refreshPanelState(db, new Date(2026, 11, 21, 22, 1, 0))
  assert.equal(ps.position_mode, 'baseline_reference')
  assert.equal(ps.executable_layer, 'b2_fallback')
  assert.equal(ps.battery_status, 'failed')
  assert.equal(ps.source_group_id, 'bt-v2-in-20261221-220000')

  // 更新的电池通过 → baseline_reference + candidate（跟踪未开始）
  insJ.run('bt-v2-in-20261221-230000', 1, '通过', '2026-12-21 23:00:00')
  ps = refreshPanelState(db, new Date(2026, 11, 21, 23, 1, 0))
  assert.equal(ps.position_mode, 'baseline_reference')
  assert.equal(ps.executable_layer, 'candidate')
  assert.equal(ps.battery_status, 'passed')
  assert.equal(ps.source_group_id, 'bt-v2-in-20261221-230000')

  // 跟踪 running + 决策计数
  db.prepare(
    `INSERT INTO forward_track_meta (campaign_id, spec_version, params_hash, start_month, end_month, implementation_signoff_at, status, created_at, updated_at)
     VALUES ('fwd-v2-2027-01', 'factor-spec-v2', 'h', '2027-01', '2028-12', '2026-12-21 00:00:00', 'running', '2026-12-21 23:05:00', '2026-12-21 23:05:00')`,
  ).run()
  const insD = db.prepare(
    `INSERT INTO forward_track_decision (campaign_id, asof_date, sleeve_before, sleeve_after, overlay_state, overlay_factor, held_position, reset_cost, note)
     VALUES ('fwd-v2-2027-01', ?, 0.5, 0.5, 0, 1, 0.5, 0, NULL)`,
  )
  for (let i = 0; i < 5; i++) insD.run(`2027${String(i + 1).padStart(2, '0')}28`)
  // 同一月份多行只计一个决策月
  insD.run('20270115')
  ps = refreshPanelState(db, new Date(2027, 4, 31, 18, 0, 0))
  assert.equal(ps.position_mode, 'baseline_reference')
  assert.equal(ps.executable_layer, 'candidate')
  assert.equal(ps.forward_status, 'running')
  assert.equal(ps.forward_months_done, 5)
  assert.equal(ps.source_campaign_id, 'fwd-v2-2027-01')

  // 跟踪通过 → advice/candidate
  db.prepare(`UPDATE forward_track_meta SET status = 'passed' WHERE campaign_id = 'fwd-v2-2027-01'`).run()
  ps = refreshPanelState(db, new Date(2028, 11, 31, 18, 0, 0))
  assert.equal(ps.position_mode, 'advice')
  assert.equal(ps.executable_layer, 'candidate')
  assert.equal(ps.forward_status, 'passed')
  assert.equal(loadPanelState(db).position_mode, 'advice')

  // 跟踪失败/无效 → baseline_reference + b2_fallback
  db.prepare(`UPDATE forward_track_meta SET status = 'invalid' WHERE campaign_id = 'fwd-v2-2027-01'`).run()
  ps = refreshPanelState(db, new Date(2028, 11, 31, 18, 1, 0))
  assert.equal(ps.position_mode, 'baseline_reference')
  assert.equal(ps.executable_layer, 'b2_fallback')
  assert.equal(ps.forward_status, 'invalid')

  // 超过 24 个决策月时 forward_months_done 截断为 24
  for (let i = 5; i < 26; i++) {
    const y = 2027 + Math.floor(i / 12)
    const m = (i % 12) + 1
    insD.run(`${y}${String(m).padStart(2, '0')}28`)
  }
  db.prepare(`UPDATE forward_track_meta SET status = 'running' WHERE campaign_id = 'fwd-v2-2027-01'`).run()
  ps = refreshPanelState(db, new Date(2029, 0, 1))
  assert.equal(ps.forward_months_done, 24)
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM panel_state`).get() as { n: number }).n, 1)
})
