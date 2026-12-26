/** 市场温度辅助层（item 26）：滚动分位/乖离/换手/利差纯逻辑、数据层 9 卡区域标签与总览摘要条、IPC 接线 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { memoryDb } from './helpers'
import {
  biasSeries,
  computeSpreadSeries,
  computeTurnoverSeries,
  medianRankPct,
  regionToneOf,
  rollingPercentile,
  valueOnDate,
} from '../shared/market-temp-logic'
import { loadMarketTemp } from '../electron/market-temp-data'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function lastDates(n: number, endY = 2026, endM = 12, endD = 25): string[] {
  const end = Date.UTC(endY, endM - 1, endD)
  const out: string[] = []
  for (let i = n - 1; i >= 0; i--) {
    const dt = new Date(end - i * 86400000)
    out.push(`${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`)
  }
  return out
}

function lastMonths(n: number, endY = 2026, endM = 12): string[] {
  const out: string[] = []
  let y = endY
  let m = endM
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${pad2(m)}`)
    m -= 1
    if (m === 0) {
      m = 12
      y -= 1
    }
  }
  return out.reverse()
}

function createDynamicTables(db: Database.Database): void {
  db.exec(`CREATE TABLE raw_daily_info (
    trade_date TEXT, ts_code TEXT, ts_name TEXT, com_count REAL, total_share REAL, float_share REAL,
    total_mv REAL, float_mv REAL, amount REAL, vol REAL, trans_count REAL, pe REAL, tr REAL, exchange TEXT,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (trade_date, ts_code, revision))`)
  db.exec(`CREATE TABLE raw_index_daily (
    ts_code TEXT, trade_date TEXT, close REAL, open REAL, high REAL, low REAL, pre_close REAL,
    change REAL, pct_chg REAL, vol REAL, amount REAL, source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (ts_code, trade_date, revision))`)
  db.exec(`CREATE TABLE raw_index_dailybasic (
    ts_code TEXT, trade_date TEXT, total_mv REAL, float_mv REAL, total_share REAL, float_share REAL, free_share REAL,
    turnover_rate REAL, turnover_rate_f REAL, pe REAL, pe_ttm REAL, pb REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (ts_code, trade_date, revision))`)
}

function buildFixture(): Database.Database {
  const db = memoryDb()
  createDynamicTables(db)
  const dates1260 = lastDates(1260) // 2023-07 ~ 2026-12-25（足够 1250 日滚动窗口）
  const dates300 = lastDates(300)
  const src = 'test'
  const at = '2026-12-26 10:00:00'

  // 全A换手：SH_A + SH_STAR + SZ_MARKET 构造；倒数第 2 日缺 SH_A，用 raw_market_turnover 备料兜底
  const fallbackDate = dates1260[dates1260.length - 2]
  const insDi = db.prepare(
    `INSERT INTO raw_daily_info (trade_date, ts_code, amount, float_mv, total_mv, com_count, source, revision, ingest_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  )
  dates1260.forEach((d, i) => {
    if (d !== fallbackDate) insDi.run(d, 'SH_A', 1000 + i, 100000, 120000, 2000, src, at)
    insDi.run(d, 'SH_STAR', 100, 10000, 12000, 500, src, at)
    insDi.run(d, 'SZ_MARKET', 800, 90000, 110000, 2500, src, at)
  })
  db.prepare(
    `INSERT INTO raw_market_turnover (trade_date, total_amount_yi, total_float_mv_yi, total_mv_yi, com_count_total, turnover_float_pct, source, revision, ingest_time)
     VALUES (?, 200000, 250000, 300000, 5000, 0.8, ?, 1, ?)`,
  ).run(fallbackDate, 'staging:test', at)

  // 破净率：历史 5~9.9，最新 12.3062
  const insBreak = db.prepare(
    `INSERT INTO raw_market_below_net_asset (trade_date, below_net_asset_pct, source, revision, ingest_time) VALUES (?, ?, ?, 1, ?)`,
  )
  dates1260.forEach((d, i) => insBreak.run(d, i === dates1260.length - 1 ? 12.3062 : 5 + (i % 50) / 10, src, at))

  // 300 PB：历史均为 1.5，最新 1.35 → 5y 分位 0 → 便宜
  const insPb = db.prepare(
    `INSERT INTO raw_index_dailybasic (ts_code, trade_date, pb, source, revision, ingest_time) VALUES ('000300.SH', ?, ?, ?, 1, ?)`,
  )
  dates1260.forEach((d, i) => insPb.run(d, i === dates1260.length - 1 ? 1.355 : 1.5, src, at))

  // 债券曲线：国债 1Y=2.0 / 10Y=2.4，AAA 中短票 1Y=2.3 → 信用利差 0.30、期限利差 0.40
  const insBond = db.prepare(
    `INSERT INTO raw_bond_china_yield (date, curve_name, y_1y, y_10y, source, revision, ingest_time) VALUES (?, ?, ?, ?, ?, 1, ?)`,
  )
  for (const d of dates1260) {
    insBond.run(d, '中债国债收益率曲线', 2.0, 2.4, src, at)
    insBond.run(d, '中债中短期票据收益率曲线(AAA)', 2.3, null, src, at)
  }

  // 指数日线：300 最近 60 日 95（BIAS ≈ −4.0%），全指 85（−12.4%），创业板 70（−25.5%）；前 240 日 100
  const insIdx = db.prepare(
    `INSERT INTO raw_index_daily (ts_code, trade_date, close, source, revision, ingest_time) VALUES (?, ?, ?, ?, 1, ?)`,
  )
  for (const [code, lastClose] of [
    ['000300.SH', 95],
    ['000985.CSI', 85],
    ['399006.SZ', 70],
  ] as Array<[string, number]>) {
    dates300.forEach((d, i) => insIdx.run(code, d, i < 240 ? 100 : lastClose, src, at))
  }

  // 股息率 ERP 月频 65 个月（rolling 60）：早期 0.4，最新 0.9713 / 股息率 2.5553 / 10Y 1.584
  const monthsDiv = lastMonths(65, 2026, 11)
  const insDiv = db.prepare(
    `INSERT INTO raw_market_dividend_erp_monthly (month, trade_date, weight_date, dv_w, y_gov_10y, erp_dv_w_pct, source, revision, ingest_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  )
  monthsDiv.forEach((m, i) => {
    const last = i === monthsDiv.length - 1
    const dv = last ? 2.5553 : 2.0
    const y10 = last ? 1.584 : 1.6
    const erp = last ? 0.9713 : 0.4
    insDiv.run(m, `${m}-28`, `${m}-28`, dv, y10, erp, src, at)
  })

  // 新发基金月频 70 个月：2026-10 = 94.85，2026-11/12 空（上游未回填）；东财月频/事件表
  const monthsFund = lastMonths(70, 2026, 12)
  const insFund = db.prepare(
    `INSERT INTO raw_market_new_fund_monthly (month, shares_equity_yi, n_equity_shareclasses, source, revision, ingest_time)
     VALUES (?, ?, 10, ?, 1, ?)`,
  )
  monthsFund.forEach((m) => {
    if (m === '2026-10') insFund.run(m, 94.85, src, at)
    else if (m === '2026-11' || m === '2026-12') insFund.run(m, null, src, at)
    else insFund.run(m, 300, src, at)
  })
  const insEm = db.prepare(
    `INSERT INTO raw_market_new_fund_em_monthly (month, n_1day_funds, shares_1day_yi, source, revision, ingest_time) VALUES (?, ?, ?, ?, 1, ?)`,
  )
  insEm.run('2026-01', 2, 3.0, src, at)
  insEm.run('2026-02', 1, 1.2, src, at)
  db.prepare(
    `INSERT INTO raw_market_new_fund_em_top (fund_code, fund_base_name, fund_type, company, sub_start, sub_end, sub_days, is_1day, shares_yi, establish_date, source, revision, ingest_time)
     VALUES ('000001', '测试一日售罄基金', '混合型-偏股', '测试基金', '20260105', '20260105', 1, 1, 52.6, '20260106', ?, 1, ?)`,
  ).run(src, at)

  // 回购预案月频：2026-12 = 219.74（当月未完整），其余 100
  const insBuy = db.prepare(
    `INSERT INTO raw_repurchase_monthly (month, n_board_plan, plan_amount_yi, source, revision, ingest_time) VALUES (?, 10, ?, ?, 1, ?)`,
  )
  for (const m of lastMonths(36, 2026, 12)) insBuy.run(m, m === '2026-12' ? 219.74 : 100, src, at)
  return db
}

test('纯逻辑：中位秩分位/滚动窗口、BIAS250、换手构造、利差、日期取点与区域色', () => {
  assert.equal(medianRankPct([1, 2, 3], 2), 50)
  assert.ok(Math.abs((medianRankPct([1, 2, 3], 3) as number) - 83.33333333333334) < 1e-9)
  assert.equal(medianRankPct([], 1), null)
  const roll = rollingPercentile(
    [1, 2, 3, 4, 5].map((v, i) => ({ date: `2026-01-0${i + 1}`, value: v })),
    3,
  )
  assert.equal(roll[0].pct, null)
  assert.equal(roll[1].pct, null)
  assert.ok(Math.abs((roll[2].pct as number) - (5 / 3) * 50) < 1e-9) // [1,2,3] 中 3 的秩位: (2+0.5)/3
  assert.ok(Math.abs((roll[4].pct as number) - (5 / 3) * 50) < 1e-9) // [3,4,5] 中 5 的秩位

  const flat = biasSeries(Array.from({ length: 250 }, (_, i) => ({ date: `d${i}`, close: 100 })))
  assert.equal(flat.length, 1)
  assert.equal(flat[0].value, 0)
  const jump = biasSeries([...Array.from({ length: 250 }, (_, i) => ({ date: `d${i}`, close: 100 })), { date: 'd250', close: 110 }])
  assert.ok(Math.abs((jump[1].value as number) - (110 / 100.04 - 1) * 100) < 1e-9)

  const spread = computeSpreadSeries([
    { date: '20260105', curve_name: '中债国债收益率曲线', y_1y: 2, y_10y: 2.5 },
    { date: '20260105', curve_name: '中债中短期票据收益率曲线(AAA)', y_1y: 2.7, y_10y: null },
    { date: '20260106', curve_name: '中债国债收益率曲线', y_1y: 2, y_10y: 2.4 },
  ])
  assert.equal(spread.credit.length, 1)
  assert.ok(Math.abs((spread.credit[0].value as number) - 0.7) < 1e-9)
  assert.equal(spread.term.length, 2)
  assert.ok(Math.abs((spread.term[0].value as number) - 0.5) < 1e-9)

  const turn = computeTurnoverSeries(
    [
      { trade_date: '20260105', ts_code: 'SH_A', amount: 1000, float_mv: 10000, total_mv: 12000, com_count: 1 },
      { trade_date: '20260105', ts_code: 'SH_STAR', amount: 100, float_mv: 1000, total_mv: 1200, com_count: 1 },
      { trade_date: '20260105', ts_code: 'SZ_MARKET', amount: 900, float_mv: 9000, total_mv: 10000, com_count: 1 },
    ],
    [{ trade_date: '20260106', total_amount_yi: 500, total_float_mv_yi: 10000, total_mv_yi: 12000, com_count_total: 3, turnover_float_pct: 5 }],
  )
  assert.equal(turn.length, 2)
  assert.ok(Math.abs((turn[0].value as number) - ((1000 + 100 + 900) / (10000 + 1000 + 9000)) * 100) < 1e-9)
  assert.equal(turn[0].source, 'raw_daily_info')
  assert.equal(turn[1].source, 'staging_fallback') // 缺 SH_A 用备料兜底

  const pts = [
    { date: '2026-01-05', value: 1 },
    { date: '2026-01-06', value: 2 },
  ]
  assert.equal(valueOnDate(pts, '2026-01-06'), 2)
  assert.equal(valueOnDate(pts, '2026-01-07'), 2) // 当日无数据取之前最近一点
  assert.equal(valueOnDate(pts, '2026-01-04'), null)
  assert.equal(regionToneOf('无明显背离'), 'neutral')
  assert.equal(regionToneOf('背离'), 'warm')
  assert.equal(regionToneOf('偏高·广度出清'), 'cold')
  assert.equal(regionToneOf('资产荒'), 'warm')
  assert.equal(regionToneOf('转正'), 'cold')
  assert.equal(regionToneOf('数据待补'), 'pending')
})

test('数据层：9 卡三组、真实指标/阈值区域、episode、展开序列与总览 6 项摘要（无内部表名泄露）', () => {
  const db = buildFixture()
  const p = loadMarketTemp(db, new Date(2026, 11, 26, 10, 0, 0))
  assert.equal(p.cards.length, 9)
  assert.deepEqual(
    p.groups.map((g) => [g.key, g.name, g.items.length]),
    [
      ['emotion', '情绪 / 广度', 2],
      ['valuation', '估值 / 利差', 3],
      ['position', '位置 / 事件', 4],
    ],
  )
  const c = Object.fromEntries(p.cards.map((x) => [x.key, x]))
  const keys = p.cards.map((x) => x.key)
  assert.deepEqual(keys, ['turnover', 'break', 'pb', 'diverp', 'spread', 'bias', 'sentinel', 'newfund', 'buyback'])

  // 换手：SH_STAR 已计入 + 备料兜底 + 单调上升 → 最新处于 5y 高位（亢奋）
  assert.equal(c.turnover.region, '亢奋')
  assert.equal(c.turnover.regionTone, 'warm')
  assert.equal(c.turnover.mode, 'pct')
  assert.equal(c.turnover.series[0].points.length, 1260)
  assert.ok((c.turnover.pct as number) >= 90)
  assert.equal(c.turnover.unit, '%')

  // 破净率：最新 12.3062% >= 10% → 偏高·广度出清（冷色）
  assert.equal(c.break.region, '偏高·广度出清')
  assert.equal(c.break.regionTone, 'cold')
  assert.equal(Number(c.break.value?.toFixed(4)), 12.3062)
  assert.ok((c.break.pct as number) > 90)
  assert.equal(c.break.episodes.length, 4)

  // 300 PB：最新 1.355，5y 分位 0 → 便宜
  assert.equal(c.pb.region, '便宜')
  assert.equal(Number(c.pb.value?.toFixed(3)), 1.355)
  assert.ok((c.pb.pct as number) < 0.1) // 窗口含当前值：最低唯一值的中位秩 = 0.5/1250 = 0.04
  assert.equal(c.pb.mode, 'pct')

  // 股息率 ERP：最新 0.9713pp >=0 → 转正；滚动 60 月分位
  assert.equal(c.diverp.region, '转正')
  assert.ok(Math.abs((c.diverp.value as number) - 0.9713) < 1e-9)
  assert.equal(c.diverp.period, '2026-11')
  assert.equal(c.diverp.daily, false)
  assert.match(c.diverp.sem, /与现有盈利收益率 ERP 同族互补/)

  // 利差：信用 0.30 <=0.50 → 资产荒；期限利差 0.40
  assert.equal(c.spread.region, '资产荒')
  assert.ok(Math.abs((c.spread.value as number) - 0.3) < 1e-9)
  assert.ok(Math.abs((c.spread.term as number) - 0.4) < 1e-9)
  assert.ok(Math.abs((c.spread.pct as number) - 50) < 1e-9)
  assert.equal(c.spread.termLabel, '期限')

  // 多指数 BIAS250：创业板 −25.5% 超跌 → 区域创业板超跌；哨兵 −8.3pp <= −5 → 背离
  assert.equal(c.bias.region, '创业板超跌')
  assert.equal(c.bias.regionTone, 'cold')
  assert.equal(c.bias.components.length, 6)
  assert.equal(c.bias.series.length, 3) // 300 主线 + 全指 + 创业板
  assert.ok(Math.abs((c.bias.components.find((x) => x.key === 'biascyb')?.value as number) + 24.5689) < 0.01)
  assert.equal(c.bias.thresholds[0], -20)
  assert.equal(c.bias.bands.some((b) => b.tone === 'warm' && b.from === 25), true)
  assert.equal(c.sentinel.region, '背离')
  assert.equal(c.sentinel.regionTone, 'warm')
  assert.ok((c.sentinel.value as number) <= -5)

  // 新发基金：2026-10 94.85 亿份 → 冰点；2026-11/12 空不取；EM 事件注记
  assert.equal(c.newfund.region, '冰点')
  assert.equal(c.newfund.value, 94.85)
  assert.equal(c.newfund.period, '2026-10')
  assert.equal(c.newfund.unit, '亿份')
  assert.match(c.newfund.eventNote ?? '', /一日售罄 3 只 \/ 4\.2 亿份/)
  assert.match(c.newfund.eventNote ?? '', /测试一日售罄基金 52\.6 亿份/)

  // 回购预案潮：2026-12 预案 219.74 亿元 >=150 → 回购潮；当月未完整注明；披露性注记不作信号
  assert.equal(c.buyback.name, '回购预案潮')
  assert.match(c.buyback.caveat, /预案≠实施/)
  assert.equal(c.buyback.disclosure, '底部月重要股东仍可能净减持（2018-10 −61.47 亿股、2024-02 −24.89 亿股），本卡不以净增持为信号。')
  assert.equal(c.buyback.region, '回购潮')
  assert.equal(c.buyback.value, 219.74)
  assert.equal(c.buyback.period, '2026-12')
  assert.match(c.buyback.sem, /当月尚未完整/)
  assert.equal(c.buyback.series[0].points[0].date, '2005-01')
  assert.equal(c.buyback.series[0].points.length, 264)

  // 总览摘要条 6 项：顺序/区域/色点
  assert.deepEqual(
    p.summary.map((s) => [s.label, s.region, s.tone]),
    [
      ['换手', '亢奋', 'warm'],
      ['破净', '偏高', 'cold'],
      ['PB', '便宜', 'cold'],
      ['利差', '资产荒', 'warm'],
      ['基金', '冰点', 'cold'],
      ['乖离', '创业板超跌', 'cold'],
    ],
  )
  assert.equal(p.asOf, '2026-12-25')
  assert.match(p.relationNote, /MA200 下方内的深度细化/)
  assert.match(p.footerNote, /分位为滚动 5 年中位秩/)
  // 界面文案不得出现内部表名
  for (const card of p.cards) {
    const texts = [card.name, card.sem, card.caveat, card.sourceNote, card.eventNote ?? '', ...card.episodes.map((e) => e.label ?? '')].join(' ')
    assert.ok(!/\b(?:raw_[a-z_]+|v_[a-z_]+|macro_raw|factor_meta|signal_log|index_dailybasic|fund_basic|daily_basic)\b/.test(texts), `内部表名泄露：${card.key}`)
  }
})

test('空库：9 卡/6 摘要仍返回且值为 null（待补），不抛错', () => {
  const db = memoryDb()
  const p = loadMarketTemp(db, new Date(2026, 11, 26))
  assert.equal(p.cards.length, 9)
  assert.equal(p.summary.length, 6)
  assert.ok(p.cards.every((c) => c.value === null))
  assert.ok(p.cards.every((c) => c.series.every((s) => s.points.length === 0)))
})

test('IPC 接线：主进程注册 macro:getMarketTemp，preload/global 暴露 getMarketTemp', () => {
  const root = path.resolve(__dirname, '..', '..')
  const ipc = fs.readFileSync(path.join(root, 'electron', 'ipc.ts'), 'utf8')
  const preload = fs.readFileSync(path.join(root, 'electron', 'preload.ts'), 'utf8')
  const globalDts = fs.readFileSync(path.join(root, 'src', 'global.d.ts'), 'utf8')
  assert.match(ipc, /macro:getMarketTemp/)
  assert.match(ipc, /loadMarketTemp\(getDb\(\)/)
  assert.match(preload, /getMarketTemp:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('macro:getMarketTemp'\)/)
  assert.match(globalDts, /getMarketTemp:\s*\(\)\s*=>\s*Promise<MarketTempPayload>/)
})


test('乖离区域标签只由图内指数触发：非图内 500 深跌不触发超跌区域', () => {
  const db = buildFixture()
  // 图内创业板恢复正常，图内三条均不超跌
  db.prepare(`UPDATE raw_index_daily SET close = 100 WHERE ts_code = '399006.SZ'`).run()
  // 非图内中证500 深跌：BIAS250 ≈ −26%（≤−20 阈值）
  const dates300 = lastDates(300)
  const ins = db.prepare(
    `INSERT INTO raw_index_daily (ts_code, trade_date, close, source, revision, ingest_time) VALUES ('000905.SH', ?, ?, 'test', 1, '2026-12-26 10:00:00')`,
  )
  dates300.forEach((d, i) => ins.run(d, i < 240 ? 100 : 70))
  const p = loadMarketTemp(db, new Date(2026, 11, 26, 10, 0, 0))
  const bias = p.cards.find((c) => c.key === 'bias')!
  assert.equal(bias.region, '中性')
  assert.equal(bias.regionTone, 'neutral')
  const c500 = bias.components.find((c) => c.key === 'bias500')!
  assert.ok((c500.value as number) <= -20, `500 应深跌：${c500.value}`)
  assert.equal(p.summary.find((s) => s.key === 'bias')?.region, '中性')
})

test('市场页与摘要条文案：无交易/仓位导向禁用词，固定免责声明常驻，摘要条三态共用渲染', () => {
  const db = buildFixture()
  const p = loadMarketTemp(db, new Date(2026, 11, 26, 10, 0, 0))
  const texts: string[] = [p.relationNote, p.footerNote]
  for (const c of p.cards) {
    texts.push(c.name, c.region, c.sem, c.caveat, c.eventNote ?? '', c.disclosure ?? '', c.sourceNote)
    for (const e of c.episodes) texts.push(e.label ?? '')
  }
  for (const s of p.summary) texts.push(s.label, s.region)
  const joined = texts.filter(Boolean).join('\n')
  const forbidden = /利多|利空|档位|建议|仓位|买入|卖出|加仓|减仓|清仓|抄底|逃顶|必涨|必跌|即将反转|预示/
  const hit = joined.match(forbidden)
  assert.equal(hit, null, `市场温度文案不得含交易导向/预测词：${hit?.[0]}`)
  // 区域词必须是状态词（非五档方向词）
  for (const c of p.cards) assert.ok(!/[多空]|利/.test(c.region), `区域词不得含方向语义：${c.region}`)
  assert.ok(p.summary.length === 6 && p.summary.every((s) => s.region && s.tone))

  const root = path.resolve(__dirname, '..', '..')
  const market = fs.readFileSync(path.join(root, 'src', 'modules', 'Market.tsx'), 'utf8')
  assert.ok((market.match(/状态描述 · 非仓位建议/g) ?? []).length >= 3, '页眉/横幅/页脚应常驻状态描述 · 非仓位建议')
  assert.match(market, /不用利多\/利空五档/)

  const overview = fs.readFileSync(path.join(root, 'src', 'modules', 'Overview.tsx'), 'utf8')
  assert.equal((overview.match(/className="panel c12 mstrip"/g) ?? []).length, 1)
  const start = overview.indexOf('{/* 市场温度摘要条')
  assert.ok(start > 0)
  const end = overview.indexOf('因子贡献', start)
  assert.ok(end > start)
  const block = overview.slice(start, end)
  assert.match(block, /market\.summary\.map/)
  assert.match(block, /详情 →/)
  assert.match(block, /onOpenMarket/)
  assert.ok(!/stateMode/.test(block), '摘要条不得放在任何单一形态分支内（三态均显示）')
  // 摘要条位于三态结论区之后、因子贡献之前
  const baselineIdx = overview.indexOf("{stateMode === 'baseline_reference'")
  const researchIdx = overview.indexOf("{stateMode === 'research'")
  const adviceIdx = overview.indexOf("{stateMode === 'advice'")
  assert.ok(baselineIdx > 0 && researchIdx > 0 && adviceIdx > 0)
  assert.ok(start > Math.max(baselineIdx, researchIdx, adviceIdx))

  const app = fs.readFileSync(path.join(root, 'src', 'App.tsx'), 'utf8')
  assert.match(app, /<Overview[\s\S]*?market=\{market\}[\s\S]*?onOpenMarket=\{\(\) => setTab\('market'\)\}/)
  assert.match(app, /key: 'market', label: '市场温度'/)
  assert.match(app, /case 'market':/)
})
