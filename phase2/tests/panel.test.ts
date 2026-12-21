/** 因子原值与滚动分位：中位秩、月频/日频窗口、滞后与过期规则、社融脉冲口径拼接 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildFactorValues, buildFromMonthlyObs, medianRank, afreObsFromInputs as afreObs, type AfreMonth, type MonthlyObs, type PanelInputs } from '../panel'
import { FACTOR_DEFS, type FactorDef } from '../spec'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function tradeDays(start: string, n: number): string[] {
  const out: string[] = []
  const d = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(4, 6)) - 1, Number(start.slice(6, 8))))
  for (let i = 0; i < n; i++) {
    out.push(`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`)
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}

function baseInputs(days: string[]): PanelInputs {
  return {
    days, bondDates: [], bondY10y: [], bondY1y: [], indexPe: {}, indexClose: {}, indexOpen: {},
    marginDays: [], marginRzyeYuan: [], floatMv: {}, macroMonthly: {}, releaseCal: {}, afreHistory: null,
  }
}

test('中位秩分位：(小于 + 0.5×等于) / 窗口数 × 100；并列值用容差 1e-9', () => {
  assert.equal(medianRank([1, 2, 3, 4, 5], 5), 90)
  assert.equal(medianRank([1, 2, 3, 4, 5], 1), 10)
  assert.equal(medianRank([1, 2, 2, 3], 2), 50)
  assert.equal(medianRank([5, 5, 5], 5), 50)
  // 浮点差值 -0.1 的两种写法视为并列
  // 7.0−7.1 与 8.0−8.1 只差 1e-15 → 视为并列（等 2 个、大于 1 个 0）→ (0 + 0.5×2)/3
  assert.ok(Math.abs(medianRank([7.0 - 7.1, 8.0 - 8.1, 0], 7.0 - 7.1) - 100 / 3) < 1e-9)
})

test('月频序列：窗口 36 个月未满 → window_unfull；满窗后按中位秩；超过 45 自然日 → stale', () => {
  const days = tradeDays('20200101', 1600)
  // 40 个观测，可用日 = 每月 15 日附近（用 days 下标给）
  const obs: MonthlyObs[] = []
  for (let i = 0; i < 40; i++) {
    const y = 2020 + Math.floor(i / 12)
    const m = (i % 12) + 1
    obs.push({ period: `${y}-${pad(m)}`, value: 10 + i, publishDate: days[0], availableDay: days[20 + i * 30] })
  }
  const def: FactorDef = { ...FACTOR_DEFS.pmi, historyStart: null, windowN: 36, maxAgeValue: 45 }
  const vals = buildFromMonthlyObs(days, def, obs)
  assert.equal(vals[days[19]].status, 'missing')
  assert.equal(vals[days[20]].status, 'window_unfull')
  assert.equal(vals[days[20]].percentile, null)
  assert.equal(vals[days[20]].raw, 10)
  // 第 36 个观测（i=35）可得日 days[20+35*30]
  const full = vals[days[20 + 35 * 30]]
  assert.equal(full.status, 'ok')
  assert.equal(full.nObs, 36)
  assert.equal(full.raw, 45)
  // 窗口 [10..45] 当前 45 严格最大 → (35 + 0.5)/36*100
  assert.ok(Math.abs((full.percentile as number) - ((35 + 0.5) / 36) * 100) < 1e-4)
  // 第 40 个观测可得日：窗口 [14..49]，当前 49 → (35+0.5)/36
  const last = vals[days[20 + 39 * 30]]
  assert.equal(last.nObs, 36)
  assert.equal(last.dataDate, days[20 + 39 * 30])
  // 过期：在两次可得日之间等 46 天（days 按日连续）
  const stale = vals[days[20 + 39 * 30 + 46]]
  assert.equal(stale.status, 'stale')
  assert.equal(stale.raw, 49)
  // 恰好 45 天不算过期
  assert.equal(vals[days[20 + 39 * 30 + 45]].status, 'ok')
})

test('月频并列值：窗口内等于当前值的行算 0.5 个', () => {
  const days = tradeDays('20200101', 300)
  const obs: MonthlyObs[] = [2019, 2020, 2021].map((y, i) => ({ period: `${y}-01`, value: 30, publishDate: days[0], availableDay: days[10 + i * 10] }))
  const def: FactorDef = { ...FACTOR_DEFS.pmi, historyStart: null, windowN: 3, maxAgeValue: 45 }
  const vals = buildFromMonthlyObs(days, def, obs)
  assert.equal(vals[days[30]].percentile, 50)
})

test('月频历史起点：period 早于历史起点的观测不进窗口、不计分', () => {
  const days = tradeDays('20200101', 400)
  const obs: MonthlyObs[] = [
    { period: '2019-11', value: 10, publishDate: days[0], availableDay: days[5] },
    { period: '2019-12', value: 20, publishDate: days[0], availableDay: days[15] },
    { period: '2020-01', value: 30, publishDate: days[0], availableDay: days[25] },
  ]
  const def: FactorDef = { ...FACTOR_DEFS.pmi, historyStart: '2019-12', windowN: 2, maxAgeValue: 45 }
  const vals = buildFromMonthlyObs(days, def, obs)
  assert.equal(vals[days[15]].status, 'window_unfull') // 只有 2019-12 一个
  assert.equal(vals[days[25]].status, 'ok')
  assert.equal(vals[days[25]].percentile, 75) // 窗口 [20, 30]，当前 30 最大
})

test('两融：固定滞后 T−1、只用完整日，T−1 不完整往前找最多 5 个交易日，超出即 missing', () => {
  const days = tradeDays('20240102', 22)
  const inputs = baseInputs(days)
  // 假设 days[0..2] 是完整两融日（SSE+SZSE 齐全），之后哪些断
  const marginDays = [days[0], days[1], days[2], days[10], days[11], days[12], days[13], days[14], days[15], days[16], days[17], days[18], days[19], days[20], days[21]]
  inputs.marginDays = marginDays
  inputs.marginRzyeYuan = marginDays.map(() => 2e12) // 2 万亿元
  // 2019-07-22 起 SH_STAR 必须存在（这里合成日期在 2024 年，给 0 值以不改合计；76 万亿元 = 400000+0+360000 亿元）
  for (const d of marginDays) inputs.floatMv[d] = { SH_A: 400000, SH_STAR: 0, SZ_MARKET: 360000 }
  const def: FactorDef = { ...FACTOR_DEFS.margin_sentiment, windowN: 4, historyStart: days[0] }
  const vals = buildFactorValues(inputs, def)
  assert.equal(vals[days[0]].status, 'missing') // 没有 T−1
  // days[3]：T−1 = days[2] 完整 → 用 days[2]，dataDate = days[2]，比值 = 2e12 / 7.6e13 × 100
  const v3 = vals[days[3]]
  assert.equal(v3.status, 'window_unfull') // 可用观测只有 days[1..3] 三天（各用前一个完整日）
  assert.equal(v3.dataDate, days[2])
  assert.ok(Math.abs((v3.raw as number) + (2e12 / (760000 * 1e8)) * 100) < 1e-6)
  assert.deepEqual(v3.detail, { ratio_pct: Math.round((2e12 / (760000 * 1e8)) * 100 * 1e10) / 1e10, rzye_yi: 20000, float_mv_yi: 760000, margin_day: days[2], direction: 'reverse' })
  // days[4..7] 的观测仍回溯到 days[2]（距各日 ≤5 个交易日）——那些天都有有效值
  for (const idx of [4, 5, 6, 7]) assert.equal(vals[days[idx]].dataDate, days[2])
  assert.equal(vals[days[8]].status, 'stale') // 最近观测仍在 day7（dataDate days[2]），到 days[8] 滞后 6 个交易日 > 5 → 过期
  assert.equal(vals[days[8]].dataDate, days[2])
  assert.equal(vals[days[9]].status, 'stale')
  assert.equal(vals[days[10]].status, 'stale')
  // days[11]：往回 days[10] 是完整日（T−1）→ 有当天的新观测（dataDate days[10]）→ ok
  assert.equal(vals[days[11]].status, 'ok')
  assert.equal(vals[days[11]].dataDate, days[10])
})

test('两融分母：SH_STAR 自 2019-07-22 起必须存在（之前记 0，缺则当日不可用）', () => {
  const days = ['20190718', '20190719', '20190722', '20190723']
  const inputs = baseInputs(days)
  inputs.marginDays = ['20190719', '20190722']
  inputs.marginRzyeYuan = [1e12, 1.1e12]
  inputs.floatMv['20190719'] = { SH_A: 300000, SZ_MARKET: 200000 } // 2019-07-22 之前无 SH_STAR 行 → 记 0
  inputs.floatMv['20190722'] = { SH_A: 300000, SZ_MARKET: 200000 } // 缺 SH_STAR → 该日不可用
  const def: FactorDef = { ...FACTOR_DEFS.margin_sentiment, windowN: 1, historyStart: '20190718' }
  const vals = buildFactorValues(inputs, def)
  const r19 = vals['20190722'] // T−1 = 20190719 可用（SH_STAR 记 0）
  assert.equal(r19.dataDate, '20190719')
  assert.ok(Math.abs((r19.detail as { float_mv_yi: number }).float_mv_yi - 500000) < 1e-6)
  // 20190723：T−1 = 20190722 缺 SH_STAR → 不可用，回退到 20190719（在 5 个交易日内）
  assert.equal(vals['20190723'].dataDate, '20190719')
  // 补上 SH_STAR 后 20190722 可用
  inputs.floatMv['20190722'] = { SH_A: 300000, SZ_MARKET: 200000, SH_STAR: 20000 }
  const vals2 = buildFactorValues(inputs, def)
  assert.equal(vals2['20190723'].dataDate, '20190722')
  assert.ok(Math.abs((vals2['20190723'].detail as { float_mv_yi: number }).float_mv_yi - 520000) < 1e-6)
})

test('ERP：100/pe_ttm − y_10y；10Y 只能取不晚于当日的最近一条且往前 5 个交易日内；pe_ttm 空或 ≤0 不可用', () => {
  const days = tradeDays('20240102', 16)
  const inputs = baseInputs(days)
  for (const d of days) inputs.indexPe[d] = 12.5
  inputs.bondDates = ['20231229', days[0]] // 含非交易日（2023-12-30/31 是周末没有行）的 as-of
  inputs.bondY10y = [1.5, 2.0]
  const def: FactorDef = { ...FACTOR_DEFS.erp, windowN: 3, historyStart: days[0] }
  const vals = buildFactorValues(inputs, def)
  assert.equal(vals[days[0]].raw, 6) // 100/12.5 − 2 = 6
  assert.equal(vals[days[0]].detail?.bond_date, days[0])
  // 往前第 5 个交易日仍可用；第 6 个不可用（当日无新观测，沿用最近观测并开始计过期）
  assert.equal(vals[days[5]].raw, 6)
  assert.equal(vals[days[6]].raw, 6) // 最新观测仍是 days[5]（dataDate=days[5]）
  assert.equal(vals[days[6]].dataDate, days[5])
  assert.equal(vals[days[10]].status, 'ok') // 滞后 days[5]→days[10] 5 个交易日，未过期（但新观测需重新满足 5 日窗口）
  // days[5] 是最后一条可用观测；days[6..10] 沿用观测 days[5]；days[11] 时 dataDate=days[5] 滞后 6 > 5 → stale
  assert.equal(vals[days[11]].status, 'stale')
  // 用更早的债券值：days 开头无当天债券时也能 as-of 到 20231229
  const inputs2 = baseInputs(days)
  for (const d of days) inputs2.indexPe[d] = 10
  inputs2.bondDates = ['20231229']
  inputs2.bondY10y = [3.0]
  const v2 = buildFactorValues(inputs2, { ...def, windowN: 1 })
  assert.equal(v2[days[0]].raw, 7) // 100/10 − 3
  assert.equal(v2[days[0]].detail?.bond_date, '20231229')
  // pe_ttm 缺失或 ≤ 0 → 当日不产生观测
  const inputs3 = baseInputs(days)
  for (const d of days) inputs3.indexPe[d] = 12.5
  inputs3.indexPe[days[0]] = 0
  inputs3.indexPe[days[1]] = null
  inputs3.bondDates = days.slice()
  inputs3.bondY10y = days.map(() => 2)
  const v3 = buildFactorValues(inputs3, def)
  assert.equal(v3[days[0]].status, 'missing')
  assert.equal(v3[days[1]].status, 'missing')
  assert.equal(v3[days[2]].raw, 6) // 100/12.5 − 2 = 6
})

test('10Y 趋势：−(y(t) − y(t−63 个可用观测))；63 个前序观测之前没有原值', () => {
  const days = tradeDays('20240102', 70)
  const inputs = baseInputs(days)
  inputs.bondDates = days.slice()
  inputs.bondY10y = days.map((_, i) => 2 + i * 0.01)
  const def: FactorDef = { ...FACTOR_DEFS.bond_yield_10y_trend, windowN: 2, historyStart: null }
  const vals = buildFactorValues(inputs, def)
  assert.equal(vals[days[62]].status, 'missing')
  assert.ok(Math.abs((vals[days[63]].raw as number) - -0.63) < 1e-9)
  assert.equal(vals[days[63]].status, 'window_unfull')
  assert.ok(Math.abs((vals[days[64]].raw as number) - -0.63) < 1e-9)
  // 斜率恒定 → 窗口值是并列 → 中位秩 50
  assert.equal(vals[days[64]].percentile, 50)
  // 债券过期：最后一条债券在 days[63]，到 days[69] 滞后 6 个交易日 > 5
  const inputs2 = baseInputs(days)
  inputs2.bondDates = days.slice(0, 64)
  inputs2.bondY10y = days.slice(0, 64).map((_, i) => 2 + i * 0.01)
  const v2 = buildFactorValues(inputs2, { ...def, windowN: 1 })
  assert.equal(v2[days[68]].status, 'ok') // dataDate = days[63]，滞后 5
  assert.equal(v2[days[69]].status, 'stale') // 滞后 6
})

test('社融脉冲口径：主口径拼接（≤2019-11 首次发布，≥2019-12 现行）；敏感性口径变体只取各自的列', () => {
  const days = tradeDays('20190101', 1200)
  const months: string[] = []
  for (let y = 2018; y <= 2021; y++) for (let m = 1; m <= 12; m++) months.push(`${y}-${pad(m)}`)
  const rows: AfreMonth[] = months.map((mo, i) => ({
    month: mo,
    yoyFirst: i, yoyCurrent: i,
    impulseFirst: 100 + i, // 用不同数值区分两列
    impulseRevised: 200 + i,
    impulseRecommended: i % 2 ? 300 + i : null,
    proxyImpulse: i % 3 === 0 ? 400 + i : null,
    proxyValid: i % 3 === 0,
    flowPublish: null, stockPublish: null,
  }))
  const inputs = baseInputs(days)
  inputs.afreHistory = rows
  for (const mo of months) {
    const [y, m] = mo.split('-').map(Number)
    const ny = m === 12 ? y + 1 : y
    const nm = m === 12 ? 1 : m + 1
    inputs.releaseCal[`pbc_afre_stock|${mo}`] = { publishDate: `${ny}${pad(nm)}15`, isEst: true }
    inputs.releaseCal[`pbc_afre_flow|${mo}`] = { publishDate: `${ny}${pad(nm)}15`, isEst: true }
  }
  const spliced = afreObs(inputs, { ...FACTOR_DEFS.afre_impulse, afreVariant: 'spliced' })
  const byPeriod = new Map(spliced.map((o) => [o.period, o]))
  assert.equal(byPeriod.get('2019-11')?.value, 100 + months.indexOf('2019-11'))
  assert.equal(byPeriod.get('2019-12')?.value, 200 + months.indexOf('2019-12'))
  assert.equal(byPeriod.get('2020-06')?.value, 200 + months.indexOf('2020-06'))
  assert.equal(spliced.length, months.length)
  // 可用日 = 发布日之后第 k 个交易日；k=1 主口径
  const o = byPeriod.get('2019-12') as MonthlyObs
  assert.equal(o.publishDate, '20200115')
  assert.ok(o.availableDay > '20200115')
  const k3 = afreObs(inputs, { ...FACTOR_DEFS.afre_impulse, afreVariant: 'spliced', bufferK: 3 })
  assert.ok((k3.find((x) => x.period === '2019-12') as MonthlyObs).availableDay > o.availableDay)
  // 2019 年改用现行口径：2019-01 起改用 revised；2018 年仍是首次发布
  const c19 = afreObs(inputs, { ...FACTOR_DEFS.afre_impulse, afreVariant: 'current_2019' })
  const m19 = new Map(c19.map((x) => [x.period, x.value]))
  assert.equal(m19.get('2019-01'), 200 + months.indexOf('2019-01'))
  assert.equal(m19.get('2018-12'), 100 + months.indexOf('2018-12'))
  assert.equal(m19.get('2019-12'), 200 + months.indexOf('2019-12'))
  // 全程现行口径：只有 impulse_revised 有值的月份
  const all = afreObs(inputs, { ...FACTOR_DEFS.afre_impulse, afreVariant: 'current_all' })
  assert.equal(all.length, months.length)
  // 流量代理脉冲：只取 proxy_valid=1 且 proxy_impulse 非空的月份
  const proxy = afreObs(inputs, { ...FACTOR_DEFS.flow_proxy_impulse, afreVariant: 'proxy' })
  assert.equal(proxy.length, months.filter((_, i) => i % 3 === 0).length)
  assert.equal(proxy[0].value, 400)
})

test('社融脉冲没有 afre_history_monthly 时的回退：从 v_macro_latest 的现行口径同比算 12 个月变化', () => {
  const days = tradeDays('20200101', 900)
  const inputs = baseInputs(days)
  const pts: Array<{ period: string; value: number; publishDate: string }> = []
  for (let i = 0; i < 15; i++) {
    const y = 2020 + Math.floor(i / 12)
    const m = (i % 12) + 1
    pts.push({ period: `${y}-${pad(m)}`, value: 10 + i, publishDate: `${y + Math.floor(m / 12)}${pad((m % 12) + 1)}15` })
  }
  inputs.macroMonthly['afre_stock_yoy'] = pts
  const obs = afreObs(inputs, FACTOR_DEFS.afre_impulse)
  assert.equal(obs.length, 3) // 2021-01..2021-03（比 12 个月前多 12）
  assert.equal(obs[0].period, '2021-01')
  assert.equal(obs[0].value, 12) // (10+12) − 10
})
