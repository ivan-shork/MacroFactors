/** 综合分 / 标准化 / 档位滞回 / 缺因子沿用 / 风控叠加 与 computeSignals(asof) 的纯函数测试 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeOverlay, computeSignalSeries, computeSignals, sampleStd, type SignalContext } from '../signals'
import { baselineParams, tableStd, type FactorDef, type RunParams } from '../spec'
import type { FactorStatus, FactorValue, Panel } from '../panel'

function mkDef(name: string): FactorDef {
  return {
    name, nameZh: name, category: 'x', sourceRef: 'x', rawFormula: 'x', freq: 'M', windowN: 36, historyStart: null,
    availabilityRule: 'release_plus_k', bufferK: 1, maxAgeValue: 45, maxAgeUnit: 'calendar_days', direction: 1,
  }
}
function fv(p: number | null, status: FactorStatus = 'ok', dataDate: string | null = 'D001'): FactorValue {
  return { raw: p, percentile: p, status, dataDate, nObs: 36 }
}
function mkPanel(values: Record<string, Record<string, FactorValue>>, days?: string[]): Panel {
  return { days: days ?? Object.keys(Object.values(values)[0] ?? {}), values }
}
function mkParams(defs: string[], over: Partial<RunParams> = {}): RunParams {
  const p = baselineParams('main5')
  return { ...p, factorDefs: defs.map(mkDef), minNormalN: defs.length, ...over }
}
const noOverlay: SignalContext = { overlayState: {} }

test('computeOverlay（buffer）：收盘 < 0.98×均线触发，≥ 均线解除，之间保持', () => {
  const days = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']
  const close: Record<string, number> = { '1': 100, '2': 100, '3': 100, '4': 90, '5': 97, '6': 95, '7': 92, '8': 93, '9': 94, '10': 92 }
  const overlay = { mode: 'buffer' as const, maWindow: 3, buffer: 0.02, fiveBelowDays: 5, factor: 0.8, enabled: true }
  const st = computeOverlay(days, close, overlay)
  assert.deepEqual(days.map((d) => (st[d] ? 1 : 0)), [0, 0, 0, 1, 0, 0, 1, 1, 0, 0])
})

test('computeOverlay（five_below）：连续 N 日收盘 < 均线才触发，收盘 ≥ 均线解除', () => {
  const days = ['1', '2', '3', '4', '5', '6', '7']
  const close: Record<string, number> = { '1': 100, '2': 100, '3': 100, '4': 99, '5': 98, '6': 97, '7': 99 }
  const overlay = { mode: 'five_below' as const, maWindow: 3, buffer: 0.02, fiveBelowDays: 2, factor: 0.8, enabled: true }
  const st = computeOverlay(days, close, overlay)
  assert.deepEqual(days.map((d) => (st[d] ? 1 : 0)), [0, 0, 0, 0, 1, 1, 0])
})

test('基本信号：S=分位均值，查表 Z=(S−50)/28.87，首次定档直接按 Z，滞回只在边界 ±0.25σ 之外跨一档', () => {
  const s = tableStd(1)
  // 依次给出 8 个决策日（边界两侧用 0.01 分的安全间隔；AXACT 等号在 spec.test 的 applyHysteresis 单测里验证）
  const pcts = [65, 55, 57, 50 + 0.75 * s - 0.01, 50 + 0.75 * s + 0.01, 50 + 0.25 * s + 0.01, 50 + 0.25 * s - 0.01, 90]
  const dates = pcts.map((_, i) => `D00${i + 1}`)
  const faVals: Record<string, FactorValue> = {}
  for (let i = 0; i < pcts.length; i++) faVals[dates[i]] = fv(pcts[i])
  const panel = mkPanel({ fa: faVals })
  const ctx: SignalContext = { overlayState: { D002: true } }
  const params = mkParams(['fa'], { standardization: 'rolling' })
  const { rows } = computeSignalSeries(panel, ctx, params, dates, 'main5')
  // D1：S=65 → Z=0.5195 ≥ 0.5 → 第 4 档（70%）
  assert.equal(rows[0].score, 65)
  assert.ok(Math.abs((rows[0].z as number) - 0.51954) < 1e-4)
  assert.equal(rows[0].m, 50)
  assert.equal(rows[0].s, s)
  assert.equal(rows[0].grade, 4)
  assert.equal(rows[0].gradePosition, 0.7)
  assert.equal(rows[0].carryUsed, false)
  // D2：S=55 → Z=0.173 ≤ 0.5−0.25 → 从第 4 档降回第 3 档（50%）；当日风控叠加触发 → 最终 40%
  assert.equal(rows[1].grade, 3)
  assert.equal(rows[1].gradePosition, 0.5)
  assert.equal(rows[1].overlayState, true)
  assert.equal(rows[1].overlayFactor, 0.8)
  assert.equal(rows[1].finalPosition, 0.4)
  // D3：S=57，Z=0.2425 在第 3 档内部，保持第 3 档
  assert.equal(rows[2].grade, 3)
  // D4：Z 略小于 0.75 → 仍第 3 档
  assert.equal(rows[3].grade, 3)
  // D5：Z 略高于 0.75（越过 上边界 0.5 + 0.25）→ 升到第 4 档
  assert.equal(rows[4].grade, 4)
  // D6：Z 略高于 0.25（不到下边界 0.5 − 0.25）→ 保持第 4 档
  assert.equal(rows[5].grade, 4)
  // D7：Z 略低于 0.25（越过下边界）→ 降回第 3 档
  assert.equal(rows[6].grade, 3)
  // D8：S=90 → Z=1.386 < 1.5，从第 3 档最多升一档 → 第 4 档（不会跳到第 5 档）
  assert.equal(rows[7].grade, 4)
  assert.equal(rows[7].finalPosition, 0.7)
})

test('风控叠加关闭（A1）时最终仓位 = 档位仓位，不改档位', () => {
  const panel = mkPanel({ fa: { D1: fv(65) } })
  const params = mkParams(['fa'], { overlay: { ...baselineParams('main5').overlay, enabled: false } })
  const { rows } = computeSignalSeries(panel, { overlayState: { D1: true } }, params, ['D1'], 'main5')
  assert.equal(rows[0].grade, 4)
  assert.equal(rows[0].overlayState, false)
  assert.equal(rows[0].overlayFactor, 1)
  assert.equal(rows[0].finalPosition, 0.7)
})

test('缺因子规则：可用因子数 < minNormalN 不出正常信号，沿用上一正常档位仓位并压到 50%；从未正常则 50%；滞回状态不因沿用改变', () => {
  const values: Record<string, Record<string, FactorValue>> = {}
  // D1：fa=65, fb=70, fc 缺失 → n=2 → S=67.5 → Z=0.606 → 第 4 档 70%
  values.D1 = { fa: fv(65, 'ok', 'D1'), fb: fv(70, 'ok', 'D1'), fc: fv(null, 'missing', null) }
  // D2：只有 fa → n=1 < 2 → 沿用 + 压 50%；风控叠加触发
  values.D2 = { fa: fv(60, 'ok', 'D2'), fb: fv(null, 'stale', 'D0'), fc: fv(null, 'missing', null) }
  // D3：全部 ok 都是 80 → n=3（与 D1 的 n=2 不同 → 查表 s=28.87/√3=16.668，m=50）→ Z=1.800 ≥ 1.75 → 从第 4 档升一档到第 5 档（用的仍是 D1 的第 4 档做滞回基准）
  values.D3 = { fa: fv(80, 'ok', 'D3'), fb: fv(80, 'ok', 'D3'), fc: fv(80, 'ok', 'D3') }
  const panel = mkPanel({ fa: Object.fromEntries(Object.entries(values).map(([d, v]) => [d, v.fa])), fb: Object.fromEntries(Object.entries(values).map(([d, v]) => [d, v.fb])), fc: Object.fromEntries(Object.entries(values).map(([d, v]) => [d, v.fc])) })
  const params = mkParams(['fa', 'fb', 'fc'], { minNormalN: 2 })
  const { rows } = computeSignalSeries(panel, { overlayState: { D2: true } }, params, ['D1', 'D2', 'D3'], 'main5')
  assert.equal(rows[0].grade, 4)
  assert.equal(rows[0].finalPosition, 0.7)
  assert.equal(rows[1].carryUsed, true)
  assert.equal(rows[1].score, null)
  assert.equal(rows[1].z, null)
  assert.equal(rows[1].grade, 4) // 沿用
  assert.equal(rows[1].gradePosition, 0.5) // 压到 50%
  assert.equal(rows[1].finalPosition, 0.4) // × 0.8 风控叠加
  assert.equal(rows[1].nAvailable, 1)
  assert.match(rows[1].reason, /因子不足/)
  assert.equal(rows[2].carryUsed, false)
  assert.equal(rows[2].grade, 5)
  assert.equal(rows[2].gradePosition, 0.9)
  assert.equal(rows[2].finalPosition, 0.9)
})

test('缺因子：从未出过正常信号时沿用仓位取 50%', () => {
  const panel = mkPanel({ fa: { D1: fv(60) }, fb: { D1: fv(null, 'window_unfull') }, fc: { D1: fv(null, 'missing') } })
  const { rows } = computeSignalSeries(panel, noOverlay, mkParams(['fa', 'fb', 'fc'], { minNormalN: 2 }), ['D1'], 'main5')
  assert.equal(rows[0].carryUsed, true)
  assert.equal(rows[0].grade, null)
  assert.equal(rows[0].finalPosition, 0.5)
})

test('rolling 标准化：不足 60 个同 n 决策日用表值；第 60 个起用最近 60 个的 S 中位数与样本标准差 (n−1)', () => {
  const n = 70
  const dates = Array.from({ length: n }, (_, i) => `D${String(i + 1).padStart(3, '0')}`)
  const S: number[] = []
  const faVals: Record<string, FactorValue> = {}
  for (let i = 0; i < n; i++) {
    const v = 38 + ((i * 7) % 25)
    S.push(v)
    faVals[dates[i]] = fv(v, 'ok', dates[i])
  }
  const panel = mkPanel({ fa: faVals }, dates)
  const { rows } = computeSignalSeries(panel, noOverlay, mkParams(['fa']), dates, 'main5')
  // 第 59 个（下标 58）：只有 59 个 → 表值
  assert.equal(rows[58].m, 50)
  assert.equal(rows[58].s, tableStd(1))
  assert.ok(Math.abs((rows[58].z as number) - (S[58] - 50) / tableStd(1)) < 1e-12)
  // 第 60 个（下标 59）：含当期恰好 60 个 → 滚动
  const w60 = S.slice(0, 60)
  const sorted = w60.slice().sort((a, b) => a - b)
  const med = (sorted[29] + sorted[30]) / 2
  const sd = sampleStd(w60)
  assert.ok(Math.abs((rows[59].m as number) - med) < 1e-12)
  assert.ok(Math.abs((rows[59].s as number) - sd) < 1e-12)
  assert.ok(Math.abs((rows[59].z as number) - (S[59] - med) / sd) < 1e-12)
  // 第 61 个：窗口为最近 60 个（丢掉第 1 个）
  const w61 = S.slice(1, 61)
  const sorted61 = w61.slice().sort((a, b) => a - b)
  const med61 = (sorted61[29] + sorted61[30]) / 2
  assert.ok(Math.abs((rows[60].m as number) - med61) < 1e-12)
  assert.ok(Math.abs((rows[60].s as number) - sampleStd(w61)) < 1e-12)
})

test('rolling 标准化：只与"可用因子数与当天相同"的决策日比较（n=2 的日子不混入 n=1 的历史）', () => {
  const panel = mkPanel({ fa: { D1: fv(60), D2: fv(70), D3: fv(55) }, fb: { D1: fv(60, 'ok'), D2: fv(null, 'missing'), D3: fv(0, 'ok') } })
  void panel
  const dates = ['D1', 'D2', 'D3']
  const { rows } = computeSignalSeries(
    mkPanel({ fa: { D1: fv(60), D2: fv(70), D3: fv(55) }, fb: { D1: fv(60), D2: fv(null, 'missing'), D3: fv(null, 'missing') } }),
    noOverlay,
    mkParams(['fa', 'fb'], { minNormalN: 1 }),
    dates,
    'main5',
  )
  // D1：n=2 → S=60；D2：n=1 → S=70（同 n=1 的决策日只有它自己 → 表值）；D3：n=1 → S=55（同 n=1 的有 D2、D3 两个，不足 60 → 仍表值）
  assert.equal(rows[0].nAvailable, 2)
  assert.equal(rows[0].m, 50)
  assert.equal(rows[0].s, tableStd(2))
  assert.equal(rows[1].nAvailable, 1)
  assert.equal(rows[1].m, 50)
  assert.equal(rows[1].s, tableStd(1))
  // D2 没有被当成"正常信号"改变档位之外的东西：档位按 D1 的第 4 档做滞回
  assert.equal(rows[0].grade, directGradeOf((60 - 50) / tableStd(2)))
})
function directGradeOf(z: number): number {
  if (z >= 1.5) return 5
  if (z >= 0.5) return 4
  if (z >= -0.5) return 3
  if (z >= -1.5) return 2
  return 1
}

test('标准化 table 模式（敏感性）：始终 m=50、s=查表', () => {
  const dates = Array.from({ length: 65 }, (_, i) => `D${String(i + 1).padStart(3, '0')}`)
  const fa: Record<string, FactorValue> = {}
  dates.forEach((d, i) => (fa[d] = fv(50 + (i % 20), 'ok', d)))
  const panel = mkPanel({ fa }, dates)
  const { rows } = computeSignalSeries(panel, noOverlay, mkParams(['fa'], { standardization: 'table' }), dates, 'main5')
  assert.equal(rows[64].m, 50)
  assert.equal(rows[64].s, tableStd(1))
})

test('权重（权重扰动）：S 为归一权重下的加权平均', () => {
  const panel = mkPanel({ fa: { D1: fv(80) }, fb: { D1: fv(20) } })
  const params = mkParams(['fa', 'fb'], { weights: [0.75, 0.25] })
  const { rows } = computeSignalSeries(panel, noOverlay, params, ['D1'], 'main5')
  assert.equal(rows[0].score, 65)
})

test('computeSignals(asof)：非决策日也给出"如果今天评估会在哪一档"，用最近决策日的历史与档位', () => {
  const panel = mkPanel({
    fa: { D1: fv(65, 'ok', 'D1'), MID: fv(45, 'ok', 'MID') },
  })
  const params = mkParams(['fa'], { lookbackDecisions: 60, standardization: 'rolling' })
  const all = ['D1', 'D2', 'D3']
  const row = computeSignals(panel, noOverlay, params, 'MID', all)
  assert.equal(row.asofDate, 'MID')
  assert.equal(row.nAvailable, 1)
  assert.equal(row.score, 45)
  assert.equal(row.m, 50)
  assert.equal(row.s, tableStd(1))
  // 历史决策日只有 D1（S=65 → 第 4 档 70%）；MID 的 Z=(45−50)/28.87=−0.173：从第 4 档降档需 ≤ 0.25 → 是 → 第 3 档
  assert.equal(row.grade, 3)
  assert.equal(row.gradePosition, 0.5)
  // 决策日本身就是该决策日的正式信号
  const d = computeSignals(panel, noOverlay, params, 'D1', all)
  assert.equal(d.grade, 4)
  assert.deepEqual(d.factorStatus, { fa: 'ok' })
  assert.equal(d.dataCutoff, 'D1')
})
