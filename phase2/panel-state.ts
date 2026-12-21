/**
 * panel_state（factor-spec-v2 §7）：单行派生缓存表 + 冻结的五条派生规则（§7.2）。
 * 输入：backtest_judgement 的最新 v2_battery_passed 判定、forward_track_meta 的当前 campaign 状态与决策计数。
 * 应用启动 / 判定更新（v2 电池、跟踪期评估）时调用 refreshPanelState 覆盖写入 id=1 一行。
 */
import type Database from 'better-sqlite3'
import { ensurePhase2Schema } from './ddl'

export type PanelPositionMode = 'research' | 'baseline_reference' | 'advice'
export type ExecutableLayer = 'candidate' | 'b2_fallback'
export type BatteryStatus = 'not_run' | 'passed' | 'failed'
export type ForwardStatus = 'not_started' | 'running' | 'passed' | 'failed' | 'invalid'

export interface PanelStateRow {
  position_mode: PanelPositionMode
  executable_layer: ExecutableLayer
  battery_status: BatteryStatus
  forward_status: ForwardStatus
  forward_months_done: number
  source_group_id: string | null
  source_campaign_id: string | null
  updated_at: string
}

export function derivePanelState(input: {
  batteryStatus: BatteryStatus
  forwardStatus: ForwardStatus
}): { position_mode: PanelPositionMode; executable_layer: ExecutableLayer } {
  const { batteryStatus, forwardStatus } = input
  if (batteryStatus === 'not_run') return { position_mode: 'research', executable_layer: 'candidate' }
  if (batteryStatus === 'failed') return { position_mode: 'baseline_reference', executable_layer: 'b2_fallback' }
  // batteryStatus === 'passed'
  if (forwardStatus === 'passed') return { position_mode: 'advice', executable_layer: 'candidate' }
  if (forwardStatus === 'failed' || forwardStatus === 'invalid') {
    return { position_mode: 'baseline_reference', executable_layer: 'b2_fallback' }
  }
  return { position_mode: 'baseline_reference', executable_layer: 'candidate' }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

export interface PanelStateInputs {
  batteryStatus: BatteryStatus
  batteryGroupId: string | null
  campaignId: string | null
  forwardStatus: ForwardStatus
  forwardMonthsDone: number
}

export function readPanelStateInputs(db: Database.Database): PanelStateInputs {
  let batteryStatus: BatteryStatus = 'not_run'
  let batteryGroupId: string | null = null
  if (tableExists(db, 'backtest_judgement')) {
    const row = db
      .prepare(
        `SELECT group_id, passed FROM backtest_judgement
          WHERE criterion = 'v2_battery_passed'
          ORDER BY created_at DESC, group_id DESC LIMIT 1`,
      )
      .get() as { group_id: string; passed: number } | undefined
    if (row) {
      batteryStatus = row.passed === 1 ? 'passed' : 'failed'
      batteryGroupId = row.group_id
    }
  }
  let campaignId: string | null = null
  let forwardStatus: ForwardStatus = 'not_started'
  let forwardMonthsDone = 0
  if (tableExists(db, 'forward_track_meta')) {
    const meta = db
      .prepare(`SELECT campaign_id, status FROM forward_track_meta ORDER BY created_at DESC, campaign_id DESC LIMIT 1`)
      .get() as { campaign_id: string; status: string } | undefined
    if (meta) {
      campaignId = meta.campaign_id
      const st = meta.status
      forwardStatus =
        st === 'running' || st === 'passed' || st === 'failed' || st === 'invalid'
          ? st
          : st === 'fallback'
            ? 'failed'
            : 'not_started'
      if (tableExists(db, 'forward_track_decision')) {
        const cnt = db
          .prepare(`SELECT COUNT(DISTINCT substr(asof_date, 1, 6)) AS n FROM forward_track_decision WHERE campaign_id = ?`)
          .get(meta.campaign_id) as { n: number } | undefined
        forwardMonthsDone = Math.max(0, Math.min(24, Number(cnt?.n ?? 0)))
      }
    }
  }
  return { batteryStatus, batteryGroupId, campaignId, forwardStatus, forwardMonthsDone }
}

/** 从判定与跟踪账本派生 panel_state 并覆盖写入单行缓存（id=1） */
export function refreshPanelState(db: Database.Database, now: Date = new Date()): PanelStateRow {
  ensurePhase2Schema(db)
  const inp = readPanelStateInputs(db)
  const { position_mode, executable_layer } = derivePanelState({
    batteryStatus: inp.batteryStatus,
    forwardStatus: inp.forwardStatus,
  })
  const row: PanelStateRow = {
    position_mode,
    executable_layer,
    battery_status: inp.batteryStatus,
    forward_status: inp.forwardStatus,
    forward_months_done: inp.forwardMonthsDone,
    source_group_id: inp.batteryGroupId,
    source_campaign_id: inp.campaignId,
    updated_at: nowLocal(now),
  }
  db.prepare(
    `INSERT INTO panel_state (id, position_mode, executable_layer, battery_status, forward_status, forward_months_done, source_group_id, source_campaign_id, updated_at)
     VALUES (1, @position_mode, @executable_layer, @battery_status, @forward_status, @forward_months_done, @source_group_id, @source_campaign_id, @updated_at)
     ON CONFLICT(id) DO UPDATE SET
       position_mode = excluded.position_mode, executable_layer = excluded.executable_layer,
       battery_status = excluded.battery_status, forward_status = excluded.forward_status,
       forward_months_done = excluded.forward_months_done, source_group_id = excluded.source_group_id,
       source_campaign_id = excluded.source_campaign_id, updated_at = excluded.updated_at`,
  ).run(row)
  return row
}

/** 读缓存行；表/行不存在时现场派生（不写库） */
export function loadPanelState(db: Database.Database, now: Date = new Date()): PanelStateRow {
  if (tableExists(db, 'panel_state')) {
    const row = db
      .prepare(
        `SELECT position_mode, executable_layer, battery_status, forward_status, forward_months_done, source_group_id, source_campaign_id, updated_at
           FROM panel_state WHERE id = 1`,
      )
      .get() as PanelStateRow | undefined
    if (row) return row
  }
  const inp = readPanelStateInputs(db)
  const d = derivePanelState({ batteryStatus: inp.batteryStatus, forwardStatus: inp.forwardStatus })
  return {
    ...d,
    battery_status: inp.batteryStatus,
    forward_status: inp.forwardStatus,
    forward_months_done: inp.forwardMonthsDone,
    source_group_id: inp.batteryGroupId,
    source_campaign_id: inp.campaignId,
    updated_at: nowLocal(now),
  }
}
