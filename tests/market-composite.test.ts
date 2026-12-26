/** 市场温度综合评分 + 值博率（item 31）：变换/权重/门控/分带赔率/真实库复现 + 反向检查 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import {
  BOOTSTRAP_SEED,
  COMPOSITE_CREDIT_GATE,
  computeMarketComposite,
  mtBiasFromCalendar,
  mtClampScore,
  mtMonthEnds,
  mtRollingPct,
  PyRandom,
  type MarketCompositeInput,
} from '../shared/market-temp-composite'
import { loadMarketTemp } from '../electron/market-temp-data'
import { canonicalDbPath } from '../shared/app-paths'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function months(count: number, startY = 2020, startM = 1): Array<{ ym: string; day: string }> {
  const out: Array<{ ym: string; day: string }> = []
  for (let i = 0; i < count; i++) {
    const total = startY * 12 + (startM - 1) + i
    const y = Math.floor(total / 12)
    const m = (total % 12) + 1
    out.push({ ym: `${y}${pad2(m)}`, day: `${y}${pad2(m)}28` })
  }
  return out
}

function syntheticInput(opts: { creditHigh: boolean }): MarketCompositeInput {
  const ms = months(61)
  const calendar = ms.map((m) => m.day)
  const turnoverDaily: Record<string, number> = {}
  const belowDaily: Record<string, number> = {}
  const pb300Daily: Record<string, number> = {}
  const creditDaily: Record<string, number> = {}
  const erpMonthly: Record<string, number> = {}
  const newfundMonthly: Record<string, number> = {}
  ms.forEach((m, i) => {
    turnoverDaily[m.day] = i + 1
    belowDaily[m.day] = i + 1
    pb300Daily[m.day] = 100 - i
    creditDaily[m.day] = opts.creditHigh && i === ms.length - 1 ? 1.5 : 0.2 + i * 0.001
    erpMonthly[m.ym] = i + 1
    newfundMonthly[m.ym] = 100 - i
  })
  return {
    calendar,
    turnoverDaily,
    belowDaily,
    creditDaily,
    pb300Daily,
    close985Daily: {},
    close300Daily: {},
    erpMonthly,
    newfundMonthly,
    etfCloseDaily: {},
    etfAdjDaily: {},
    latestDataDate: ms[ms.length - 1].day,
  }
}

test('变换：全指乖离 clamp(50−1.5×BIAS)、滚动 60 月中位秩分位（含反向）与月历月末', () => {
  assert.equal(mtClampScore(-20), 80)
  assert.equal(mtClampScore(0), 50)
  assert.equal(mtClampScore(25), 12.5)
  assert.equal(mtClampScore(-100), 100) // clamp 下限
  assert.equal(mtClampScore(100), 0) // clamp 上限

  // 月历月末：每月最后一个开市日
  assert.deepEqual(
    mtMonthEnds(['20260102', '20260130', '20260202', '20260227', '20260302', '20260331']),
    ['20260130', '20260227', '20260331'],
  )
  // 60 月窗口不足不输出；满 60 后为窗口内中位秩（含当前）
  const vals: Record<string, number> = {}
  for (let i = 1; i <= 61; i++) vals[`${2000 + Math.floor((i - 1) / 12)}${pad2(((i - 1) % 12) + 1)}28`] = i
  const pct = mtRollingPct(vals, false)
  const keys = Object.keys(pct).sort()
  assert.equal(keys.length, 2) // 第 60、61 个观测起才有值
  assert.ok(Math.abs(pct[keys[0]] - (59 + 0.5) / 60 * 100) < 1e-9)
  assert.ok(Math.abs(pct[keys[1]] - (59 + 0.5) / 60 * 100) < 1e-9)
  const rev = mtRollingPct(vals, true)
  assert.ok(Math.abs(rev[keys[1]] - (100 - pct[keys[1]])) < 1e-9)

  // BIAS250 日频：前 249 日无值；第 250 日为 0；起点前数据不计入
  const cal = Array.from({ length: 251 }, (_, i) => `2026${String(i + 1).padStart(3, '0')}`) // 仅占位顺序，mtBias 不解析日期
  const closes = Object.fromEntries(cal.map((d) => [d, 100]))
  const bias = mtBiasFromCalendar(closes, cal, '00000000')
  assert.equal(Object.keys(bias).length, 2)
  assert.equal(bias[cal[249]], 0)
  assert.equal(bias[cal[250]], 0)
})

test('Python random.Random(20261226) MT19937 兼容（bootstrap 可复现研究 CI）', () => {
  const a = new PyRandom(BOOTSTRAP_SEED)
  assert.deepEqual(
    Array.from({ length: 8 }, () => a.randrange(23)),
    [5, 20, 22, 3, 13, 9, 16, 20],
  )
  const b = new PyRandom(BOOTSTRAP_SEED)
  assert.deepEqual(
    Array.from({ length: 8 }, () => b.randrange(22)),
    [5, 20, 3, 13, 9, 16, 20, 12],
  )
})

test('门控 OFF 不计入加权分母：信用利差 <1.0pp 时 OFF，≥1.0pp 时激活权重 0.25 且分母 4.75→5.0', () => {
  const low = computeMarketComposite(syntheticInput({ creditHigh: false }))
  assert.ok(low)
  const spreadLow = low!.items.find((it) => it.key === 'spread')!
  assert.equal(spreadLow.gate, 'OFF')
  assert.equal(spreadLow.gateOn, false)
  assert.equal(spreadLow.weighted, null)
  assert.equal(spreadLow.share, null)
  assert.ok(spreadLow.score !== null && Number.isFinite(spreadLow.score)) // 当前读数仍展示（不计入）
  assert.ok(Math.abs(low!.totalWeight - 4.75) < 1e-12)
  const activeLow = low!.items.filter((it) => it.gateOn && it.weight > 0 && it.score !== null)
  assert.equal(activeLow.length, 5)
  const sumLow = activeLow.reduce((s, it) => s + it.weight * (it.score as number), 0)
  assert.ok(Math.abs(low!.score - sumLow / 4.75) < 1e-12)
  for (const it of activeLow) {
    assert.ok(Math.abs((it.weighted as number) - it.weight * (it.score as number)) < 1e-12)
    assert.ok(Math.abs((it.share as number) - (it.weighted as number) / 4.75) < 1e-12)
  }
  // 饱和（股息 ERP）与降权（新发）仍计入
  assert.equal(low!.items.find((it) => it.key === 'diverp')!.gate, '饱和')
  assert.equal(low!.items.find((it) => it.key === 'diverp')!.gateOn, true)
  assert.equal(low!.items.find((it) => it.key === 'newfund')!.gate, '降权')
  assert.equal(low!.items.find((it) => it.key === 'newfund')!.gateOn, true)
  assert.equal(low!.items.find((it) => it.key === 'buyback')!.gate, '0权')
  assert.equal(low!.items.find((it) => it.key === 'buyback')!.gateOn, false)

  const high = computeMarketComposite(syntheticInput({ creditHigh: true }))
  assert.ok(high)
  const spreadHigh = high!.items.find((it) => it.key === 'spread')!
  assert.equal(spreadHigh.gate, 'on')
  assert.equal(spreadHigh.gateOn, true)
  assert.ok(spreadHigh.weighted !== null && spreadHigh.share !== null)
  assert.ok(Math.abs(high!.totalWeight - 5.0) < 1e-12)
  assert.ok(Math.abs(COMPOSITE_CREDIT_GATE - 1.0) < 1e-12)
  const sumHigh = high!.items
    .filter((it) => it.gateOn && it.weight > 0 && it.score !== null)
    .reduce((s, it) => s + it.weight * (it.score as number), 0)
  assert.ok(Math.abs(high!.score - sumHigh / 5.0) < 1e-12)
  assert.ok(high!.score > low!.score) // 高利差（危机/压力）给冷分，拉高综合分
})

test('真实库冒烟与基准复现（asOf=2026-11-30 时核对 69.2 / 2.94:1 / 2.47:1；后续月份只做不变量断言）', (t) => {
  const dbPath = canonicalDbPath()
  if (!fs.existsSync(dbPath)) {
    t.skip(`权威库不存在：${dbPath}`)
    return
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const p = loadMarketTemp(db, new Date(2026, 11, 26, 20, 30, 0))
    const c = p.composite
    assert.ok(c, '真实库应输出 composite')
    // ---- 通用不变量（任意月末数据追加后都应成立） ----
    assert.equal(c!.method, 'W_salience')
    assert.equal(c!.methodNote, '评分口径：月末决策日 · 60个月末分位 · 按月跳档')
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(c!.asOf))
    assert.ok(c!.score >= 0 && c!.score <= 100)
    assert.equal(c!.items.length, 9)
    const weights: Record<string, number> = {
      break: 2.0,
      bias: 2.0,
      turnover: 1.0,
      pb: 1.0,
      sentinel: 1.0,
      diverp: 0.5,
      spread: 0.25,
      newfund: 0.25,
      buyback: 0.0,
    }
    const byKey = Object.fromEntries(c!.items.map((it) => [it.key, it]))
    for (const [k, w] of Object.entries(weights)) {
      const it = byKey[k]
      assert.ok(it, `缺少分项 ${k}`)
      assert.equal(it.weight, w)
      assert.ok(['on', 'OFF', '饱和', '降权', '0权'].includes(it.gate))
      assert.equal(it.gateOn, it.gate === 'on' || it.gate === '饱和' || it.gate === '降权')
      if (it.gateOn && it.weight > 0 && it.score !== null) {
        assert.ok(it.score >= 0 && it.score <= 100)
        assert.ok(Math.abs((it.weighted as number) - it.weight * it.score) < 1e-9)
        assert.ok(Math.abs((it.share as number) * c!.totalWeight - (it.weighted as number)) < 1e-9)
      } else {
        assert.equal(it.weighted, null)
        assert.equal(it.share, null)
      }
    }
    // 固定权重语义：饱和/降权/0权
    assert.equal(byKey.diverp.gate, '饱和')
    assert.equal(byKey.diverp.gateOn, true)
    assert.equal(byKey.diverp.saturated, true)
    assert.equal(byKey.newfund.gate, '降权')
    assert.equal(byKey.newfund.gateOn, true)
    assert.equal(byKey.buyback.gate, '0权')
    assert.equal(byKey.buyback.gateOn, false)
    assert.equal(byKey.buyback.score, null)
    // 分项 share 之和 = 综合分（贡献点数）；有效权重与综合分一致
    const shareSum = c!.items.reduce((s, it) => s + (it.share ?? 0), 0)
    assert.ok(Math.abs(shareSum - c!.score) < 1e-9)
    const active = c!.items.filter((it) => it.gateOn && it.weight > 0 && it.score !== null)
    const wsum = active.reduce((s, it) => s + it.weight, 0)
    assert.ok(Math.abs(c!.totalWeight - wsum) < 1e-12)
    assert.equal(c!.activeItems, active.length)
    const manualScore = active.reduce((s, it) => s + it.weight * (it.score as number), 0) / wsum
    assert.ok(Math.abs(c!.score - manualScore) < 1e-9)
    // 值博率结构不变量（历史同带 [floor10, floor10+10)；样本内 ≤2023-12-29；非承诺声明）
    const vb = c!.valueBet
    assert.deepEqual(vb.band, [Math.floor(c!.score / 10) * 10, Math.floor(c!.score / 10) * 10 + 10])
    assert.equal(vb.cutoff, '2023-12-29')
    assert.match(vb.disclaimer, /历史条件赔率 · 非预测非承诺/)
    assert.match(vb.disclaimer, /不构成买卖依据/)
    assert.equal(vb.rows.length, 2)
    for (const r of vb.rows) {
      assert.ok(r.n >= 0)
      if (r.n > 0) {
        assert.ok(r.p !== null && r.p >= 0 && r.p <= 1)
        assert.ok(r.pCi !== null && r.pCi[0] <= r.p && r.p <= r.pCi[1])
      }
      if (r.odds !== null) {
        assert.ok(r.odds > 0)
        assert.ok(r.oddsCi !== null && r.oddsCi[0] <= r.odds && r.odds <= r.oddsCi[1])
      }
      assert.equal(r.sampleLevel, r.n >= 20 ? 'ok' : r.n >= 10 ? 'few' : 'event')
    }
    // episode 固定 4 项 + 分离度结构
    assert.deepEqual(
      c!.episodes.map((e) => [e.date, e.good]),
      [
        ['2018-10', true],
        ['2015-06', true],
        ['2021-02', false],
        ['2024-09', false],
      ],
    )
    assert.ok(c!.separation.nBottom <= 5 && c!.separation.nTop <= 2)

    // ---- 基准日 2026-11-30 的精确复现（全部为冻结研究读数） ----
    if (c!.asOf === '2026-11-30') {
      assert.equal(c!.asOf, '2026-11-30')
      assert.ok(Math.abs(c!.score - 69.22300641865216) < 1e-6, `score=${c!.score}`)
      assert.ok(Math.abs(c!.score - 69.2) < 0.05)
      assert.ok(Math.abs(c!.scoreEqual - 69.8233577771585) < 1e-6)
      assert.equal(c!.label, '偏冷 · 机会区域')
      assert.equal(c!.labelTone, 'cold')
      assert.match(c!.sem, /−14\.3/)
      assert.ok(!c!.sem.includes('-14.3'))
      assert.match(c!.caveat, /饱和\/失真项（股息 ERP、新发）抬升/)
      assert.match(c!.weightNote, /权合 6\.75/)
      assert.ok(Math.abs(c!.totalWeight - 6.75) < 1e-12)
      assert.equal(c!.activeItems, 6)
      assert.ok(Math.abs((byKey.break.score as number) - 94.16666666666667) < 1e-6)
      assert.ok(Math.abs((byKey.bias.score as number) - 71.44014666295104) < 1e-6)
      assert.ok(Math.abs((byKey.turnover.score as number) - 14.166666666666671) < 1e-6)
      assert.ok(Math.abs((byKey.pb.score as number) - 54.16666666666667) < 1e-6)
      assert.ok(Math.abs((byKey.sentinel.score as number) - 55.89999524179919) < 1e-6)
      assert.ok(Math.abs((byKey.diverp.score as number) - 85.83333333333333) < 1e-6)
      assert.ok(Math.abs((byKey.spread.score as number) - 12.5) < 1e-6)
      assert.ok(Math.abs((byKey.newfund.score as number) - 99.16666666666667) < 1e-6)
      assert.equal(byKey.sentinel.gate, 'OFF')
      assert.equal(byKey.sentinel.gateOn, false)
      assert.equal(byKey.spread.gate, 'OFF')
      assert.equal(byKey.spread.gateOn, false)
      assert.equal(byKey.newfund.asOf, '2026-10-30')
      const r6 = vb.rows.find((r) => r.horizon === '6m')!
      const r12 = vb.rows.find((r) => r.horizon === '12m')!
      assert.deepEqual(vb.band, [60, 70])
      assert.equal(r6.n, 23)
      assert.equal(r12.n, 22)
      assert.ok(Math.abs((r6.p as number) - 0.6086956521739131) < 1e-9)
      assert.ok(Math.abs((r12.p as number) - 0.6818181818181818) < 1e-9)
      assert.ok(Math.abs((r6.odds as number) - 2.94219439374278) < 1e-6)
      assert.ok(Math.abs((r12.odds as number) - 2.470452083013855) < 1e-6)
      assert.equal((r6.odds as number).toFixed(2), '2.94')
      assert.equal((r12.odds as number).toFixed(2), '2.47')
      assert.ok(Math.abs((r6.oddsCi as [number, number])[0] - 1.4205403784147477) < 1e-6)
      assert.ok(Math.abs((r6.oddsCi as [number, number])[1] - 7.166441668167053) < 1e-6)
      assert.ok(Math.abs((r12.oddsCi as [number, number])[0] - 1.3896050000565516) < 1e-6)
      assert.ok(Math.abs((r12.oddsCi as [number, number])[1] - 4.704889702316693) < 1e-6)
      assert.ok(Math.abs((r6.pCi as [number, number])[0] - 0.43478260869565216) < 1e-9)
      assert.ok(Math.abs((r6.pCi as [number, number])[1] - 0.8260869565217391) < 1e-9)
      assert.equal(r6.sampleLevel, 'ok')
      assert.equal(r12.sampleLevel, 'ok')
      const ep = Object.fromEntries(c!.episodes.map((e) => [e.date, e]))
      assert.equal((ep['2018-10'].score as number).toFixed(1), '84.4')
      assert.equal((ep['2015-06'].score as number).toFixed(1), '8.8')
      assert.equal((ep['2021-02'].score as number).toFixed(1), '41.7')
      assert.equal((ep['2024-09'].score as number).toFixed(1), '43.7')
      assert.equal((c!.separation.value as number).toFixed(1), '47.4')
      assert.equal(c!.separation.nBottom, 5)
      assert.equal(c!.separation.nTop, 2)
    }
  } finally {
    db.close()
  }
})

test('综合分/值博率文案不含交易导向或预测词；固定非承诺声明/口径注记/权重门控标注存在', (t) => {
  const dbPath = canonicalDbPath()
  if (!fs.existsSync(dbPath)) {
    t.skip('权威库不存在')
    return
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const p = loadMarketTemp(db, new Date(2026, 11, 26, 20, 30, 0))
    const c = p.composite!
    const texts = [
      c.label,
      c.sem,
      c.indep,
      c.caveat,
      c.weightNote,
      c.methodNote,
      c.valueBet.bandLabel,
      c.valueBet.disclaimer,
    ]
    for (const it of c.items) texts.push(it.name, it.gate, it.cond ?? '')
    for (const e of c.episodes) texts.push(e.tag, e.note)
    for (const s of p.summary) texts.push(s.label, s.region)
    const joined = texts.filter(Boolean).join('\n')
    const forbidden = /利多|利空|档位|建议|仓位|买入|卖出|加仓|减仓|清仓|抄底|逃顶|必涨|必跌|即将反转|预示/
    const hit = joined.match(forbidden)
    assert.equal(hit, null, `综合分文案不得含交易导向/预测词：${hit?.[0]}`)
    assert.match(c.valueBet.disclaimer, /非预测非承诺/)
    assert.match(c.valueBet.disclaimer, /不构成买卖依据/)
    // 权重/门控/饱和标注数据齐备
    assert.match(c.weightNote, /W_salience/)
    assert.equal(c.methodNote, '评分口径：月末决策日 · 60个月末分位 · 按月跳档')
    assert.match(c.items.find((i) => i.key === 'diverp')!.cond ?? '', /饱和/)
    assert.match(c.items.find((i) => i.key === 'newfund')!.cond ?? '', /滞后/)
    assert.match(c.items.find((i) => i.key === 'buyback')!.cond ?? '', /0权|不出|不采纳/)
    assert.match(c.items.find((i) => i.key === 'sentinel')!.cond ?? '', /OFF|−5pp|−5\.0pp/)
    assert.match(c.items.find((i) => i.key === 'spread')!.cond ?? '', /1\.0pp/)
    // 页面源固定文案（含本次口径注记/粒度标签/换手方向注记）
    const src = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'modules', 'Market.tsx'), 'utf8')
    assert.match(src, /市场综合评分/)
    assert.match(src, /W_salience · 月末 · 冷=高分/)
    assert.match(src, /comp\.methodNote/)
    assert.match(src, /mt-method-note/)
    assert.match(src, /日频 · 5年分位/)
    assert.match(src, /月频 · 全历史/)
    assert.match(src, /换手越低越冷；破净率越高越冷/)
    assert.match(src, /历史条件赔率|vb\.disclaimer/)
    assert.match(src, /mt-decl/)
    assert.match(src, /分项贡献/)
    assert.match(src, /episode 对照/)
    assert.match(src, /分离度/)
    assert.ok(!/stateMode/.test(src), '市场温度页三态无差异')
  } finally {
    db.close()
  }
})
