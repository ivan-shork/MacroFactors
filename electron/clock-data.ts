/**
 * 阶段四：景气时钟（design-spec §5.6）主进程只读数据层（纯 better-sqlite3，不依赖 electron，测试可直接调用）。
 * 数据来源：v_macro_pit（PMI / PPI 同比 / CPI 同比，按发布日对齐、当时可得）与 v_index_daily_latest
 * （000300.SH 月末收盘价；后续 3 / 6 个月收益按月末收盘计，不含股息）。
 * 每个点 = 一个自然月末（当月为最新有行情的交易日）：取 as-of 当日可得的最新一期宏观读数；
 * 从三项读数均可得的首个月份起（实库 2005-02 起）逐月输出；无未来月份时 r3 / r6 为 null。
 * 所有函数只读查询，不写库。
 */
import type Database from 'better-sqlite3'
import type { ClockPayload, ClockPoint } from '../shared/panel-types'

const INDEX_TS = '000300.SH'
const INDICATORS = ['pmi', 'ppi_yoy', 'cpi_yoy'] as const

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function nowLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function tableOrViewExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}

function compactDate(s: unknown): string {
  return String(s ?? '').replace(/-/g, '')
}

export const CLOCK_SOURCE_NOTE =
  '增长：制造业 PMI（阈值 50）；通胀：PPI 同比（阈值 0）或 CPI 同比（阈值 2%）；后续表现：沪深300 价格指数月末收盘收益，不含股息；每月读数按发布日对齐（当时可得）。'
export const CLOCK_LIMITATIONS =
  '象限名（过热 / 复苏 / 衰退 / 滞胀）是通用叫法，只用于解释宏观状态，不预测市场。历史同象限的后续表现是描述性统计，样本少、分布不稳定。'

interface MacroRow {
  period: string
  value: number
  available: string
}

function loadPitMacro(db: Database.Database): Map<string, { rows: MacroRow[]; ptr: number; latest: MacroRow | null }> {
  const out = new Map<string, { rows: MacroRow[]; ptr: number; latest: MacroRow | null }>()
  // v_macro_pit 依赖 raw_trade_cal（同步后动态建表）；缺表时视为暂无宏观数据（不抛错）
  if (!tableOrViewExists(db, 'v_macro_pit') || !tableOrViewExists(db, 'raw_trade_cal')) return out
  const rows = db
    .prepare(
      `SELECT indicator, period, value, available_date
         FROM v_macro_pit
        WHERE indicator IN ('pmi','ppi_yoy','cpi_yoy')
          AND value IS NOT NULL AND available_date IS NOT NULL
        ORDER BY indicator, available_date, period`,
    )
    .all() as Array<{ indicator: string; period: string; value: number; available_date: string }>
  for (const r of rows) {
    let box = out.get(r.indicator)
    if (!box) {
      box = { rows: [], ptr: 0, latest: null }
      out.set(r.indicator, box)
    }
    box.rows.push({ period: String(r.period), value: Number(r.value), available: compactDate(r.available_date) })
  }
  return out
}

function latestAsOf(box: { rows: MacroRow[]; ptr: number; latest: MacroRow | null } | undefined, asOf: string): MacroRow | null {
  if (!box) return null
  while (box.ptr < box.rows.length && box.rows[box.ptr].available <= asOf) {
    box.latest = box.rows[box.ptr]
    box.ptr += 1
  }
  // 同 available_date 的多期取最新期（rows 已按 available_date, period 升序；指针已推进过该日全部行）
  return box.latest
}

export function loadClockPage(db: Database.Database, now: Date = new Date()): ClockPayload {
  const empty: ClockPayload = {
    generatedAt: nowLocal(now),
    points: [],
    asOf: null,
    sourceNote: CLOCK_SOURCE_NOTE,
    limitations: CLOCK_LIMITATIONS,
  }
  if (!tableOrViewExists(db, 'v_index_daily_latest') || !tableOrViewExists(db, 'raw_index_daily')) return empty
  const idxRows = db
    .prepare(`SELECT trade_date, close FROM v_index_daily_latest WHERE ts_code = ? AND close IS NOT NULL ORDER BY trade_date`)
    .all(INDEX_TS) as Array<{ trade_date: string; close: number }>
  if (!idxRows.length) return empty

  // 每个月最后一条有行情的交易日（当月为最新数据日）
  const monthMap = new Map<string, { date: string; close: number }>()
  for (const r of idxRows) {
    const d = compactDate(r.trade_date)
    if (d.length < 8) continue
    const ym = d.slice(0, 6)
    const close = Number(r.close)
    if (!Number.isFinite(close) || close <= 0) continue
    monthMap.set(ym, { date: d, close })
  }
  const months = Array.from(monthMap.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  if (!months.length) return empty

  const pit = loadPitMacro(db)
  const boxes = {
    pmi: pit.get('pmi'),
    ppi: pit.get('ppi_yoy'),
    cpi: pit.get('cpi_yoy'),
  }

  const points: ClockPoint[] = []
  for (let i = 0; i < months.length; i++) {
    const [ym, { date, close }] = months[i]
    const pmi = latestAsOf(boxes.pmi, date)
    const ppi = latestAsOf(boxes.ppi, date)
    const cpi = latestAsOf(boxes.cpi, date)
    if (!pmi || !ppi || !cpi) continue
    const fwd = (k: number): number | null => {
      const target = months[i + k]
      if (!target) return null
      return target[1].close / close - 1
    }
    points.push({
      m: ym,
      date,
      pmiPeriod: pmi.period,
      pmi: pmi.value,
      ppiPeriod: ppi.period,
      ppi: ppi.value,
      cpiPeriod: cpi.period,
      cpi: cpi.value,
      r3: fwd(3),
      r6: fwd(6),
    })
  }
  if (!points.length) return empty
  const last = points[points.length - 1]
  return {
    generatedAt: nowLocal(now),
    points,
    asOf: `${last.date.slice(0, 4)}-${last.date.slice(4, 6)}-${last.date.slice(6, 8)}`,
    sourceNote: CLOCK_SOURCE_NOTE,
    limitations: CLOCK_LIMITATIONS,
  }
}
