/** factor_meta 阶段一占位文案清理（factor-spec §5.4 规范元数据；研究层展示口径不变） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { cleanupDb, tempDbPath } from './helpers'
import { openDb } from '../electron/database'
import { FACTOR_REGISTRY } from '../shared/schema'
import { FACTOR_META_V1 } from '../phase2/runner'

test('FACTOR_REGISTRY 与 factor-spec §5.4（phase2 FACTOR_META_V1）逐项一致，无阶段一占位文案', () => {
  assert.equal(FACTOR_REGISTRY.length, 6)
  for (const r of FACTOR_REGISTRY) {
    const m = FACTOR_META_V1.find((x) => x.factorName === r.factorName)
    assert.ok(m, `missing ${r.factorName}`)
    assert.equal(r.nameZh, m!.nameZh)
    assert.equal(r.category, m!.category)
    assert.equal(r.sourceIndicators, m!.sourceIndicators)
    assert.equal(r.direction, m!.direction)
    assert.equal(r.calcNote, m!.calcNote)
    assert.equal(r.sortOrder, m!.sortOrder)
    assert.equal(r.status, 'active')
    assert.ok(!r.calcNote.includes('待阶段二实现'))
  }
  const margin = FACTOR_REGISTRY.find((r) => r.factorName === 'margin_sentiment')!
  assert.equal(margin.nameZh, '两融情绪（反向）')
  assert.equal(margin.direction, '越高越利空（反向）')
})

test('打开旧库时 seedMeta 把 factor_meta 占位文案更新为 §5.4 规范元数据（不改 factor_value/signal_log）', () => {
  const dbPath = tempDbPath()
  try {
    const db1 = openDb(dbPath)
    // 模拟阶段一留下的占位内容
    db1.prepare(
      `UPDATE factor_meta SET name_zh = '两融情绪', direction = '需回测标定', calc_note = '待阶段二实现', source_indicators = 'v_margin_sh_sz_daily; v_market_turnover_daily' WHERE factor_name = 'margin_sentiment'`,
    ).run()
    db1.prepare(`UPDATE factor_meta SET calc_note = '滚动分位；待阶段二实现' WHERE factor_name = 'ppi_yoy'`).run()
    db1.close()
    const db2 = openDb(dbPath)
    try {
      const rows = db2.prepare(`SELECT factor_name, name_zh, source_indicators, direction, calc_note, status FROM factor_meta ORDER BY sort_order`).all() as Array<Record<string, unknown>>
      const margin = rows.find((r) => r.factor_name === 'margin_sentiment')!
      assert.equal(margin.name_zh, '两融情绪（反向）')
      assert.equal(margin.direction, '越高越利空（反向）')
      assert.equal(margin.source_indicators, 'margin(SSE,SZSE).rzye; daily_info float_mv')
      assert.equal(margin.status, 'active')
      assert.ok(String(margin.calc_note).startsWith('factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位'))
      const ppi = rows.find((r) => r.factor_name === 'ppi_yoy')!
      assert.ok(String(ppi.calc_note).includes('口径见 docs/factor-spec-v1.md'))
      assert.ok(rows.every((r) => !String(r.calc_note).includes('待阶段二实现')))
    } finally {
      db2.close()
    }
  } finally {
    cleanupDb(dbPath)
  }
})
