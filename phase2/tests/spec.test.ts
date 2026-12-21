/** factor-spec-v1 的档位边界、直接定档、滞回（含两侧等号）与查表标准差 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GRADE_POSITIONS, applyHysteresis, directGrade, gradeBounds, paramsHash, canonicalJson, tableStd } from '../spec'

const T = { inner: 0.5, outer: 1.5, hysteresis: 0.25 }

test('查表标准差：n=4/5/6 用规格表值 14.4 / 12.9 / 11.8；其余用 28.87/√n', () => {
  assert.equal(tableStd(4), 14.4)
  assert.equal(tableStd(5), 12.9)
  assert.equal(tableStd(6), 11.8)
  assert.ok(Math.abs(tableStd(2) - 28.87 / Math.sqrt(2)) < 1e-12)
})
test('执行仓位档位：15% / 35% / 50% / 70% / 90%', () => {
  assert.deepEqual([...GRADE_POSITIONS], [0.15, 0.35, 0.5, 0.7, 0.9])
  assert.deepEqual(gradeBounds(T), [-1.5, -0.5, 0.5, 1.5])
})

test('直接定档：边界含左不含右（Z ≥ 1.5 → 5；0.5 ≤ Z < 1.5 → 4；…；Z < −1.5 → 1）', () => {
  assert.equal(directGrade(1.5, T), 5)
  assert.equal(directGrade(1.499999, T), 4)
  assert.equal(directGrade(0.5, T), 4)
  assert.equal(directGrade(0.499999, T), 3)
  assert.equal(directGrade(-0.5, T), 3)
  assert.equal(directGrade(-0.500001, T), 2)
  assert.equal(directGrade(-1.5, T), 2)
  assert.equal(directGrade(-1.500001, T), 1)
  assert.equal(directGrade(-2.6, T), 1)
})

test('滞回：规格 §4.4 的例子（m=50、s=12：第 3 档 44–56，升至 59；第 4 档 56–68 下边界 56，降至 53）', () => {
  const s = 12
  const z = (S: number): number => (S - 50) / s
  // 第 3 档：Z 0.6667 < 0.5+0.25 → 保持
  assert.equal(applyHysteresis(3, z(58), T), 3)
  // 61 → Z 0.9167 ≥ 0.5+0.25 → 升到第 4 档
  assert.equal(applyHysteresis(3, z(61), T), 4)
  // 第 4 档：53 → Z 0.25 ≤ 0.5−0.25，恰等于含等号 → 降回第 3 档
  assert.equal(applyHysteresis(4, z(53), T), 3)
  // 53.1 → Z 0.2583 > 0.25 → 保持第 4 档
  assert.equal(applyHysteresis(4, z(53.1), T), 4)
})

test('滞回：各档上下边界与两侧含等号', () => {
  assert.equal(applyHysteresis(1, -1.5 + 0.25, T), 2) // 第 1 档上边界 −1.5，升档需 ≥ −1.25（含）
  assert.equal(applyHysteresis(1, -1.25 - 1e-9, T), 1)
  assert.equal(applyHysteresis(2, -0.5 + 0.25, T), 3) // 第 2 档上边界 −0.5 → 升档需 ≥ −0.25
  assert.equal(applyHysteresis(2, -1.5 - 0.25, T), 1) // 下边界 −1.5 → 降档需 ≤ −1.75（含）
  assert.equal(applyHysteresis(2, -1.75 + 1e-9, T), 2)
  assert.equal(applyHysteresis(3, 0.5 + 0.25, T), 4)
  assert.equal(applyHysteresis(3, -0.5 - 0.25, T), 2)
  assert.equal(applyHysteresis(4, 1.5 + 0.25, T), 5) // 1.5 ≤ Z < 1.5+0.25 保持第 4 档
  assert.equal(applyHysteresis(4, 1.5 + 0.25 - 1e-9, T), 4)
  assert.equal(applyHysteresis(5, 1.5 - 0.25, T), 4) // 第 5 档没有上边界；下边界 1.5 → ≤ 1.25 降回第 4 档
  assert.equal(applyHysteresis(5, 1.25 + 1e-9, T), 5)
  assert.equal(applyHysteresis(1, -9, T), 1) // 第 1 档没有下边界
})

test('滞回：一次评估最多跨一档（Z 从 −2 直接跳到 +3 也只能升一档）', () => {
  assert.equal(applyHysteresis(1, 3, T), 2)
  assert.equal(applyHysteresis(3, -5, T), 2)
  assert.equal(applyHysteresis(5, -5, T), 4)
})

test('阈值敏感性：0.4/1.2 与 0.6/1.8 同步改变内外边界与滞回基准', () => {
  const low = { inner: 0.4, outer: 1.2, hysteresis: 0.25 }
  assert.equal(directGrade(1.2, low), 5)
  assert.equal(directGrade(0.4, low), 4)
  assert.equal(applyHysteresis(3, 0.4 + 0.25, low), 4)
  const high = { inner: 0.6, outer: 1.8, hysteresis: 0.25 }
  assert.equal(directGrade(1.79, high), 4)
  assert.equal(directGrade(1.8, high), 5)
  assert.equal(applyHysteresis(4, 0.6 - 0.25, high), 3) // 第 4 档下边界是内边界 0.6 → ≤ 0.35（含）降档
  assert.equal(applyHysteresis(4, 0.6 - 0.25 + 1e-9, high), 4)
})

test('paramsHash：规范化 JSON 与键顺序无关、对参数变化敏感', () => {
  assert.equal(canonicalJson({ b: 1, a: [1, { y: 2, x: 1 }] }), '{"a":[1,{"x":1,"y":2}],"b":1}')
  assert.equal(paramsHash({ a: 1, b: 2 }), paramsHash({ b: 2, a: 1 }))
  assert.notEqual(paramsHash({ a: 1, b: 2 }), paramsHash({ a: 1, b: 3 }))
  assert.equal(paramsHash({ a: 1 }).length, 16)
})
