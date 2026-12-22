/** 阶段三面板纯逻辑：闸门模式、温度/色带/信号分类、刻度尺几何、判定摘要、格式化、理由、新鲜度 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bandOf,
  buildCriterion,
  buildReasons,
  buildRulerGeometry,
  computeFreshness,
  computeScoreStats,
  contributionOf,
  findExecutableWording,
  fmtCompactDate,
  fmtPercentile,
  fmtScore,
  formatFactorValue,
  overviewSections,
  resolvePositionMode,
  sanitizeResearchReason,
  signalOf,
  summarizeCriterion,
  temperatureOf,
  zToRulerPos,
} from '../shared/panel-logic'
import type { FactorSnapshot } from '../shared/panel-types'

test('闸门：只有 verdict_main_passed === true 才是完整模式；false / null / undefined 一律无仓位模式', () => {
  assert.equal(resolvePositionMode(true), 'full')
  assert.equal(resolvePositionMode(false), 'research')
  assert.equal(resolvePositionMode(null), 'research')
  assert.equal(resolvePositionMode(undefined), 'research')
  const r = overviewSections('research')
  assert.equal(r.positionHero, false)
  assert.equal(r.ruler, false)
  assert.equal(r.shift, false)
  assert.equal(r.positionTrend, false)
  assert.equal(r.scoreHero, true)
  assert.equal(r.verdictPanel, true)
  assert.equal(r.scoreTrend, true)
  assert.equal(r.factors, true)
  assert.equal(r.quickTiles, true)
  const f = overviewSections('full')
  assert.equal(f.positionHero, true)
  assert.equal(f.ruler, true)
  assert.equal(f.positionTrend, true)
  assert.equal(f.scoreHero, false)
  assert.equal(f.verdictPanel, false)
  assert.equal(f.scoreTrend, false)
})

test('综合分温度按 Z 的分布位置；色带按分位五档；信号按 60/40 分界', () => {
  assert.equal(temperatureOf(1.5)?.label, '极冷')
  assert.equal(temperatureOf(0.92)?.label, '偏冷')
  assert.equal(temperatureOf(0.5)?.label, '偏冷')
  assert.equal(temperatureOf(0.49)?.label, '中性')
  assert.equal(temperatureOf(-0.5)?.label, '中性')
  assert.equal(temperatureOf(-0.51)?.label, '偏热')
  assert.equal(temperatureOf(-1.5)?.label, '偏热')
  assert.equal(temperatureOf(-1.51)?.label, '极热')
  assert.equal(temperatureOf(null), null)
  assert.equal(temperatureOf(0.92)?.tone, 'cold')
  assert.equal(temperatureOf(-0.9)?.tone, 'warm')

  assert.equal(bandOf(80)?.band, 5)
  assert.equal(bandOf(79.9)?.band, 4)
  assert.equal(bandOf(60)?.band, 4)
  assert.equal(bandOf(40)?.band, 3)
  assert.equal(bandOf(20)?.band, 2)
  assert.equal(bandOf(19.9)?.band, 1)
  assert.equal(bandOf(20)?.tone, 'warm')
  assert.equal(bandOf(80)?.tone, 'cold')
  assert.equal(bandOf(null), null)

  // D9：因子分位五档用方向直白文案（冷/热只留给综合分温度）；内部 tone 映射不变
  assert.equal(bandOf(100)?.label, '强利多')
  assert.equal(bandOf(80)?.label, '强利多')
  assert.equal(bandOf(79.9)?.label, '利多')
  assert.equal(bandOf(60)?.label, '利多')
  assert.equal(bandOf(40)?.label, '中性')
  assert.equal(bandOf(20)?.label, '利空')
  assert.equal(bandOf(19.9)?.label, '强利空')
  assert.equal(bandOf(0)?.label, '强利空')
  for (const p of [99, 80, 79.9, 60, 40, 20, 19.9, 0]) {
    const lbl = bandOf(p)!.label
    assert.ok(!/[冷热]/.test(lbl), `因子方向词不得含冷/热：${lbl}`)
    assert.deepEqual(findExecutableWording(lbl), [], `方向词不得命中无仓位模式禁用词：${lbl}`)
  }
  assert.equal(bandOf(99)?.tone, 'cold')
  assert.equal(bandOf(19.9)?.tone, 'warm')
  assert.equal(temperatureOf(1.6)?.label, '极冷')
  assert.ok(!bandOf(99)?.label.includes('极冷'))

  assert.equal(signalOf(60), 'long')
  assert.equal(signalOf(59.9), 'neutral')
  assert.equal(signalOf(40), 'neutral')
  assert.equal(signalOf(39.9), 'short')
  assert.equal(signalOf(null), null)
  assert.equal(contributionOf(82), 32)
  assert.equal(contributionOf(35), -15)
  assert.equal(contributionOf(null), null)
})

test('刻度尺几何：m=50、s=12、综合分 61、第 4 档与设计原型一致', () => {
  const z = (61 - 50) / 12
  const geo = buildRulerGeometry({ score: 61, z, m: 50, s: 12, grade: 4 })
  // 阈值刻度：32 / 44 / 56 / 68 → 25% / 45% / 55% / 75%
  assert.deepEqual(
    geo.thresholds.map((t) => t.score),
    [32, 44, 56, 68],
  )
  assert.deepEqual(
    geo.thresholds.map((t) => Math.round(t.pos * 1000) / 1000),
    [0.25, 0.45, 0.55, 0.75],
  )
  // 滞回带各占相邻档带宽 1/4：20–30% / 40–47.5% / 52.5–60% / 70–80%
  assert.deepEqual(
    geo.hysteresisBands.map((h) => [Math.round(h.from * 10000) / 100, Math.round(h.to * 10000) / 100]),
    [
      [20, 30],
      [40, 47.5],
      [52.5, 60],
      [70, 80],
    ],
  )
  // 当前综合分 61 → Z = 0.9167 → 63.333%
  assert.ok(Math.abs(geo.currentPos - 0.6333333) < 1e-6)
  // 档位带与执行单点：1.5/3.5/5/7/9 成，不画在带中点
  assert.deepEqual(
    geo.tiers.map((t) => t.execPct),
    [15, 35, 50, 70, 90],
  )
  assert.deepEqual(
    geo.tiers.map((t) => t.label),
    ['1–2 成', '3–4 成', '5 成', '6–7 成', '8–9 成'],
  )
  assert.equal(geo.current.label, '6–7 成')
  assert.ok(Math.abs(geo.current.from - 0.55) < 1e-9 && Math.abs(geo.current.to - 0.75) < 1e-9)
  assert.equal(geo.tiers[3].current, true)
  assert.equal(geo.tiers[3].tooltip, '6–7 成 · 当前档位 · 综合分 56–68 · 回测单点 70%')
  // 距换档：升档线 68 + 0.25×12 = 71（差 10 分）；降档线 56 − 3 = 53（差 8 分）
  assert.ok(geo.upgrade)
  assert.ok(Math.abs(geo.upgrade!.score - 71) < 1e-9)
  assert.ok(Math.abs(geo.upgrade!.diff - 10) < 1e-9)
  assert.ok(Math.abs(geo.upgrade!.pos - 0.8) < 1e-9)
  assert.equal(geo.upgrade!.toLabel, '8–9 成')
  assert.ok(geo.downgrade)
  assert.ok(Math.abs(geo.downgrade!.score - 53) < 1e-9)
  assert.ok(Math.abs(geo.downgrade!.diff - 8) < 1e-9)
  assert.ok(Math.abs(geo.downgrade!.pos - 0.525) < 1e-9)
  assert.equal(geo.downgrade!.toLabel, '5 成')
  // 两侧含等号：Z 正好达到换档线时触发；换档线之下保持
  const atUpgrade = buildRulerGeometry({ score: 71, z: 71 / 12 - 50 / 12, m: 50, s: 12, grade: 4 })
  assert.ok(Math.abs(atUpgrade.upgrade!.diff) < 1e-9)
  const atDowngrade = buildRulerGeometry({ score: 53, z: (53 - 50) / 12, m: 50, s: 12, grade: 4 })
  assert.ok(Math.abs(atDowngrade.downgrade!.diff) < 1e-9)
})

test('刻度尺：第 1 档无降档线、第 5 档无升档线；Z 超 ±2.5 截断', () => {
  const g1 = buildRulerGeometry({ score: 25, z: -2.1, m: 50, s: 12, grade: 1 })
  assert.equal(g1.downgrade, null)
  assert.ok(g1.upgrade)
  assert.equal(g1.upgrade!.toLabel, '3–4 成')
  const g5 = buildRulerGeometry({ score: 85, z: 2.9, m: 50, s: 12, grade: 5 })
  assert.equal(g5.upgrade, null)
  assert.ok(g5.downgrade)
  assert.equal(g5.downgrade!.toLabel, '6–7 成')
  assert.equal(g5.currentPos, 0.95)
  assert.equal(zToRulerPos(-9), 0.05)
  assert.equal(zToRulerPos(-1.5), 0.25)
  assert.equal(zToRulerPos(-0.5), 0.45)
  assert.equal(zToRulerPos(0), 0.5)
  assert.equal(zToRulerPos(0.5), 0.55)
  assert.equal(zToRulerPos(2.5), 0.95)
})

test('因子当前值格式化（按各因子口径，单位分开）', () => {
  const erp = formatFactorValue('erp', 5.6812, { pe_ttm: 13.7643, y_10y: 1.584 })
  assert.equal(erp.valueText, '5.68')
  assert.equal(erp.valueUnit, '%')
  assert.ok(erp.valueSub.includes('PE 13.76'))
  const bond = formatFactorValue('bond_yield_10y_trend', 0.0975, { y_10y: 1.584, y_10y_t63: 1.6815 })
  assert.equal(bond.valueText, '−9.8')
  assert.equal(bond.valueUnit, 'bp')
  const margin = formatFactorValue('margin_sentiment', -2.408, { ratio_pct: 2.408, rzye_yi: 21071, float_mv_yi: 874940 })
  assert.equal(margin.valueText, '2.41')
  assert.equal(margin.valueUnit, '%')
  assert.ok(margin.valueSub.includes('2.11 万亿'))
  const pmi = formatFactorValue('pmi', 49.3, { period: '2026-10' })
  assert.equal(pmi.valueText, '49.3')
  assert.equal(pmi.valueUnit, '')
  assert.equal(pmi.valueSub, '2026-10 期')
  const ppi = formatFactorValue('ppi_yoy', 5.7, { period: '2026-10' })
  assert.equal(ppi.valueText, '5.7')
  assert.equal(ppi.valueUnit, '%')
  const afre = formatFactorValue('afre_impulse', -1.3, { period: '2026-10' })
  assert.equal(afre.valueText, '−1.3')
  assert.equal(afre.valueUnit, 'pp')
  assert.equal(formatFactorValue('erp', null, null).valueText, '—')
})

test('判定摘要从 detail 解析为列表右对齐短句（真实正式回测文本）', () => {
  assert.equal(summarizeCriterion('1_mdd_lt_B2_and_B1', '主策略最大回撤 18.91%；B2 19.49%；B1 40.15%', true), '18.91% < 19.49%')
  assert.equal(summarizeCriterion('2_calmar_gt_B2', '主策略 Calmar 0.160；B2 0.185', false), '0.160 < 0.185')
  const s3 =
    '敏感性 11 项中未同时满足第 1、2 条的有 10 项（最多允许 1 项）：thresholds_0.4_1.2、thresholds_0.6_1.8、pit_k3、pit_k5、standardization_table、execution_open、cost_0.05pct、ma_five_below、dividend_0、dividend_3pct；权重扰动 3/200 满足（要求 ≥ 190）'
  assert.equal(summarizeCriterion('3_sensitivity_robust', s3, false), '11 项中 10 项未满足（允许 1 项）；权重扰动 3/200（要求 ≥ 190）')
  const s4 =
    '去掉 erp: MDD 18.91% < B2 19.49%；去掉 bond_yield_10y_trend: MDD 20.15% ≥ B2 19.49%；去掉 pmi: MDD 17.67% < B2 19.49%；去掉 ppi_yoy: MDD 19.41% < B2 19.49%；去掉 margin_sentiment: MDD 22.04% ≥ B2 19.49%'
  assert.equal(summarizeCriterion('4_leave_one_out_mdd_lt_B2', s4, false), '去掉 10Y 趋势、两融后超限')
  assert.equal(
    summarizeCriterion('5_out_of_sample', '样本外 20240102~20261130：最大回撤 10.13% vs B2 11.41%；Calmar 0.420 vs B2 0.491', false),
    'Calmar 0.420 < 0.491',
  )
  assert.equal(summarizeCriterion('increment_keep_afre', '六因子相对五因子……保留社融（六因子）', true), '保留社融（六因子）')
  const c = buildCriterion('2_calmar_gt_B2', '主策略 Calmar 0.160；B2 0.185', false)
  assert.equal(c.label, 'Calmar 高于 B2')
  assert.equal(c.brief, '0.160 < 0.185')
  assert.equal(c.passed, false)
})

test('无仓位模式：signal_log.reason 去执行化后不含可执行口吻', () => {
  const reason =
    '综合分 50.6，Z 0.18（m 49.1，s 8.2）；档位 3：执行 50%（5 成）；主要支撑：PPI 同比分位 99%、10Y 国债收益率趋势分位 62%；风控叠加触发，仓位 ×0.8'
  const clean = sanitizeResearchReason(reason)
  assert.deepEqual(findExecutableWording(clean), [])
  assert.ok(clean.includes('综合分 50.6'))
  assert.ok(clean.includes('主要支撑'))
  assert.ok(clean.includes('风控叠加触发'))
  const carry = sanitizeResearchReason('因子不足（5/6）：不出正常信号，沿用上一档仓位并封顶 50%，风控叠加触发 ×0.8')
  assert.deepEqual(findExecutableWording(carry), [])
  assert.ok(carry.includes('沿用上次正常信号'))
  assert.deepEqual(findExecutableWording(sanitizeResearchReason('综合分 66.8，Z 1.48（m 46.3，s 13.9）；档位 4：执行 70%（6–7 成）；主要支撑：PPI 同比分位 99%；风控叠加未触发')), [])
})

test('为什么：取分位最高两个与最低一个；方向词按分位五档；不足时给出平实说明', () => {
  const mk = (factorName: string, nameZh: string, percentile: number): FactorSnapshot => ({
    factorName,
    nameZh,
    category: '',
    direction: '',
    directionHint: '',
    freq: 'D',
    windowN: 750,
    windowLabel: '',
    historyStart: null,
    sourceRef: '',
    calcNote: '',
    rawValue: 1,
    percentile,
    status: 'ok',
    dataDate: '2026-11-30',
    tradeDate: '2026-11-30',
    detail: null,
    valueText: '1.00',
    valueUnit: '%',
    valueSub: '',
    percentileText: fmtPercentile(percentile),
    percentileBand: bandOf(percentile)?.band ?? null,
    percentileTone: bandOf(percentile)?.tone ?? 'muted',
    bandLabel: bandOf(percentile)?.label ?? null,
    signal: signalOf(percentile),
    contribution: contributionOf(percentile),
    weight: 1 / 6,
    notes: [],
  })
  const factors = [
    mk('erp', '股债利差 ERP', 82),
    mk('bond_yield_10y_trend', '10Y 国债收益率趋势', 78),
    mk('margin_sentiment', '两融情绪', 35),
    mk('afre_impulse', '社融脉冲', 64),
    mk('pmi', 'PMI', 55),
    mk('ppi_yoy', 'PPI 同比', 52),
  ]
  const r = buildReasons(factors)
  assert.equal(r.lead, '估值与利率下行支撑，两融热度压制。')
  assert.ok(r.lead.length <= 40)
  assert.deepEqual(
    r.items.map((i) => i.factorName),
    ['erp', 'bond_yield_10y_trend', 'margin_sentiment'],
  )
  assert.deepEqual(
    r.items.map((i) => i.effect),
    ['强利多', '利多', '利空'],
  )
  assert.equal(r.items[0].tone, 'cold')
  assert.equal(r.items[2].tone, 'warm')
  const allMid = buildReasons([mk('pmi', 'PMI', 50), mk('ppi_yoy', 'PPI 同比', 48)])
  assert.ok(allMid.lead.length > 0)
  // 只有利多 / 只有利空时的说明用方向词，不出现因子冷/热
  const onlySupport = buildReasons([mk('erp', '股债利差 ERP', 82), mk('pmi', 'PMI', 50)])
  assert.ok(onlySupport.lead.includes('暂无利空因子'))
  assert.ok(!/[偏极][冷热]因子/.test(onlySupport.lead))
  const onlyPressure = buildReasons([mk('margin_sentiment', '两融情绪（反向）', 35), mk('pmi', 'PMI', 50)])
  assert.ok(onlyPressure.lead.includes('暂无利多因子'))
  assert.ok(!/[偏极][冷热]因子/.test(onlyPressure.lead))
})

test('综合分近 5 年位置与数据新鲜度', () => {
  const st = computeScoreStats([10, 20, 30, 40], 30)
  assert.equal(st.percentile, 62.5)
  assert.equal(st.median, 25)
  assert.equal(st.count, 4)
  const st2 = computeScoreStats([50, 50, 50], 50)
  assert.equal(st2.percentile, 50)
  assert.equal(computeScoreStats([], 1).percentile, null)

  const now = new Date(2026, 11, 21, 10, 0, 0)
  assert.equal(computeFreshness('2026-12-21', now).level, 'fresh')
  assert.equal(computeFreshness('2026-12-21', now).ageDays, 0)
  assert.equal(computeFreshness('2026-12-15', now).level, 'stale')
  assert.equal(computeFreshness('2026-12-01', now).level, 'error')
  assert.equal(computeFreshness(null, now).level, 'error')
  assert.equal(fmtCompactDate('20261130'), '2026-11-30')
  assert.equal(fmtCompactDate('2026-10'), '2026-10')
  assert.equal(fmtScore(50.555), '50.6')
  assert.equal(fmtPercentile(37.53), '38%')
})

test('v2 三态展示辅助：参考仓位与判定摘要（factor-spec-v2 §7）', () => {
  const { v2CriterionBrief, v2ReferencePositionCheng, executableLayerLabel } = require('../shared/panel-logic') as typeof import('../shared/panel-logic')
  assert.equal(v2ReferencePositionCheng('candidate', false), 5)
  assert.equal(v2ReferencePositionCheng('candidate', true), 4)
  assert.equal(v2ReferencePositionCheng('b2_fallback', true), 5)
  assert.ok(executableLayerLabel('candidate').includes('MA200'))
  assert.ok(executableLayerLabel('b2_fallback').includes('纯固定五成'))
  assert.equal(v2CriterionBrief('v2_1_mdd_lt_B2_and_B1', null, ''), '—')
  assert.equal(v2CriterionBrief('v2_1_mdd_lt_B2_and_B1', true, '候选最大回撤 18.31%；B2 19.49%；B1 40.15%（要求候选同时小于 B2 与 B1）'), '18.31% < B2 19.49% < B1 40.15%')
  assert.equal(v2CriterionBrief('v2_2_calmar_gt_B2', true, '候选 Calmar 0.190；B2 0.185（要求候选严格高于 B2）'), '0.190 > 0.185')
  assert.equal(v2CriterionBrief('v2_3_sensitivity_robust', false, '敏感性 10 项中不满足「…」的有 2 项（最多允许 1 项）：a'), '2 项不满足（允许 1 项）')
  assert.equal(
    v2CriterionBrief('v2_4_bootstrap', true, '年化差（候选−B2）90% CI [−0.93pp, +0.73pp]，要求下界 ≥ −1.00pp：满足；回撤差（候选−B2）90% CI [−5.07pp, −0.24pp]，要求上界 < 0：满足'),
    '年化 [−0.93pp, +0.73pp] · 回撤 [−5.07pp, −0.24pp]',
  )
  assert.equal(v2CriterionBrief('v2_5_ticker_switch', true, '510050.SH：满足；510880.SH：满足'), '510050 · 510880 均满足')
})
