/** 块 bootstrap：3 个自然月一块、1,000 次、90% CI（确定性种子） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockBootstrapCI, buildMonthBlocks, quantile } from '../bootstrap'

function makeDates(months: number): string[] {
  // 每月 20 个“交易日”（YYYYMMDD 简化，仅用于切块）
  const out: string[] = []
  for (let m = 1; m <= months; m++) {
    for (let d = 1; d <= 20; d++) out.push(`2026${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`)
  }
  return out
}

test('按自然月每 3 个月切块（最后不足 3 个月也成块）', () => {
  const dates = makeDates(7)
  const blocks = buildMonthBlocks(dates, 3)
  assert.equal(blocks.length, 3)
  assert.deepEqual(
    blocks.map((b) => b.length),
    [60, 60, 20],
  )
  // 块内索引连续、覆盖全部日期且不重不漏
  const flat = blocks.flat()
  assert.equal(flat.length, dates.length)
  assert.equal(flat[0], 0)
  assert.equal(flat[flat.length - 1], dates.length - 1)
  for (const b of blocks) for (let i = 1; i < b.length; i++) assert.equal(b[i], b[i - 1] + 1)
})

test('分位数线性插值', () => {
  assert.equal(quantile([0, 10, 20], 0.5), 10)
  assert.equal(quantile([0, 10, 20], 0), 0)
  assert.equal(quantile([0, 10, 20], 1), 20)
  assert.ok(Math.abs(quantile([0, 10], 0.05) - 0.5) < 1e-12)
})

test('两条净值完全相同 → 差值为 0、CI 为 [0, 0]', () => {
  const dates = makeDates(6)
  const eq: number[] = []
  let e = 1
  for (let i = 0; i < dates.length; i++) {
    e *= 1 + (i % 5 === 0 ? 0.01 : -0.002)
    eq.push(e)
  }
  const res = blockBootstrapCI(dates, eq, 1, eq, 1, { runs: 200, seed: 20261220 })
  assert.equal(res.method.blockMonths, 3)
  assert.equal(res.method.runs, 200)
  assert.equal(res.method.blocks, 2)
  assert.equal(res.ci.annReturnDiff.low, 0)
  assert.equal(res.ci.annReturnDiff.high, 0)
  assert.equal(res.ci.mddDiff.low, 0)
  assert.equal(res.ci.mddDiff.high, 0)
})

test('恒定日收益：块重采样不改变结果，CI 收敛到点估计；默认 1000 次、种子确定性', () => {
  const dates = makeDates(6)
  const mainEq: number[] = []
  const b2Eq: number[] = []
  let m = 1
  let b = 1
  for (let i = 0; i < dates.length; i++) {
    m *= 1.001
    b *= 1.0005
    mainEq.push(m)
    b2Eq.push(b)
  }
  const r1 = blockBootstrapCI(dates, mainEq, 1, b2Eq, 1, {})
  assert.equal(r1.method.runs, 1000)
  assert.equal(r1.method.seed, 20261220)
  assert.equal(r1.method.ciLevel, 0.9)
  assert.ok(r1.point.annReturnDiff > 0)
  assert.ok(Math.abs(r1.ci.annReturnDiff.low - r1.point.annReturnDiff) < 1e-9)
  assert.ok(Math.abs(r1.ci.annReturnDiff.high - r1.point.annReturnDiff) < 1e-9)
  assert.ok(Math.abs(r1.point.mddDiff) < 1e-12)
  // 同种子确定性
  const r2 = blockBootstrapCI(dates, mainEq, 1, b2Eq, 1, {})
  assert.deepEqual(r2.ci, r1.ci)
  // 不同种子的随机重采样（非恒定收益）给出有限区间；种子记录在方法里
  const noisyMain: number[] = []
  const noisyB2: number[] = []
  let x = 1
  let y = 1
  for (let i = 0; i < dates.length; i++) {
    x *= 1 + (i % 7 === 0 ? -0.02 : 0.001)
    y *= 1 + (i % 11 === 0 ? -0.03 : 0.0008)
    noisyMain.push(x)
    noisyB2.push(y)
  }
  const a = blockBootstrapCI(dates, noisyMain, 1, noisyB2, 1, { runs: 500, seed: 1 })
  const c = blockBootstrapCI(dates, noisyMain, 1, noisyB2, 1, { runs: 500, seed: 2 })
  assert.ok(a.ci.annReturnDiff.low < a.ci.annReturnDiff.high)
  assert.ok(a.ci.mddDiff.low <= a.ci.mddDiff.high)
  assert.equal(a.method.seed, 1)
  assert.equal(c.method.seed, 2)
})
