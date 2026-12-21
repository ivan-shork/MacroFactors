/**
 * 阶段二（计算层 / 回测 / 社融历史）新增表的 DDL。全部 CREATE TABLE IF NOT EXISTS（只新增，不改现有表）。
 * 由 ensurePhase2Schema(db) 在阶段二命令与其他初始化之前执行；不影响阶段一的表与迁移版本。
 */
import type Database from 'better-sqlite3'

export const PHASE2_DDL: string[] = [
  // ---- 冻结参数（§5.4）：factor-spec-v1，计算层只读 ----
  `CREATE TABLE IF NOT EXISTS factor_spec (
    factor_name TEXT PRIMARY KEY,
    spec_version TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    raw_formula TEXT NOT NULL,
    freq TEXT NOT NULL,
    window_n INTEGER NOT NULL,
    history_start TEXT,
    availability_rule TEXT NOT NULL,
    buffer_k INTEGER NOT NULL DEFAULT 0,
    max_age_value INTEGER NOT NULL,
    max_age_unit TEXT NOT NULL,
    status TEXT NOT NULL,
    frozen_at TEXT NOT NULL
  )`,

  // ---- 因子逐交易日的原值与滚动分位（带 spec_version、params_hash；重算不覆盖旧版本）----
  `CREATE TABLE IF NOT EXISTS factor_value (
    trade_date TEXT NOT NULL,
    factor_name TEXT NOT NULL,
    spec_version TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    raw_value REAL,
    percentile REAL,
    status TEXT NOT NULL,
    data_date TEXT,
    n_obs INTEGER NOT NULL DEFAULT 0,
    detail TEXT,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (trade_date, factor_name, spec_version, params_hash)
  )`,

  // ---- 月频 PIT 面板物化表：每个交易日每个指标取当日可得（可用日 ≤ 当日）的最新一期 ----
  `CREATE TABLE IF NOT EXISTS macro_daily_latest (
    trade_date TEXT NOT NULL,
    indicator TEXT NOT NULL,
    period TEXT NOT NULL,
    value REAL,
    publish_date TEXT,
    publish_date_est INTEGER,
    available_date TEXT NOT NULL,
    PRIMARY KEY (trade_date, indicator)
  )`,

  // ---- 决策日志（只追加，每个决策日一行；面板的决策日志读这张表，历史建议不事后重算）----
  `CREATE TABLE IF NOT EXISTS signal_log (
    asof_date TEXT NOT NULL,
    strategy TEXT NOT NULL,
    spec_version TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    n_available INTEGER NOT NULL,
    factor_status TEXT NOT NULL,
    factor_percentile TEXT NOT NULL,
    score REAL,
    m REAL,
    s REAL,
    z REAL,
    grade INTEGER,
    grade_position REAL,
    overlay_state INTEGER NOT NULL,
    overlay_factor REAL NOT NULL,
    carry_used INTEGER NOT NULL,
    final_position REAL NOT NULL,
    data_cutoff TEXT,
    reason TEXT,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (asof_date, strategy, spec_version, params_hash)
  )`,

  // ---- 回测运行与结果（指标 + 月度/年度/分段收益）----
  `CREATE TABLE IF NOT EXISTS backtest_run (
    run_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    segment TEXT NOT NULL,
    variant TEXT NOT NULL,
    strategy TEXT NOT NULL,
    ts_code TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    decision_start TEXT,
    spec_version TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    is_in_sample INTEGER NOT NULL,
    params_json TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS backtest_result (
    run_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    period TEXT NOT NULL DEFAULT '',
    value REAL,
    PRIMARY KEY (run_id, metric, period)
  )`,
  `CREATE TABLE IF NOT EXISTS backtest_judgement (
    group_id TEXT NOT NULL,
    segment TEXT NOT NULL,
    criterion TEXT NOT NULL,
    passed INTEGER NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (group_id, segment, criterion)
  )`,

  // ---- ERP 三源差异记录（§5.2；只用于展示与核对，不进打分）----
  `CREATE TABLE IF NOT EXISTS erp_source_diff (
    trade_date TEXT NOT NULL,
    source TEXT NOT NULL,
    pe_ttm REAL,
    pe REAL,
    erp_pct REAL,
    captured_at TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (trade_date, source, captured_at)
  )`,

  // ---- 社融历史月度表（数据分析师备料 afre_history.csv，首次发布值与修订值分列、互不覆盖）----
  `CREATE TABLE IF NOT EXISTS afre_history_monthly (
    month TEXT PRIMARY KEY,
    inc_month_yi REAL,
    inc_cum_yi REAL,
    stock_wanyi_tushare REAL,
    stock_wanyi_at_release REAL,
    stock_yoy_at_release_pct REAL,
    rmb_loans_yoy_at_release_pct REAL,
    gov_bonds_yoy_at_release_pct REAL,
    stock_wanyi_db REAL,
    stock_yoy_db_pct REAL,
    stock_yoy_tushare_levels_pct REAL,
    stock_yoy_revised_pct REAL,
    stock_yoy_revised_source TEXT,
    afre_impulse_at_release_pp REAL,
    impulse_at_release_caliber_mix INTEGER,
    afre_impulse_revised_pp REAL,
    afre_impulse_recommended_pp REAL,
    afre_impulse_recommended_basis TEXT,
    flow_month_at_release_yi REAL,
    flow_at_release_how TEXT,
    flow_cum_at_release_yi REAL,
    flow12m_yi REAL,
    gdp_asof_quarter TEXT,
    gdp_ttm_asof_yi REAL,
    gdp_annual_asof_yi REAL,
    flow12m_to_gdp_ttm_pct REAL,
    flow12m_to_gdp_annual_pct REAL,
    proxy_impulse_ttm_pp REAL,
    proxy_impulse_annual_pp REAL,
    proxy_caliber_valid INTEGER,
    flow_caliber TEXT,
    stock_caliber_tushare TEXT,
    stock_report_caliber TEXT,
    flow_report_caliber TEXT,
    flow_publish_date TEXT,
    flow_publish_date_source TEXT,
    flow_publish_date_is_actual INTEGER,
    stock_publish_date TEXT,
    stock_publish_date_source TEXT,
    stock_publish_date_is_actual INTEGER
  )`,

  // ---- 社融两种口径的差异记录（§5.5；只用于展示与核对，不进打分）----
  `CREATE TABLE IF NOT EXISTS afre_caliber_diff (
    month TEXT PRIMARY KEY,
    stock_yoy_first_release_pct REAL,
    stock_yoy_current_pct REAL,
    impulse_first_release_pp REAL,
    impulse_current_pp REAL,
    impulse_used_pp REAL,
    used_basis TEXT NOT NULL,
    crosses_caliber_switch INTEGER NOT NULL,
    note TEXT
  )`,

  // ---- factor-spec-v2 向前纸面跟踪账本（§5.2；只追加）----
  `CREATE TABLE IF NOT EXISTS forward_track_meta (
    campaign_id TEXT PRIMARY KEY,
    spec_version TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    start_month TEXT,
    end_month TEXT,
    implementation_signoff_at TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS forward_track_daily (
    campaign_id TEXT NOT NULL,
    trade_date TEXT NOT NULL,
    layer TEXT NOT NULL,
    held_weight REAL,
    asset_ret REAL,
    cash_ret REAL,
    cost REAL,
    nav REAL,
    data_gap INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (campaign_id, trade_date, layer)
  )`,
  `CREATE TABLE IF NOT EXISTS forward_track_decision (
    campaign_id TEXT NOT NULL,
    asof_date TEXT NOT NULL,
    sleeve_before REAL,
    sleeve_after REAL,
    overlay_state INTEGER,
    overlay_factor REAL,
    held_position REAL,
    reset_cost REAL,
    note TEXT,
    PRIMARY KEY (campaign_id, asof_date)
  )`,
  // ---- 面板状态派生缓存（factor-spec-v2 §7.1；单行 id=1；由判定与跟踪状态确定性派生）----
  `CREATE TABLE IF NOT EXISTS panel_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    position_mode TEXT NOT NULL,
    executable_layer TEXT NOT NULL,
    battery_status TEXT NOT NULL,
    forward_status TEXT NOT NULL,
    forward_months_done INTEGER NOT NULL DEFAULT 0,
    source_group_id TEXT,
    source_campaign_id TEXT,
    updated_at TEXT NOT NULL
  )`,
]

export function ensurePhase2Schema(db: Database.Database): void {
  for (const stmt of PHASE2_DDL) db.exec(stmt)
}

export function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name))
}
