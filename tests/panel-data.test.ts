/** 阶段三 IPC 数据层（主进程只读查询）：闸门判定、总览、因子、宏观、数据源状态与决策日志 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type Database from 'better-sqlite3'
import { memoryDb } from './helpers'
import { ensurePhase2Schema } from '../phase2/ddl'
import {
  loadDataStatus,
  loadFactors,
  loadMacro,
  loadOverview,
  loadVerdict,
  resolveActiveStrategy,
} from '../electron/panel-data'

const SPEC = 'factor-spec-v1'

const FACTOR_ROWS: Array<{ name: string; nameZh: string; category: string; direction: string; sort: number; freq: 'D' | 'M'; win: number; start: string | null }> = [
  { name: 'erp', nameZh: '股债利差 ERP', category: '估值/风险溢价', direction: '越高越利多', sort: 10, freq: 'D', win: 750, start: '20060301' },
  { name: 'afre_impulse', nameZh: '社融脉冲', category: '信用', direction: '越高越利多', sort: 20, freq: 'M', win: 36, start: '2016-12' },
  { name: 'pmi', nameZh: 'PMI', category: '增长', direction: '越高越利多', sort: 30, freq: 'M', win: 36, start: '2005-01' },
  { name: 'ppi_yoy', nameZh: 'PPI 同比', category: '通胀/盈利周期', direction: '越高越利多', sort: 40, freq: 'M', win: 36, start: null },
  { name: 'bond_yield_10y_trend', nameZh: '10Y 国债收益率趋势', category: '利率/流动性', direction: '下行越利多', sort: 50, freq: 'D', win: 750, start: '20060301' },
  { name: 'margin_sentiment', nameZh: '两融情绪（反向）', category: '资金/热度', direction: '越高越利空（反向）', sort: 60, freq: 'D', win: 750, start: '20130104' },
]

const LATEST_PCT: Record<string, number> = { erp: 70, bond_yield_10y_trend: 65, margin_sentiment: 35, pmi: 50, ppi_yoy: 85, afre_impulse: 58 }
const LATEST_VALUES: Record<string, { raw: number; detail: string; dataDate: string }> = {
  erp: { raw: 5.6812, detail: '{"pe_ttm":13.7643,"y_10y":1.584}', dataDate: '20261130' },
  bond_yield_10y_trend: { raw: 0.0975, detail: '{"y_10y":1.584,"y_10y_t63":1.6815}', dataDate: '20261130' },
  margin_sentiment: { raw: -2.408, detail: '{"ratio_pct":2.408,"rzye_yi":21071,"float_mv_yi":874940}', dataDate: '20261127' },
  pmi: { raw: 49.3, detail: '{"period":"2026-10"}', dataDate: '20261102' },
  ppi_yoy: { raw: 5.7, detail: '{"period":"2026-10"}', dataDate: '20261110' },
  afre_impulse: { raw: -1.3, detail: '{"period":"2026-10"}', dataDate: '20261116' },
}

function insertFactorValue(
  db: Database.Database,
  tradeDate: string,
  factor: string,
  raw: number,
  pct: number,
  dataDate: string,
  detail: string | null = null,
  status = 'ok',
): void {
  const hash = `h_${factor}`
  db.prepare(
    `INSERT OR REPLACE INTO factor_value (trade_date, factor_name, spec_version, params_hash, raw_value, percentile, status, data_date, n_obs, detail, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-21 21:00:00')`,
  ).run(tradeDate, factor, SPEC, hash, raw, pct, status, dataDate, 750, detail)
}

function insertSignal(
  db: Database.Database,
  row: {
    asof: string
    strategy: string
    score: number
    m: number
    s: number
    z: number
    grade: number
    gradePos: number
    overlay: number
    factor: number
    final: number
    reason: string
    pct?: Record<string, number>
    dataCutoff?: string
  },
): void {
  const pct = row.pct ?? LATEST_PCT
  const status: Record<string, string> = {}
  for (const k of Object.keys(pct)) status[k] = 'ok'
  db.prepare(
    `INSERT OR REPLACE INTO signal_log (asof_date, strategy, spec_version, params_hash, n_available, factor_status, factor_percentile,
       score, m, s, z, grade, grade_position, overlay_state, overlay_factor, carry_used, final_position, data_cutoff, reason, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '2026-12-21 21:00:00')`,
  ).run(
    row.asof,
    row.strategy,
    SPEC,
    'ph',
    Object.keys(pct).length,
    JSON.stringify(status),
    JSON.stringify(pct),
    row.score,
    row.m,
    row.s,
    row.z,
    row.grade,
    row.gradePos,
    row.overlay,
    row.factor,
    row.final,
    row.dataCutoff ?? '20261102',
    row.reason,
  )
}

function baseFixture(): Database.Database {
  const db = memoryDb()
  ensurePhase2Schema(db)
  // 阶段二 seed 的 factor_meta 为标准名称
  for (const f of FACTOR_ROWS) {
    db.prepare(`UPDATE factor_meta SET name_zh = ?, category = ?, direction = ?, status = 'active', sort_order = ? WHERE factor_name = ?`).run(
      f.nameZh,
      f.category,
      f.direction,
      f.sort,
      f.name,
    )
    db.prepare(
      `INSERT OR REPLACE INTO factor_spec (factor_name, spec_version, source_ref, raw_formula, freq, window_n, history_start, availability_rule,
         buffer_k, max_age_value, max_age_unit, status, frozen_at)
       VALUES (?, ?, ?, '公式', ?, ?, ?, 'close_t', 0, 5, 'trading_days', 'active', '2026-12-21 20:45:49')`,
    ).run(f.name, SPEC, f.name === 'erp' ? 'v_index_dailybasic_latest(000300.SH pe_ttm); v_bond_yield_daily(y_10y)' : `src(${f.name})`, f.freq, f.win, f.start)
  }

  // raw 表（真实库里由同步建表；内存库测试手动建）
  db.exec(`CREATE TABLE raw_index_daily (ts_code TEXT, trade_date TEXT, close REAL, open REAL, high REAL, low REAL, pre_close REAL, change REAL, pct_chg REAL, vol REAL, amount REAL, source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL, PRIMARY KEY (ts_code, trade_date, revision))`)
  db.exec(`CREATE TABLE raw_index_dailybasic (ts_code TEXT, trade_date TEXT, total_mv REAL, float_mv REAL, total_share REAL, float_share REAL, free_share REAL, turnover_rate REAL, turnover_rate_f REAL, pe REAL, pe_ttm REAL, pb REAL, source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL, PRIMARY KEY (ts_code, trade_date, revision))`)
  db.exec(`CREATE TABLE raw_trade_cal (exchange TEXT, cal_date TEXT, is_open REAL, pretrade_date TEXT, source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL, PRIMARY KEY (exchange, cal_date, revision))`)

  // 因子最新快照 + 历史
  for (const f of FACTOR_ROWS) {
    const v = LATEST_VALUES[f.name]
    insertFactorValue(db, '20261130', f.name, v.raw, LATEST_PCT[f.name], v.dataDate, v.detail)
  }
  insertFactorValue(db, '20200131', 'erp', 4.0, 30, '20200131', '{"pe_ttm":10,"y_10y":3.0}')
  insertFactorValue(db, '20211130', 'erp', 5.0, 55, '20211130', '{"pe_ttm":12,"y_10y":2.8}')
  insertFactorValue(db, '20240628', 'erp', 5.5, 60, '20240628', '{"pe_ttm":13,"y_10y":2.2}')
  insertFactorValue(db, '20261030', 'pmi', 50.1, 50, '20261030', '{"period":"2026-09"}')
  insertFactorValue(db, '20261128', 'pmi', 49.3, 50, '20261102', '{"period":"2026-10"}')
  insertFactorValue(db, '20261130', 'pmi', 49.3, 50, '20261102', '{"period":"2026-10"}')

  // 信号：inc6 最近三期（综合分 60.5 → 偏冷）
  insertSignal(db, {
    asof: '20261130',
    strategy: 'inc6',
    score: 60.5,
    m: 50,
    s: 12,
    z: 0.875,
    grade: 4,
    gradePos: 0.7,
    overlay: 1,
    factor: 0.8,
    final: 0.56,
    reason: '综合分 60.5，Z 0.88（m 50.0，s 12.0）；档位 4：执行 70%（6–7 成）；主要支撑：PPI 同比分位 85%、股债利差 ERP分位 70%；风控叠加触发，仓位 ×0.8',
  })
  insertSignal(db, {
    asof: '20261030',
    strategy: 'inc6',
    score: 45,
    m: 50,
    s: 12,
    z: -0.4167,
    grade: 3,
    gradePos: 0.5,
    overlay: 0,
    factor: 1,
    final: 0.5,
    reason: '综合分 45.0，Z -0.42（m 50.0，s 12.0）；档位 3：执行 50%（5 成）；主要支撑：PMI 分位 50%；风控叠加未触发',
  })
  insertSignal(db, {
    asof: '20260930',
    strategy: 'inc6',
    score: 48,
    m: 50,
    s: 12,
    z: -0.1667,
    grade: 3,
    gradePos: 0.5,
    overlay: 1,
    factor: 0.8,
    final: 0.4,
    reason: '综合分 48.0，Z -0.17（m 50.0，s 12.0）；档位 3：执行 50%（5 成）；风控叠加触发，仓位 ×0.8',
  })

  // 宏观面板（月频 PIT 前向填充）
  const macroRows: Array<[string, string, string, number]> = [
    ['pmi', '20170630', '2017-05', 51.0],
    ['pmi', '20250630', '2025-05', 50.5],
    ['pmi', '20261030', '2026-09', 50.1],
    ['pmi', '20261130', '2026-10', 49.3],
    ['cpi_yoy', '20170630', '2017-05', 1.5],
    ['cpi_yoy', '20250630', '2025-05', 0.3],
    ['cpi_yoy', '20261030', '2026-09', 0.9],
    ['cpi_yoy', '20261130', '2026-10', 0.7],
    ['afre_stock_yoy', '20170630', '2017-05', 12.0],
    ['afre_stock_yoy', '20250630', '2025-05', 8.9],
    ['afre_stock_yoy', '20261030', '2026-09', 7.1],
    ['afre_stock_yoy', '20261130', '2026-10', 7.2],
    ['m1_yoy', '20170630', '2017-05', 17.0],
    ['m1_yoy', '20250630', '2025-05', 4.6],
    ['m1_yoy', '20261030', '2026-09', 4.0],
    ['m1_yoy', '20261130', '2026-10', 4.4],
    ['m2_yoy', '20170630', '2017-05', 9.6],
    ['m2_yoy', '20250630', '2025-05', 8.3],
    ['m2_yoy', '20261030', '2026-09', 7.0],
    ['m2_yoy', '20261130', '2026-10', 7.1],
  ]
  const insMacro = db.prepare(
    `INSERT OR REPLACE INTO macro_daily_latest (trade_date, indicator, period, value, publish_date, publish_date_est, available_date)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  )
  for (const [ind, td, period, value] of macroRows) insMacro.run(td, ind, period, value, td, td)

  // 中债 10Y、沪深300 指数与估值、交易日历
  const insBond = db.prepare(
    `INSERT OR REPLACE INTO raw_bond_china_yield (date, curve_name, y_10y, y_1y, source, revision, ingest_time) VALUES (?, '中债国债收益率曲线', ?, 1.0, 'akshare', 1, '2026-12-21 21:00:00')`,
  )
  for (const [d, y] of [
    ['20250630', 1.8],
    ['20261030', 1.6],
    ['20261130', 1.584],
    ['20261221', 1.515],
  ] as Array<[string, number]>) insBond.run(d, y)

  const insIdx = db.prepare(
    `INSERT OR REPLACE INTO raw_index_daily (ts_code, trade_date, close, source, revision, ingest_time) VALUES ('000300.SH', ?, ?, 'tushare:index_daily', 1, '2026-12-21 21:00:00')`,
  )
  for (const [d, c] of [
    ['20250630', 4000],
    ['20261130', 4500],
    ['20261221', 4600],
  ] as Array<[string, number]>) insIdx.run(d, c)

  const insBasic = db.prepare(
    `INSERT OR REPLACE INTO raw_index_dailybasic (ts_code, trade_date, pe_ttm, source, revision, ingest_time) VALUES ('000300.SH', ?, ?, 'tushare:index_dailybasic', 1, '2026-12-21 21:00:00')`,
  )
  for (const [d, pe] of [
    ['20211221', 10],
    ['20230630', 11],
    ['20250630', 12],
    ['20261030', 13.5],
    ['20261130', 14],
    ['20261221', 13.0],
  ] as Array<[string, number]>) insBasic.run(d, pe)

  const insCal = db.prepare(
    `INSERT OR REPLACE INTO raw_trade_cal (exchange, cal_date, is_open, source, revision, ingest_time) VALUES ('SSE', ?, 1, 'tushare:trade_cal', 1, '2026-12-21 21:00:00')`,
  )
  for (const d of ['20261030', '20261130', '20261231']) insCal.run(d)

  // 同步日志：2 正常、1 警告（LPR 回退）、其余未同步
  const insLog = db.prepare(
    `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, last_date, min_date, max_date, run_mode, row_count, inserted, total_rows, status, error, notes, duration_ms)
     VALUES ('run-20261221-210000', ?, ?, '2026-12-21 21:00:00', '2026-12-21 21:00:05', ?, ?, ?, 'incremental', ?, 0, ?, ?, NULL, ?, 100)`,
  )
  insLog.run('index_daily', 'index_daily', '20261221', '20050104', '20261221', 155, 25362, 'ok', JSON.stringify({ message: 'ok' }))
  insLog.run('margin', 'margin', '20261218', '20100331', '20261218', 93, 9060, 'ok', JSON.stringify({ message: '两融已拉到 T−1（20261218），最近 60 个交易日各交易所齐全' }))
  insLog.run(
    'shibor_lpr',
    'shibor_lpr',
    '20261221',
    '20131025',
    '20261221',
    1545,
    1545,
    'warn',
    JSON.stringify({
      provider: 'akshare:macro_china_lpr',
      message: 'LPR 1545 期（akshare:macro_china_lpr），最新 20261221',
      warnings: ['频控保护：距上次调用 Tushare shibor_lpr 不足 60 分钟，本次用 akshare 回退源'],
    }),
  )
  return db
}

function addVerdict(
  db: Database.Database,
  opts: {
    groupId: string
    passed: boolean
    specVersion?: string
    createdAt?: string
    withRun?: boolean
    keepAfre?: boolean
    criteria?: Array<{ key: string; passed: boolean; detail: string }>
  },
): void {
  const spec = opts.specVersion ?? SPEC
  const createdAt = opts.createdAt ?? '2026-12-21 20:57:24'
  if (opts.withRun !== false) {
    db.prepare(
      `INSERT OR REPLACE INTO backtest_run (run_id, group_id, segment, variant, strategy, ts_code, start_date, end_date, decision_start,
         spec_version, params_hash, is_in_sample, params_json, created_at)
       VALUES (?, ?, 'main5', 'baseline', 'main', '510300.SH', '20160301', '20231229', '20160229', ?, 'ph', 1, '{}', ?)`,
    ).run(`${opts.groupId}:run`, opts.groupId, spec, createdAt)
  }
  const criteria = opts.criteria ?? [
    { key: '1_mdd_lt_B2_and_B1', passed: true, detail: '主策略最大回撤 18.91%；B2 19.49%；B1 40.15%' },
    { key: '2_calmar_gt_B2', passed: false, detail: '主策略 Calmar 0.160；B2 0.185' },
    {
      key: '3_sensitivity_robust',
      passed: false,
      detail: '敏感性 11 项中未同时满足第 1、2 条的有 10 项（最多允许 1 项）：a、b；权重扰动 3/200 满足（要求 ≥ 190）',
    },
    {
      key: '4_leave_one_out_mdd_lt_B2',
      passed: false,
      detail:
        '去掉 erp: MDD 18.91% < B2 19.49%；去掉 bond_yield_10y_trend: MDD 20.15% ≥ B2 19.49%；去掉 margin_sentiment: MDD 22.04% ≥ B2 19.49%',
    },
    { key: '5_out_of_sample', passed: false, detail: '样本外 20240102~20261130：最大回撤 10.13% vs B2 11.41%；Calmar 0.420 vs B2 0.491' },
  ]
  if (opts.passed === true) {
    for (const c of criteria) c.passed = true
  }
  const insJ = db.prepare(
    `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, 'main5', ?, ?, ?, ?)`,
  )
  for (const c of criteria) insJ.run(opts.groupId, c.key, c.passed ? 1 : 0, c.detail, createdAt)
  insJ.run(
    opts.groupId,
    'verdict_main_passed',
    opts.passed ? 1 : 0,
    opts.passed ? '主回测段五条判定全部满足：通过。面板可展示建议仓位。' : '主回测段未全部满足五条判定：未通过，面板只展示各因子与综合分，不给建议仓位。',
    createdAt,
  )
  if (opts.keepAfre !== undefined) {
    db.prepare(
      `INSERT OR REPLACE INTO backtest_judgement (group_id, segment, criterion, passed, detail, created_at) VALUES (?, 'inc6', 'increment_keep_afre', ?, ?, ?)`,
    ).run(
      opts.groupId,
      opts.keepAfre ? 1 : 0,
      opts.keepAfre ? '六因子相对五因子……保留社融（六因子）' : '六因子相对五因子……社融降为展示指标，实盘按五因子出信号',
      createdAt,
    )
  }
}

test('闸门：没有正式判定或缺判定记录时一律 research（缺省不给建议仓位）', () => {
  const db = baseFixture()
  const v = loadVerdict(db)
  assert.equal(v.found, false)
  assert.equal(v.passed, null)
  assert.equal(v.positionMode, 'research')
  assert.equal(v.criteria.length, 0)
  assert.equal(resolveActiveStrategy(db, v), 'inc6')
  const ov = loadOverview(db, new Date(2026, 11, 21, 10, 0, 0))
  assert.equal(ov.positionMode, 'research')
  assert.equal(ov.verdict.found, false)
  assert.equal(ov.activeStrategy, 'inc6')
})

test('闸门：正式判定未通过（2/5）→ research；判定摘要与详情透传', () => {
  const db = baseFixture()
  addVerdict(db, { groupId: 'bt-formal-20261221-205724', passed: false, keepAfre: true })
  const v = loadVerdict(db)
  assert.equal(v.found, true)
  assert.equal(v.passed, false)
  assert.equal(v.positionMode, 'research')
  assert.equal(v.groupId, 'bt-formal-20261221-205724')
  assert.equal(v.specVersion, SPEC)
  assert.equal(v.total, 5)
  assert.equal(v.passedCount, 1)
  assert.deepEqual(
    v.criteria.map((c) => [c.key, c.passed, c.brief]),
    [
      ['1_mdd_lt_B2_and_B1', true, '18.91% < 19.49%'],
      ['2_calmar_gt_B2', false, '0.160 < 0.185'],
      ['3_sensitivity_robust', false, '11 项中 10 项未满足（允许 1 项）；权重扰动 3/200（要求 ≥ 190）'],
      ['4_leave_one_out_mdd_lt_B2', false, '去掉 10Y 趋势、两融后超限'],
      ['5_out_of_sample', false, 'Calmar 0.420 < 0.491'],
    ],
  )
  const ov = loadOverview(db, new Date(2026, 11, 21, 10, 0, 0))
  assert.equal(ov.positionMode, 'research')
  assert.equal(ov.verdict.passed, false)
  assert.equal(ov.verdict.note?.includes('不下'), false)
  assert.ok(ov.verdict.note?.includes('只展示各因子与综合分'))
})

test('闸门：当前规格正式判定通过 → full（主角与刻度尺数据齐备）', () => {
  const db = baseFixture()
  addVerdict(db, { groupId: 'bt-formal-v2', passed: true, keepAfre: true })
  const v = loadVerdict(db)
  assert.equal(v.found, true)
  assert.equal(v.passed, true)
  assert.equal(v.positionMode, 'full')
  assert.equal(v.passedCount, 5)
  const ov = loadOverview(db, new Date(2026, 11, 21, 10, 0, 0))
  assert.equal(ov.positionMode, 'full')
  assert.equal(ov.signal.gradeLabel, '6–7 成')
  assert.equal(ov.signal.finalPositionCheng, 5.6)
  assert.ok(ov.signal.m !== null && ov.signal.s !== null && ov.signal.grade !== null)
})

test('闸门：只认当前规格版本的最近一次正式判定；旧规格 / 缺 backtest_run 的判定不算', () => {
  const db = baseFixture()
  // 更早的当前规格未通过
  addVerdict(db, { groupId: 'bt-formal-old', passed: false, createdAt: '2026-12-20 10:00:00' })
  // 更晚的旧规格通过（应忽略）
  addVerdict(db, { groupId: 'bt-formal-v0', passed: true, specVersion: 'factor-spec-v0', createdAt: '2026-12-22 10:00:00' })
  // 更晚但没有 backtest_run 的通过（无法确认规格版本，应忽略）
  addVerdict(db, { groupId: 'bt-formal-norun', passed: true, withRun: false, createdAt: '2026-12-23 10:00:00' })
  const v = loadVerdict(db)
  assert.equal(v.found, true)
  assert.equal(v.groupId, 'bt-formal-old')
  assert.equal(v.passed, false)
  assert.equal(v.positionMode, 'research')

  // 只有旧规格通过 → 无当前规格判定 → research
  const db2 = baseFixture()
  addVerdict(db2, { groupId: 'bt-formal-v0', passed: true, specVersion: 'factor-spec-v0' })
  const v2 = loadVerdict(db2)
  assert.equal(v2.found, false)
  assert.equal(v2.positionMode, 'research')
})

test('生效策略：增量配对保留社融 → inc6；未保留 → main5', () => {
  const db = baseFixture()
  insertSignal(db, {
    asof: '20261130',
    strategy: 'main5',
    score: 55.1,
    m: 50.8,
    s: 11.8,
    z: 0.3685,
    grade: 4,
    gradePos: 0.7,
    overlay: 1,
    factor: 0.8,
    final: 0.56,
    reason: '综合分 55.1，Z 0.37（m 50.8，s 11.8）；档位 4：执行 70%（6–7 成）；风控叠加触发，仓位 ×0.8',
    pct: { erp: 70, bond_yield_10y_trend: 65, margin_sentiment: 35, pmi: 50, ppi_yoy: 85 },
  })
  addVerdict(db, { groupId: 'g-keep', passed: false, keepAfre: true })
  let v = loadVerdict(db)
  assert.equal(resolveActiveStrategy(db, v), 'inc6')
  addVerdict(db, { groupId: 'g-drop', passed: false, keepAfre: false, createdAt: '2026-12-22 10:00:00' })
  v = loadVerdict(db)
  assert.equal(v.groupId, 'g-drop')
  assert.equal(resolveActiveStrategy(db, v), 'main5')
  const ov = loadOverview(db, new Date(2026, 11, 21, 10, 0, 0))
  assert.equal(ov.activeStrategy, 'main5')
  assert.equal(ov.signal.score, 55.1)
  assert.equal(ov.factors.length, 5)
})

test('总览数据：综合分、一致性、贡献排序、理由、新鲜度、速览卡、走势', () => {
  const db = baseFixture()
  const ov = loadOverview(db, new Date(2026, 11, 21, 10, 0, 0))
  assert.equal(ov.positionMode, 'research')
  assert.equal(ov.signal.strategy, 'inc6')
  assert.equal(ov.signal.score, 60.5)
  assert.equal(ov.signal.z, 0.875)
  assert.equal(ov.signal.grade, 4)
  assert.equal(ov.signal.gradeLabel, '6–7 成')
  assert.equal(ov.signal.finalPositionCheng, 5.6)
  assert.equal(ov.signal.temperature, '偏冷')
  assert.equal(ov.signal.temperatureTone, 'cold')
  assert.equal(ov.signal.asofDate, '2026-11-30')
  assert.equal(ov.signal.dataCutoff, '2026-11-02')
  assert.equal(ov.signal.nextDecisionDate, '2026-12-31')
  // 近 5 年（86 个月前）历史分数 [45, 48, 60.5]（三条都在 2021-11-30 之后）
  assert.equal(ov.signal.scoreHistoryCount5y, 3)
  assert.equal(ov.signal.scorePercentile5y, (2 + 0.5) / 3 * 100)
  assert.equal(ov.signal.scoreMedian5y, 48)

  // 六因子快照与格式
  assert.equal(ov.factors.length, 6)
  const erp = ov.factors.find((f) => f.factorName === 'erp')!
  assert.equal(erp.nameZh, '股债利差 ERP')
  assert.equal(erp.valueText, '5.68')
  assert.equal(erp.percentileText, '70%')
  assert.equal(erp.windowLabel, '750 个可用观测')
  assert.equal(erp.dataDate, '2026-11-30')
  assert.equal(erp.status, 'ok')
  assert.equal(erp.bandLabel, '利多') // 70% → 方向词（D9；不是冷/热）
  const pmi = ov.factors.find((f) => f.factorName === 'pmi')!
  assert.equal(pmi.windowLabel, '36 个月')
  assert.equal(pmi.dataDate, '2026-11-02')
  assert.equal(pmi.bandLabel, '中性')
  assert.equal(ov.factors.find((f) => f.factorName === 'ppi_yoy')!.bandLabel, '强利多') // 85%
  assert.equal(ov.factors.find((f) => f.factorName === 'margin_sentiment')!.bandLabel, '利空') // 35%
  assert.ok(ov.factors.every((f) => !/[冷热]/.test(f.bandLabel ?? '')), '因子方向词不得含冷/热')
  const afre = ov.factors.find((f) => f.factorName === 'afre_impulse')!
  assert.ok(afre.notes.some((n) => n.includes('2019-12 起为现行口径')))

  // 信号一致性 3 多 / 1 空 / 2 中
  assert.deepEqual(ov.consistency, { long: 3, short: 1, neutral: 2 })
  // 贡献按绝对值排序：ppi 35、erp 20、bond 15、margin −15、afre 8、pmi 0（并列时分位高者在前）
  assert.deepEqual(
    ov.contributions.map((f) => f.factorName),
    ['ppi_yoy', 'erp', 'bond_yield_10y_trend', 'margin_sentiment', 'afre_impulse', 'pmi'],
  )
  assert.deepEqual(
    ov.contributions.map((f) => Math.round(f.contribution as number)),
    [35, 20, 15, -15, 8, 0],
  )

  // 为什么
  assert.equal(ov.reasons.lead, '盈利周期与估值支撑，两融热度压制。')
  assert.deepEqual(
    ov.reasons.items.map((i) => [i.factorName, i.effect]),
    [
      ['ppi_yoy', '强利多'],
      ['erp', '利多'],
      ['margin_sentiment', '利空'],
    ],
  )

  // 新鲜度：数据基准 2026-12-21，新鲜；两融 T−1 备注
  assert.equal(ov.freshness.dataAsOf, '2026-12-21')
  assert.equal(ov.freshness.level, 'fresh')
  assert.equal(ov.freshness.ageDays, 0)
  assert.equal(ov.freshnessDetail.available, 6)
  assert.equal(ov.freshnessDetail.total, 6)
  assert.ok(ov.freshnessDetail.note?.includes('两融数据截至 T−1（2026-11-27）'))

  // 走势：最近 12 期（按时间升序）
  assert.deepEqual(
    ov.trend.map((t) => t.asofDate),
    ['2026-09-30', '2026-10-30', '2026-11-30'],
  )
  assert.equal(ov.trend[2].score, 60.5)

  // 速览卡
  const tiles = Object.fromEntries(ov.quickTiles.map((t) => [t.key, t]))
  assert.equal(tiles.pmi.value, '49.3')
  assert.equal(tiles.pmi.sub, '荣枯线下 · 环比 −0.8')
  assert.equal(tiles.cpi.value, '+0.7')
  assert.equal(tiles.cpi.unit, '%')
  assert.equal(tiles.cpi.sub, '前值 +0.9%')
  assert.equal(tiles.afre.value, '7.2')
  assert.ok(tiles.afre.sub.includes('−1.3pp'))
  assert.ok(tiles.bond10y.value.startsWith('1.5'))
  assert.equal(tiles.erp.value, '5.68')
  assert.ok(tiles.erp.sub.includes('70%'))
  assert.equal(tiles.hs300pe.value, '13.00')
  assert.equal(tiles.hs300pe.sub, '近 5 年分位 58%')

  assert.equal(ov.meta.windowSummary, '日频 750 个可用观测 · 月频 36 个月')
})

test('因子详情：历史序列按时间范围截断；月频因子按月取最后一条', () => {
  const db = baseFixture()
  const f5 = loadFactors(db, 5)
  assert.equal(f5.years, 5)
  assert.equal(f5.latestTradeDate, '2026-11-30')
  assert.equal(f5.rangeStart, '2021-11-30')
  const erp5 = f5.factors.find((f) => f.factorName === 'erp')!
  assert.deepEqual(
    erp5.history?.map((p) => p.date),
    ['2021-11-30', '2024-06-28', '2026-11-30'],
  )
  const f3 = loadFactors(db, 3)
  assert.equal(f3.rangeStart, '2023-11-30')
  const erp3 = f3.factors.find((f) => f.factorName === 'erp')!
  assert.deepEqual(
    erp3.history?.map((p) => p.date),
    ['2024-06-28', '2026-11-30'],
  )
  const f10 = loadFactors(db, 10)
  const erp10 = f10.factors.find((f) => f.factorName === 'erp')!
  assert.ok(erp10.history?.some((p) => p.date === '2020-01-31'))
  // 月频 pmi：2026-11 月的两条（11-28、11-30）只保留最后一条
  const pmi = f5.factors.find((f) => f.factorName === 'pmi')!
  const nov = pmi.history?.filter((p) => p.date.startsWith('2026-11')) ?? []
  assert.deepEqual(
    nov.map((p) => p.date),
    ['2026-11-30'],
  )
  assert.equal(pmi.history?.length, 2)
})

test('宏观面板：范围切换与阈值线、速览卡', () => {
  const db = baseFixture()
  const m3 = loadMacro(db, 3)
  assert.equal(m3.years, 3)
  assert.equal(m3.rangeStart, '2023-12-21')
  const byKey3 = Object.fromEntries(m3.charts.map((c) => [c.key, c]))
  assert.deepEqual(Object.keys(byKey3), ['pmi', 'cpi_yoy', 'm1_m2', 'afre_stock_yoy', 'bond_10y', 'hs300_pe'])
  assert.equal(byKey3.pmi.threshold, 50)
  assert.equal(byKey3.cpi_yoy.threshold, 0)
  assert.equal(byKey3.m1_m2.threshold, 0)
  assert.ok(!byKey3.pmi.points.some((p) => p.date === '2017-06-30'))
  assert.equal(byKey3.pmi.latest?.value, 49.3)
  assert.equal(byKey3.pmi.latest?.date, '2026-11-30')
  assert.ok(Math.abs((byKey3.m1_m2.latest?.value as number) - (4.4 - 7.1)) < 1e-9)
  assert.equal(byKey3.bond_10y.latest?.value, 1.515)
  assert.equal(byKey3.hs300_pe.latest?.value, 13.0)
  assert.equal(m3.quickTiles.length, 6)

  const m10 = loadMacro(db, 10)
  assert.equal(m10.rangeStart, '2016-12-21')
  const pmi10 = m10.charts.find((c) => c.key === 'pmi')!
  assert.ok(pmi10.points.some((p) => p.date === '2017-06-30'))
})

test('数据源状态与决策日志：20 源状态、LPR 回退备注、两融 T−1、signal_log 快照与事后收益', () => {
  const db = baseFixture()
  const st = loadDataStatus(db, ':memory:', { now: new Date(2026, 11, 21, 10, 0, 0), tokenConfigured: false })
  assert.equal(st.summary.totalSources, 20)
  assert.equal(st.summary.okSources, 2)
  assert.equal(st.summary.warnSources, 1)
  assert.equal(st.summary.failedSources, 0)
  assert.equal(st.summary.otherSources, 17)
  assert.equal(st.summary.lastRunId, 'run-20261221-210000')
  assert.equal(st.summary.lastRunAt, '2026-12-21 21:00:05')
  assert.equal(st.summary.running, false)

  const sources = Object.fromEntries(st.sources.map((s) => [s.key, s]))
  assert.equal(sources.shibor_lpr.status, 'warn')
  assert.ok(sources.shibor_lpr.note?.includes('akshare 回退源'))
  assert.equal(sources.margin.status, 'ok')
  assert.ok(sources.margin.note?.includes('T−1'))
  assert.ok(sources.margin.freq.includes('T−1'))
  assert.equal(sources.index_daily.status, 'ok')
  assert.equal(sources.index_daily.lastDate, '20261221')
  assert.equal(sources.trade_cal.status, null)

  assert.equal(st.positionMode, 'research')
  assert.equal(st.strategy, 'inc6')
  assert.equal(st.decisionLog.length, 3)
  const latest = st.decisionLog[0]
  assert.equal(latest.asofDate, '2026-11-30')
  assert.equal(latest.score, 60.5)
  assert.equal(latest.gradeLabel, '6–7 成')
  assert.equal(latest.factors.length, 6)
  assert.equal(latest.factors[0].nameZh, '股债利差 ERP')
  assert.equal(latest.factors[0].percentile, 70)
  assert.ok(Math.abs((latest.postReturnPct as number) - (4600 / 4500 - 1) * 100) < 1e-9)
  assert.ok(latest.reason.includes('档位 4：执行 70%'))
})
