/**
 * factor-spec-v2 §5 向前纸面跟踪账本（24 个月，只追加、缺日不插值、修订不重写历史）：
 * - forward_track_meta：每个 campaign 一行（签核后才激活；未激活时表为空，panel_state.forward_status=not_started）；
 * - forward_track_daily：每交易日每层一行（layer = candidate / b2）；
 * - forward_track_decision：每月末决策日一行（sleeve 恢复前后、叠加状态、次日生效权重、恢复成本）。
 *
 * 纪律：
 * - 起点 = 签核日之后第一个完整日历月（该月第一个交易日严格晚于签核日），共 24 个月度决策；
 * - 只追加：已写入的 (campaign_id, trade_date, layer) 永不更新/覆盖（修订不重写历史）；
 * - 缺日不插值：交易日缺数据（资产或现金腿不可用）时 nav 沿用前值、data_gap=1，计入覆盖率缺口；
 * - 覆盖率解锁门槛：两层各 ≥95% 交易日有记录且无 >5 个连续交易日缺口；否则 status=invalid；
 * - 期末解锁（§5.3）：电池通过 + 跟踪期候选 MDD < 同窗 B2 + 候选 Calmar ≥ 同窗 B2 + 覆盖率达标。
 * 定时任务（electron/forward-scheduler.ts）与小节 CLI 调用 appendForwardTracking；本文件不依赖 Electron。
 */
import type Database from 'better-sqlite3'
import { ensurePhase2Schema } from './ddl'
import { lastLE } from './calendar'
import { loadInputs } from './panel'
import { loadFundData, MAIN_ETF, type FundData } from './etf'
import { dataFor, makeModel } from './backtest-suite'
import { buildV2Path, computeOverlayV2, monthEndFlagsForDays, v2BaselineParams, v2OverlayParams, v2ParamsHash, V2_TRACK_MONTHS, type V2Params } from './v2-spec'
import { refreshPanelState, readPanelStateInputs } from './panel-state'

export type TrackLayer = 'candidate' | 'b2'
export type ForwardMetaStatus = 'running' | 'passed' | 'failed' | 'invalid' | 'fallback'

export interface ForwardTrackMeta {
  campaign_id: string
  spec_version: string
  params_hash: string
  start_month: string | null
  end_month: string | null
  implementation_signoff_at: string | null
  status: ForwardMetaStatus
  created_at: string
  updated_at: string
}

export interface ForwardMarketData {
  /** SSE 交易日历（升序，含未来日期） */
  calendarDays: string[]
  /** 模型交易日（升序，截止 latestDataDate） */
  days: string[]
  assetRet: number[]
  cash: number[]
  assetOk: boolean[]
  cashOk: boolean[]
  overlayState: Record<string, boolean>
  latestDataDate: string | null
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function compactDate(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
}

function normCompactDate(s: string): string {
  return s.replace(/[-/]/g, '').slice(0, 8)
}

export function nextMonth(ym: string): string {
  const y = Number(ym.slice(0, 4))
  const m = Number(ym.slice(5, 7))
  return m === 12 ? `${y + 1}-01` : `${y}-${pad2(m + 1)}`
}

export function addMonths(ym: string, delta: number): string {
  const y = Number(ym.slice(0, 4))
  const m = Number(ym.slice(5, 7))
  const total = y * 12 + (m - 1) + delta
  return `${Math.floor(total / 12)}-${pad2((total % 12) + 1)}`
}

export function firstTradingDayOfMonth(calendarDays: string[], ym: string): string | null {
  const target = ym.replace('-', '')
  for (const d of calendarDays) {
    if (d.length < 6) continue
    if (d.slice(0, 6) === target) return d
    if (d.slice(0, 6) > target) break
  }
  return null
}

/** 起点规则（§5.1）：签核日之后第一个完整日历月（该月第一个交易日严格晚于签核日） */
export function computeTrackingStartMonth(calendarDays: string[], signoffAt: string): string {
  const compact = normCompactDate(signoffAt)
  const cand = `${compact.slice(0, 4)}-${compact.slice(4, 6)}`
  const first = firstTradingDayOfMonth(calendarDays, cand)
  if (first && first > compact) return cand
  return nextMonth(cand)
}

/** 某 campaign 的交易日序列（SSE 开市日，按月份范围 [startMonth, endMonth]） */
export function campaignTradingDays(calendarDays: string[], startMonth: string, endMonth: string): string[] {
  const from = startMonth.replace('-', '')
  const to = endMonth.replace('-', '')
  return calendarDays.filter((d) => {
    const ym = d.slice(0, 6)
    return ym >= from && ym <= to
  })
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

export function getLatestCampaign(db: Database.Database): ForwardTrackMeta | null {
  if (!tableExists(db, 'forward_track_meta')) return null
  const row = db
    .prepare(`SELECT * FROM forward_track_meta ORDER BY created_at DESC, campaign_id DESC LIMIT 1`)
    .get() as ForwardTrackMeta | undefined
  return row ?? null
}

/** 从数据库构建当前可用的市场数据（只读）。未来用于 2027 起的跟踪期。 */
export function buildForwardMarketData(
  db: Database.Database,
  tsCode: string = MAIN_ETF,
  params: V2Params = v2BaselineParams(tsCode),
  today: Date = new Date(),
): ForwardMarketData {
  const full = loadInputs(db)
  const fund: FundData = loadFundData(db)
  const calendarDays = full.days
  const todayCompact = compactDate(today)
  const daily = fund.daily[tsCode]
  const listDate = fund.listDates[tsCode] ?? '99999999'
  const indexDates = Object.keys(full.indexClose).sort()
  let maxData: string | null = null
  if (daily && daily.dates.length) {
    // 已上市：以 fund_daily 最新日期为准（跟踪期标的自 2005/2012 上市）
    for (let i = daily.dates.length - 1; i >= 0; i--) {
      if (daily.dates[i] <= todayCompact) {
        maxData = daily.dates[i]
        break
      }
    }
  }
  if (!maxData && indexDates.length) {
    for (let i = indexDates.length - 1; i >= 0; i--) {
      if (indexDates[i] <= todayCompact) {
        maxData = indexDates[i]
        break
      }
    }
  }
  if (!maxData) {
    return {
      calendarDays, days: [], assetRet: [], cash: [], assetOk: [], cashOk: [], overlayState: {}, latestDataDate: null,
    }
  }
  const model = makeModel(db, full, maxData, fund)
  const days = model.inputs.days
  const data = dataFor(model, tsCode, params.prelisting_div)
  const overlayState = computeOverlayV2(days, model.inputs.indexClose, v2OverlayParams(params))

  const closeIdx = new Map<string, number>()
  if (daily) daily.dates.forEach((d, i) => closeIdx.set(d, i))
  const adj = fund.adj[tsCode]
  const adjIdx = new Map<string, number>()
  if (adj) adj.dates.forEach((d, i) => adjIdx.set(d, i))

  const assetOk = new Array<boolean>(days.length).fill(false)
  const cashOk = new Array<boolean>(days.length).fill(false)
  for (let k = 1; k < days.length; k++) {
    const p = days[k - 1]
    const d = days[k]
    if (d >= listDate) {
      const ip = closeIdx.get(p)
      const id = closeIdx.get(d)
      const ap = adjIdx.get(p)
      const ad = adjIdx.get(d)
      const ok =
        ip !== undefined && id !== undefined && ap !== undefined && ad !== undefined &&
        (daily?.close[ip] ?? 0) > 0 && (daily?.close[id] ?? 0) > 0 &&
        (adj?.adj[ap] ?? 0) > 0 && (adj?.adj[ad] ?? 0) > 0
      assetOk[k] = ok
    } else {
      const ic = full.indexClose[d]
      const pc = full.indexClose[p]
      assetOk[k] = ic !== undefined && pc !== undefined && ic > 0 && pc > 0
    }
    const bi = lastLE(full.bondDates, p)
    const y = bi >= 0 ? full.bondY1y[bi] : null
    cashOk[k] = y !== null && y !== undefined && Number.isFinite(y)
  }
  return {
    calendarDays,
    days,
    assetRet: data.asset.ret,
    cash: model.cash,
    assetOk,
    cashOk,
    overlayState,
    latestDataDate: days.length ? days[days.length - 1] : null,
  }
}

/** 激活跟踪期（需电池已通过；§5.1 / §7.2）。签核日由主人验证后通过 CLI 填入。 */
export function activateForwardTrack(
  db: Database.Database,
  opts: { signoffAt: string; startMonth?: string; now?: Date; calendarDays?: string[] },
): ForwardTrackMeta {
  ensurePhase2Schema(db)
  const now = opts.now ?? new Date()
  const existing = getLatestCampaign(db)
  if (existing) {
    throw new Error(`已有跟踪 campaign ${existing.campaign_id}（status=${existing.status}），不得覆盖历史；重开须主人裁决新 campaign（v3）并时钟归零`)
  }
  const battery = readPanelStateInputs(db)
  if (battery.batteryStatus !== 'passed') {
    throw new Error(`跟踪期不启动：v2 电池状态为 ${battery.batteryStatus}（§7.2：电池未通过/未跑时不启动向前跟踪）`)
  }
  const calendarDays =
    opts.calendarDays ??
    (db.prepare(`SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 ORDER BY cal_date`).all() as Array<{ cal_date: string }>).map(
      (r) => String(r.cal_date),
    )
  const signoff = opts.signoffAt.trim()
  if (!/^\d{4}[-]?\d{2}[-]?\d{2}/.test(signoff)) throw new Error(`签核时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss，收到 ${signoff}`)
  const signoffAt = signoff.includes(' ') || signoff.includes('T') ? signoff.replace('T', ' ') : `${signoff} 00:00:00`
  const startMonth = opts.startMonth ?? computeTrackingStartMonth(calendarDays, signoffAt)
  if (!/^\d{4}-\d{2}$/.test(startMonth)) throw new Error(`start_month 应为 YYYY-MM，收到 ${startMonth}`)
  const endMonth = addMonths(startMonth, V2_TRACK_MONTHS - 1)
  const params = v2BaselineParams(MAIN_ETF)
  const at = nowLocal(now)
  const meta: ForwardTrackMeta = {
    campaign_id: `fwd-v2-${startMonth}`,
    spec_version: 'factor-spec-v2',
    params_hash: v2ParamsHash(params),
    start_month: startMonth,
    end_month: endMonth,
    implementation_signoff_at: signoffAt,
    status: 'running',
    created_at: at,
    updated_at: at,
  }
  db.prepare(
    `INSERT INTO forward_track_meta (campaign_id, spec_version, params_hash, start_month, end_month, implementation_signoff_at, status, created_at, updated_at)
     VALUES (@campaign_id, @spec_version, @params_hash, @start_month, @end_month, @implementation_signoff_at, @status, @created_at, @updated_at)`,
  ).run(meta)
  refreshPanelState(db, now)
  return meta
}

// ---------------------------------------------------------------------------
// 账本追加（只追加；缺日 nav 沿用前值 + data_gap=1）
// ---------------------------------------------------------------------------
export interface AppendOptions {
  market?: ForwardMarketData
  now?: Date
  asOf?: string
  dryRun?: boolean
}

export interface AppendResult {
  campaignId: string | null
  appendedDays: number
  gapDays: number
  decisionsAdded: number
  monthsDone: number
  status: string | null
  message: string
}

interface B2LedgerDay {
  date: string
  heldWeight: number
  wDrift: number
  port: number
  assetRet: number
  cashRet: number
  cost: number
  available: boolean
  monthEndReset: boolean
}

function buildB2LedgerPath(
  days: string[],
  assetRet: number[],
  cash: number[],
  skipDay: boolean[],
  monthEnd: boolean[],
  startIdx: number,
  endIdx: number,
  costRate: number,
  target = 0.5,
): B2LedgerDay[] {
  const N = Math.max(0, endIdx - startIdx + 1)
  const out: B2LedgerDay[] = []
  let w = target
  for (let j = 0; j < N; j++) {
    const k = startIdx + j
    const d = days[k]
    const skip = skipDay[k]
    const isME = monthEnd[k] ?? false
    if (skip) {
      out.push({ date: d, heldWeight: w, wDrift: w, port: 0, assetRet: 0, cashRet: 0, cost: 0, available: false, monthEndReset: isME })
      if (isME) w = target
      continue
    }
    const rA = Number.isFinite(assetRet[k]) ? assetRet[k] : 0
    const rC = Number.isFinite(cash[k]) ? cash[k] : 0
    const port = w * rA + (1 - w) * rC
    const denom = 1 + port
    const wDrift = Math.abs(denom) > 1e-15 ? (w * (1 + rA)) / denom : w
    const initialCost = j === 0 ? target * costRate : 0
    const resetCost = isME ? Math.abs(target - wDrift) * costRate : 0
    out.push({
      date: d,
      heldWeight: wDrift,
      wDrift,
      port,
      assetRet: rA,
      cashRet: rC,
      cost: initialCost + resetCost,
      available: true,
      monthEndReset: isME,
    })
    w = isME ? target : wDrift
  }
  return out
}

/** 读取已有账本（只读）；只追加语义由写入时 INSERT OR IGNORE + 跳过已存在日期保证 */
export function appendForwardTracking(db: Database.Database, opts: AppendOptions = {}): AppendResult {
  ensurePhase2Schema(db)
  const now = opts.now ?? new Date()
  const meta = getLatestCampaign(db)
  if (!meta) return { campaignId: null, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: 0, status: null, message: '尚未激活跟踪 campaign（签核后由主人确认再填 implementation_signoff_at）' }
  if (meta.status !== 'running') {
    return { campaignId: meta.campaign_id, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: 0, status: meta.status, message: `campaign 状态为 ${meta.status}，不再追加` }
  }
  if (!meta.start_month || !meta.end_month) return { campaignId: meta.campaign_id, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: 0, status: meta.status, message: 'campaign 缺少 start_month/end_month，未激活' }
  const params = v2BaselineParams(MAIN_ETF)
  if (v2ParamsHash(params) !== meta.params_hash) {
    throw new Error(`params_hash 不一致（meta ${meta.params_hash} vs 当前冻结 ${v2ParamsHash(params)}）：跟踪期不得改参（须 v3 新 campaign）`)
  }
  const market = opts.market ?? buildForwardMarketData(db, params.asset, params, now)
  const tradingDays = campaignTradingDays(market.calendarDays, meta.start_month, meta.end_month)
  const latest = market.latestDataDate
  const cutoffRaw = opts.asOf ? normCompactDate(opts.asOf) : latest
  const cutoff = cutoffRaw && latest ? (cutoffRaw < latest ? cutoffRaw : latest) : latest
  if (!cutoff) return { campaignId: meta.campaign_id, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: countDecisions(db, meta.campaign_id), status: meta.status, message: '没有可用的市场数据' }

  const idxOf = new Map<string, number>()
  market.days.forEach((d, i) => idxOf.set(d, i))
  const windowDays = tradingDays.filter((d) => d <= cutoff)
  if (!windowDays.length) return { campaignId: meta.campaign_id, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: countDecisions(db, meta.campaign_id), status: meta.status, message: `cutoff ${cutoff} 早于跟踪起点 ${meta.start_month}` }
  const startIdx = idxOf.get(windowDays[0])
  const endIdx = idxOf.get(windowDays[windowDays.length - 1])
  if (startIdx === undefined || endIdx === undefined) {
    return { campaignId: meta.campaign_id, appendedDays: 0, gapDays: 0, decisionsAdded: 0, monthsDone: countDecisions(db, meta.campaign_id), status: meta.status, message: '跟踪起点交易日尚无数据' }
  }

  const skipDay = new Array<boolean>(market.days.length).fill(false)
  for (let k = startIdx; k <= endIdx; k++) skipDay[k] = !(market.assetOk[k] && market.cashOk[k])
  const monthEnd = monthEndFlagsForDays(market.days, market.calendarDays)
  const candPath = buildV2Path(market.days, market.assetRet, market.cash, market.overlayState, startIdx, endIdx, params, { monthEnd, skipDay })
  const b2Path = buildB2LedgerPath(market.days, market.assetRet, market.cash, skipDay, monthEnd, startIdx, endIdx, params.cost_rate, params.sleeve_target)

  const existingDaily = new Map<string, { candNav: number | null; b2Nav: number | null; candWeight: number | null; b2Weight: number | null }>()
  for (const r of db
    .prepare(`SELECT trade_date, layer, held_weight, nav FROM forward_track_daily WHERE campaign_id = ? ORDER BY trade_date`)
    .all(meta.campaign_id) as Array<{ trade_date: string; layer: string; held_weight: number | null; nav: number | null }>) {
    const cur = existingDaily.get(r.trade_date) ?? { candNav: null, b2Nav: null, candWeight: null, b2Weight: null }
    if (r.layer === 'candidate') {
      cur.candNav = r.nav
      cur.candWeight = r.held_weight
    } else if (r.layer === 'b2') {
      cur.b2Nav = r.nav
      cur.b2Weight = r.held_weight
    }
    existingDaily.set(r.trade_date, cur)
  }
  const existingDecisions = new Set(
    (db.prepare(`SELECT asof_date FROM forward_track_decision WHERE campaign_id = ?`).all(meta.campaign_id) as Array<{ asof_date: string }>).map((r) => r.asof_date),
  )
  const insDaily = db.prepare(
    `INSERT OR IGNORE INTO forward_track_daily (campaign_id, trade_date, layer, held_weight, asset_ret, cash_ret, cost, nav, data_gap)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insDecision = db.prepare(
    `INSERT OR IGNORE INTO forward_track_decision (campaign_id, asof_date, sleeve_before, sleeve_after, overlay_state, overlay_factor, held_position, reset_cost, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  let appendedDays = 0
  let gapDays = 0
  let decisionsAdded = 0
  let navCand = 1
  let navB2 = 1
  let prevCandWeight = 0
  let prevB2Weight = 0.5
  let anyNew = false
  const monthEndSet = new Map<string, boolean>()
  market.days.forEach((d, k) => monthEndSet.set(d, Boolean(monthEnd[k])))

  for (let j = 0; j < candPath.days.length; j++) {
    const cd = candPath.days[j]
    const bd = b2Path[j]
    const d = cd.date
    const ex = existingDaily.get(d)
    if (ex && (ex.candNav !== null || ex.b2Nav !== null)) {
      if (ex.candNav !== null) {
        navCand = ex.candNav
        prevCandWeight = ex.candWeight ?? prevCandWeight
      }
      if (ex.b2Nav !== null) {
        navB2 = ex.b2Nav
        prevB2Weight = ex.b2Weight ?? prevB2Weight
      }
      continue
    }
    // 首次遇到尚未写入的日期（之后均为新日期）；若已有更晚的记录（理论上不会发生），仍按只追加跳过
    if (existingDaily.size > 0 && !anyNew) {
      const existingDates = Array.from(existingDaily.keys())
      const lastExisting = existingDates.reduce((a, b) => (a > b ? a : b), '')
      if (d <= lastExisting) continue
    }
    anyNew = true
    if (!cd.available) {
      const wC = prevCandWeight || (existingDaily.get(d)?.candWeight ?? 0)
      const wB = prevB2Weight
      if (!opts.dryRun) {
        insDaily.run(meta.campaign_id, d, 'candidate', wC, null, null, 0, navCand, 1)
        insDaily.run(meta.campaign_id, d, 'b2', wB, null, null, 0, navB2, 1)
      }
      appendedDays++
      gapDays++
    } else {
      const costC = Math.abs(cd.heldWeight - prevCandWeight) * params.cost_rate
      navCand = navCand * (1 - costC) * (1 + cd.portfolioRet)
      const b2Factor = (1 + bd.port) * (1 - bd.cost)
      navB2 = navB2 * b2Factor
      if (!opts.dryRun) {
        insDaily.run(meta.campaign_id, d, 'candidate', cd.heldWeight, cd.assetRet, cd.cashRet, costC, navCand, 0)
        insDaily.run(meta.campaign_id, d, 'b2', bd.heldWeight, bd.assetRet, bd.cashRet, bd.cost, navB2, 0)
      }
      appendedDays++
      prevCandWeight = cd.heldWeight
      prevB2Weight = bd.heldWeight
    }
    // 月末决策记录
    const isME = monthEndSet.get(d) === true
    if (isME && !existingDecisions.has(d)) {
      const sleeveBefore = cd.sleeveDrift
      const sleeveAfter = params.sleeve_target
      const ovClose = Boolean(market.overlayState[d])
      const nextIdx = (idxOf.get(d) ?? startIdx) + 1
      let heldPos: number
      if (nextIdx <= endIdx) {
        // 次日权重已在路径中（滞后 k−2 / k−1）
        heldPos = candPath.days[j + 1]?.heldWeight ?? sleeveAfter * (ovClose ? params.overlay_factor : 1)
      } else {
        const refIdx = nextIdx - (params.execution === 'open' ? 1 : 2)
        const ovNext = refIdx >= 0 && Boolean(market.overlayState[market.days[refIdx]])
        heldPos = sleeveAfter * (ovNext ? params.overlay_factor : 1)
      }
      const resetCost = Math.abs(params.sleeve_target - sleeveBefore) * params.cost_rate
      if (!opts.dryRun) {
        insDecision.run(
          meta.campaign_id, d, sleeveBefore, sleeveAfter, ovClose ? 1 : 0, ovClose ? params.overlay_factor : 1,
          heldPos, resetCost, cd.available ? null : '数据缺失日：沿用前值（不插值）',
        )
      }
      existingDecisions.add(d)
      decisionsAdded++
    }
  }
  if (appendedDays > 0 && !opts.dryRun) {
    db.prepare(`UPDATE forward_track_meta SET updated_at = ? WHERE campaign_id = ?`).run(nowLocal(now), meta.campaign_id)
    refreshPanelState(db, now)
  }
  return {
    campaignId: meta.campaign_id,
    appendedDays,
    gapDays,
    decisionsAdded,
    monthsDone: countDecisions(db, meta.campaign_id),
    status: meta.status,
    message: appendedDays > 0 ? `追加 ${appendedDays} 个交易日（缺口 ${gapDays} 日）` : '没有新的交易日可追加',
  }
}

function countDecisions(db: Database.Database, campaignId: string): number {
  if (!tableExists(db, 'forward_track_decision')) return 0
  const row = db
    .prepare(`SELECT COUNT(DISTINCT substr(asof_date, 1, 6)) AS n FROM forward_track_decision WHERE campaign_id = ?`)
    .get(campaignId) as { n: number } | undefined
  return Number(row?.n ?? 0)
}

// ---------------------------------------------------------------------------
// 覆盖率与期末解锁评估（§5.2 / §5.3）
// ---------------------------------------------------------------------------
export interface LayerCoverage {
  covered: number
  total: number
  ratio: number
  maxGap: number
}

export interface ForwardEvaluation {
  campaignId: string
  status: 'passed' | 'failed' | 'invalid'
  window: { startMonth: string; endMonth: string; plannedDays: number; evaluatedThrough: string | null }
  coverage: { candidate: LayerCoverage; b2: LayerCoverage }
  candidate: { ann: number; mdd: number; calmar: number | null } | null
  b2: { ann: number; mdd: number; calmar: number | null } | null
  conditions: { batteryPassed: boolean; mddLt: boolean; calmarGe: boolean; coverageValid: boolean }
  passed: boolean
  judgements: Array<{ criterion: string; passed: boolean; detail: string }>
}

function metricsFromNav(navs: number[]): { ann: number; mdd: number; calmar: number | null } | null {
  const n = navs.length
  if (n < 2) return null
  const last = navs[n - 1]
  const ann = Math.pow(last, 244 / n) - 1
  let peak = 1
  let mdd = 0
  for (const e of navs) {
    if (e > peak) peak = e
    const dd = 1 - e / peak
    if (dd > mdd) mdd = dd
  }
  const calmar = mdd > 1e-12 ? ann / mdd : null
  return { ann, mdd, calmar }
}

function coverageStats(planned: string[], coveredSet: Set<string>): LayerCoverage {
  const total = planned.length
  let covered = 0
  let maxGap = 0
  let run = 0
  for (const d of planned) {
    const ok = coveredSet.has(d)
    if (ok) {
      covered++
      run = 0
    } else {
      run++
      if (run > maxGap) maxGap = run
    }
  }
  return { covered, total, ratio: total ? covered / total : 0, maxGap }
}

export function evaluateForwardTrack(
  db: Database.Database,
  opts: { asOf?: string; now?: Date; persist?: boolean; calendarDays?: string[] } = {},
): ForwardEvaluation {
  ensurePhase2Schema(db)
  const now = opts.now ?? new Date()
  const persist = opts.persist !== false
  const meta = getLatestCampaign(db)
  if (!meta || !meta.start_month || !meta.end_month) throw new Error('尚未激活跟踪 campaign，无法评估')
  const calendarDays =
    opts.calendarDays ??
    (db.prepare(`SELECT cal_date FROM raw_trade_cal WHERE exchange = 'SSE' AND is_open = 1 ORDER BY cal_date`).all() as Array<{ cal_date: string }>).map(
      (r) => String(r.cal_date),
    )
  const allPlanned = campaignTradingDays(calendarDays, meta.start_month, meta.end_month)
  const lastPlanned = allPlanned.length ? allPlanned[allPlanned.length - 1] : null
  const asOfNorm = opts.asOf ? normCompactDate(opts.asOf) : lastPlanned
  const evaluatedThrough = asOfNorm && lastPlanned ? (asOfNorm < lastPlanned ? asOfNorm : lastPlanned) : (asOfNorm ?? lastPlanned)
  const planned = allPlanned.filter((d) => evaluatedThrough === null || d <= evaluatedThrough)

  const rows = db
    .prepare(`SELECT trade_date, layer, nav, data_gap FROM forward_track_daily WHERE campaign_id = ? ORDER BY trade_date`)
    .all(meta.campaign_id) as Array<{ trade_date: string; layer: string; nav: number | null; data_gap: number }>
  const candRow = new Map<string, { nav: number; gap: boolean }>()
  const b2Row = new Map<string, { nav: number; gap: boolean }>()
  for (const r of rows) {
    if (r.nav === null) continue
    if (r.layer === 'candidate') candRow.set(r.trade_date, { nav: r.nav, gap: r.data_gap === 1 })
    else if (r.layer === 'b2') b2Row.set(r.trade_date, { nav: r.nav, gap: r.data_gap === 1 })
  }
  const coveredSet = (m: Map<string, { nav: number; gap: boolean }>): Set<string> => {
    const s = new Set<string>()
    for (const [d, v] of m) if (!v.gap) s.add(d)
    return s
  }
  const candCov = coverageStats(planned, coveredSet(candRow))
  const b2Cov = coverageStats(planned, coveredSet(b2Row))

  // 从净值序列计算指标（缺失日沿用前值）
  const buildNavs = (m: Map<string, { nav: number }>): number[] => {
    const navs: number[] = []
    let prev = 1
    for (const d of planned) {
      const r = m.get(d)
      if (r) prev = r.nav
      navs.push(prev)
    }
    return navs
  }
  const candMetrics = metricsFromNav(buildNavs(candRow))
  const b2Metrics = metricsFromNav(buildNavs(b2Row))

  const inp = readPanelStateInputs(db)
  const batteryPassed = inp.batteryStatus === 'passed'
  const coverageValid = candCov.ratio >= 0.95 && b2Cov.ratio >= 0.95 && candCov.maxGap <= 5 && b2Cov.maxGap <= 5
  const mddLt = Boolean(candMetrics && b2Metrics && candMetrics.mdd < b2Metrics.mdd)
  const calmarGe = Boolean(candMetrics && b2Metrics && candMetrics.calmar !== null && b2Metrics.calmar !== null && candMetrics.calmar >= b2Metrics.calmar)
  const passed = batteryPassed && mddLt && calmarGe && coverageValid
  const status: ForwardEvaluation['status'] = !coverageValid ? 'invalid' : passed ? 'passed' : 'failed'

  const pctS = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(2)}%`)
  const numS = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '无定义（fail-closed）' : x.toFixed(3))
  const covDetail = `candidate 覆盖 ${candCov.covered}/${candCov.total}（${(candCov.ratio * 100).toFixed(1)}%，最长连续缺口 ${candCov.maxGap} 日）；b2 覆盖 ${b2Cov.covered}/${b2Cov.total}（${(b2Cov.ratio * 100).toFixed(1)}%，最长连续缺口 ${b2Cov.maxGap} 日）；要求各 ≥95% 且无 >5 连续交易日缺口`
  const judgements = [
    {
      criterion: 'v2_6_forward_track',
      passed,
      detail: `跟踪期 ${meta.start_month}~${meta.end_month}（评估至 ${evaluatedThrough ?? '—'}）：电池通过=${batteryPassed ? '是' : '否'}；候选 MDD ${pctS(candMetrics?.mdd)} vs B2 ${pctS(b2Metrics?.mdd)}；候选 Calmar ${numS(candMetrics?.calmar)} vs B2 ${numS(b2Metrics?.calmar)}；${covDetail} → ${passed ? '通过' : '不通过'}`,
    },
    {
      criterion: 'v2_unlock_advice',
      passed: batteryPassed && passed,
      detail: `解锁条件 = v2_battery_passed 且 v2_6_forward_track：${batteryPassed && passed ? '满足 → panel_state 升为 advice（永久附带免责声明）' : '不满足 → 维持基线参考，不解锁'}`,
    },
  ]
  if (persist) {
    const groupId = inp.batteryGroupId
    if (groupId) {
      const at = nowLocal(now)
      const ins = db.prepare(
        `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, 'forward', ?, ?, ?, ?)`,
      )
      for (const j of judgements) ins.run(groupId, j.criterion, j.passed ? 1 : 0, j.detail, at)
    }
    db.prepare(`UPDATE forward_track_meta SET status = ?, updated_at = ? WHERE campaign_id = ?`).run(status, nowLocal(now), meta.campaign_id)
    refreshPanelState(db, now)
  }
  return {
    campaignId: meta.campaign_id,
    status,
    window: { startMonth: meta.start_month, endMonth: meta.end_month, plannedDays: planned.length, evaluatedThrough: evaluatedThrough ?? null },
    coverage: { candidate: candCov, b2: b2Cov },
    candidate: candMetrics,
    b2: b2Metrics,
    conditions: { batteryPassed, mddLt, calmarGe, coverageValid },
    passed,
    judgements,
  }
}

/** CLI 查询：当前跟踪状态摘要 */
export function forwardTrackStatus(db: Database.Database): {
  meta: ForwardTrackMeta | null
  monthsDone: number
  lastDailyDate: string | null
  lastDecisionDate: string | null
  dailyRows: number
  gapDays: number
  panelState: ReturnType<typeof refreshPanelState>
} {
  ensurePhase2Schema(db)
  const meta = getLatestCampaign(db)
  let monthsDone = 0
  let lastDailyDate: string | null = null
  let lastDecisionDate: string | null = null
  let dailyRows = 0
  let gapDays = 0
  if (meta) {
    monthsDone = countDecisions(db, meta.campaign_id)
    const d = db
      .prepare(`SELECT MAX(trade_date) AS d, COUNT(*) AS n, SUM(CASE WHEN data_gap = 1 THEN 1 ELSE 0 END) AS g FROM forward_track_daily WHERE campaign_id = ?`)
      .get(meta.campaign_id) as { d: string | null; n: number; g: number | null } | undefined
    lastDailyDate = d?.d ?? null
    dailyRows = Number(d?.n ?? 0)
    gapDays = Number(d?.g ?? 0)
    const dec = db.prepare(`SELECT MAX(asof_date) AS d FROM forward_track_decision WHERE campaign_id = ?`).get(meta.campaign_id) as
      | { d: string | null }
      | undefined
    lastDecisionDate = dec?.d ?? null
  }
  const panelState = refreshPanelState(db, new Date())
  return { meta, monthsDone, lastDailyDate, lastDecisionDate, dailyRows, gapDays, panelState }
}
