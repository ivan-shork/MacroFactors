/**
 * 面板三态（factor-spec-v2 §7 / design-spec §5.1）所需的只读查询：
 * - panel_state（经 refreshPanelState 刷新缓存）
 * - v2 电池五条判定（backtest_judgement）
 * - 样本内 B2 / 候选静态参考月度净值（backtest_result.monthly_return，来自 v2 主电池运行）
 * - 向前纸面跟踪账本（forward_track_meta / daily / decision，只读）
 */
import type Database from 'better-sqlite3'
import type {
  PanelStatePayload,
  V2BatteryView,
  V2CriterionView,
  V2CurvePoint,
  V2DecisionRecord,
  V2ForwardView,
  V2ReferencePoint,
  V2StatusPayload,
} from '../shared/panel-types'
import { ADVICE_DISCLAIMER, RESEARCH_NOTE, V2_CRITERION_LABELS, V2_CRITERION_ORDER } from '../shared/panel-logic'
import { loadPanelState, refreshPanelState } from '../phase2/panel-state'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

export function loadV2Battery(db: Database.Database): V2BatteryView {
  if (!tableExists(db, 'backtest_judgement')) {
    return {
      groupId: null, createdAt: null, found: false, status: 'not_run', passedCount: 0, total: V2_CRITERION_ORDER.length,
      criteria: V2_CRITERION_ORDER.map((c) => ({ criterion: c, label: V2_CRITERION_LABELS[c] ?? c, passed: null, detail: '' })),
      note: null,
    }
  }
  const head = db
    .prepare(`SELECT group_id, passed, detail, created_at FROM backtest_judgement WHERE criterion = 'v2_battery_passed' ORDER BY created_at DESC, group_id DESC LIMIT 1`)
    .get() as { group_id: string; passed: number; detail: string | null; created_at: string } | undefined
  if (!head) {
    return {
      groupId: null, createdAt: null, found: false, status: 'not_run', passedCount: 0, total: V2_CRITERION_ORDER.length,
      criteria: V2_CRITERION_ORDER.map((c) => ({ criterion: c, label: V2_CRITERION_LABELS[c] ?? c, passed: null, detail: '' })),
      note: null,
    }
  }
  const rows = db
    .prepare(`SELECT criterion, passed, detail FROM backtest_judgement WHERE group_id = ? AND criterion LIKE 'v2_%'`)
    .all(head.group_id) as Array<{ criterion: string; passed: number; detail: string | null }>
  const byCrit = new Map(rows.map((r) => [r.criterion, r] as const))
  const criteria: V2CriterionView[] = V2_CRITERION_ORDER.map((c) => {
    const r = byCrit.get(c)
    return {
      criterion: c,
      label: V2_CRITERION_LABELS[c] ?? c,
      passed: r ? r.passed === 1 : null,
      detail: r?.detail ?? '',
    }
  })
  const passedCount = criteria.filter((c) => c.passed === true).length
  const passed = head.passed === 1
  return {
    groupId: head.group_id,
    createdAt: head.created_at,
    found: true,
    status: passed ? 'passed' : 'failed',
    passedCount,
    total: criteria.length,
    criteria,
    note: head.detail,
  }
}

function monthlyNav(db: Database.Database, runId: string): Array<{ month: string; nav: number }> {
  const rows = db
    .prepare(`SELECT period, value FROM backtest_result WHERE run_id = ? AND metric = 'monthly_return' ORDER BY period`)
    .all(runId) as Array<{ period: string; value: number | null }>
  let nav = 1
  const out: Array<{ month: string; nav: number }> = []
  for (const r of rows) {
    if (r.value === null || r.value === undefined || !Number.isFinite(r.value)) continue
    nav *= 1 + r.value
    out.push({ month: r.period, nav })
  }
  return out
}

export function loadV2Reference(db: Database.Database, battery: V2BatteryView): { monthly: V2ReferencePoint[]; windowStart: string | null; windowEnd: string | null } {
  if (!battery.groupId || !tableExists(db, 'backtest_run') || !tableExists(db, 'backtest_result')) {
    return { monthly: [], windowStart: null, windowEnd: null }
  }
  const runs = db
    .prepare(
      `SELECT run_id, strategy, start_date, end_date FROM backtest_run
        WHERE group_id = ? AND segment = 'v2_main' AND variant = 'baseline' AND ts_code = '510300.SH'
          AND strategy IN ('candidate', 'B2')`,
    )
    .all(battery.groupId) as Array<{ run_id: string; strategy: string; start_date: string; end_date: string }>
  if (!runs.length) return { monthly: [], windowStart: null, windowEnd: null }
  const cand = runs.find((r) => r.strategy === 'candidate')
  const b2 = runs.find((r) => r.strategy === 'B2')
  const cNav = cand ? monthlyNav(db, cand.run_id) : []
  const bNav = b2 ? monthlyNav(db, b2.run_id) : []
  const cMap = new Map(cNav.map((p) => [p.month, p.nav] as const))
  const bMap = new Map(bNav.map((p) => [p.month, p.nav] as const))
  const months = Array.from(new Set([...cNav.map((p) => p.month), ...bNav.map((p) => p.month)])).sort()
  const monthly: V2ReferencePoint[] = months.map((m) => ({
    month: m,
    candidate: cMap.has(m) ? (cMap.get(m) as number) : null,
    b2: bMap.has(m) ? (bMap.get(m) as number) : null,
  }))
  const windowStart = runs.find((r) => r.strategy === 'candidate')?.start_date ?? runs[0].start_date
  const windowEnd = runs.find((r) => r.strategy === 'candidate')?.end_date ?? runs[0].end_date
  return { monthly, windowStart, windowEnd }
}

export function loadV2Forward(db: Database.Database, battery: V2BatteryView): V2ForwardView {
  if (!tableExists(db, 'forward_track_meta')) {
    return { campaign: null, monthsDone: 0, curve: [], decisions: [], trackingJudgements: [] }
  }
  const meta = db.prepare(`SELECT * FROM forward_track_meta ORDER BY created_at DESC, campaign_id DESC LIMIT 1`).get() as
    | { campaign_id: string; status: string; start_month: string | null; end_month: string | null; implementation_signoff_at: string | null }
    | undefined
  if (!meta) return { campaign: null, monthsDone: 0, curve: [], decisions: [], trackingJudgements: [] }
  let monthsDone = 0
  if (tableExists(db, 'forward_track_decision')) {
    const c = db
      .prepare(`SELECT COUNT(DISTINCT substr(asof_date, 1, 6)) AS n FROM forward_track_decision WHERE campaign_id = ?`)
      .get(meta.campaign_id) as { n: number }
    monthsDone = Math.max(0, Math.min(24, Number(c?.n ?? 0)))
  }
  const curve: V2CurvePoint[] = []
  if (tableExists(db, 'forward_track_daily')) {
    const rows = db
      .prepare(`SELECT trade_date, layer, nav FROM forward_track_daily WHERE campaign_id = ? ORDER BY trade_date, layer`)
      .all(meta.campaign_id) as Array<{ trade_date: string; layer: string; nav: number | null }>
    let curDate = ''
    let cur: V2CurvePoint | null = null
    for (const r of rows) {
      if (r.nav === null) continue
      if (r.trade_date !== curDate) {
        curDate = r.trade_date
        cur = { date: `${r.trade_date.slice(0, 4)}-${r.trade_date.slice(4, 6)}-${r.trade_date.slice(6, 8)}`, candidate: null, b2: null }
        curve.push(cur)
      }
      if (r.layer === 'candidate') cur!.candidate = r.nav
      else if (r.layer === 'b2') cur!.b2 = r.nav
    }
  }
  const decisions: V2DecisionRecord[] = tableExists(db, 'forward_track_decision')
    ? (db
        .prepare(`SELECT * FROM forward_track_decision WHERE campaign_id = ? ORDER BY asof_date`)
        .all(meta.campaign_id) as Array<Record<string, unknown>>).map((r) => ({
        asofDate: String(r.asof_date),
        sleeveBefore: r.sleeve_before === null ? null : Number(r.sleeve_before),
        sleeveAfter: r.sleeve_after === null ? null : Number(r.sleeve_after),
        overlayState: Number(r.overlay_state) === 1,
        overlayFactor: r.overlay_factor === null ? null : Number(r.overlay_factor),
        heldPosition: r.held_position === null ? null : Number(r.held_position),
        resetCost: r.reset_cost === null ? null : Number(r.reset_cost),
        note: r.note === null ? null : String(r.note),
      }))
    : []
  let trackingJudgements: V2ForwardView['trackingJudgements'] = []
  if (battery.groupId && tableExists(db, 'backtest_judgement')) {
    trackingJudgements = (
      db
        .prepare(`SELECT criterion, passed, detail FROM backtest_judgement WHERE group_id = ? AND segment = 'forward' AND criterion IN ('v2_6_forward_track', 'v2_unlock_advice')`)
        .all(battery.groupId) as Array<{ criterion: string; passed: number; detail: string }>
    ).map((r) => ({ criterion: r.criterion, passed: r.passed === 1, detail: r.detail }))
  }
  return {
    campaign: {
      campaignId: meta.campaign_id,
      status: meta.status,
      startMonth: meta.start_month,
      endMonth: meta.end_month,
      signoffAt: meta.implementation_signoff_at,
      monthsDone,
    },
    monthsDone,
    curve,
    decisions,
    trackingJudgements,
  }
}

export function loadV2Status(db: Database.Database, now: Date = new Date(), opts: { refresh?: boolean } = {}): V2StatusPayload {
  const ps: PanelStatePayload =
    opts.refresh === false
      ? loadPanelState(db, now)
      : (refreshPanelState(db, now) as PanelStatePayload)
  const battery = loadV2Battery(db)
  const reference = loadV2Reference(db, battery)
  const forward = loadV2Forward(db, battery)
  return {
    generatedAt: nowLocal(now),
    panelState: ps,
    battery,
    reference,
    forward,
    adviceDisclaimer: ps.position_mode === 'advice' ? ADVICE_DISCLAIMER : '',
    researchNote: RESEARCH_NOTE,
  }
}
