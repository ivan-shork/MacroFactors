/**
 * 数据库表结构（DDL）与静态元数据。
 * - 表用 CREATE TABLE IF NOT EXISTS 定义（新库直接建成当前结构）；
 * - 旧库的升级（加列、改业务键、日期格式统一）由 electron/database.ts 里按 user_version 顺序执行的迁移完成；
 * - 视图每次打开库时 DROP + CREATE，保证旧库也拿到最新定义；
 * - raw_<源> 中 Tushare 接口的动态表由同步层按接口实际返回字段建表（见 scripts/ingest.ts）。
 * 日期格式约定：日 = YYYYMMDD；月频 period = YYYY-MM；季频 = YYYYQn；不定期（LPR）= YYYYMMDD。
 * 本文件同时被 Electron（tsconfig.electron.json）、同步脚本（tsconfig.scripts.json）
 * 和渲染进程类型检查（tsconfig.json）引用，不依赖 Node / Electron API。
 */
import type { SourceMeta, IndicatorMeta, FactorMeta, ColumnMetaRow, SeriesMetaRow } from './types'

export const SCHEMA_VERSION = '0.2.0'

/** 数据库结构版本（PRAGMA user_version）：改表结构时在这里加一，并在 database.ts 的 MIGRATIONS 里写升级步骤 */
export const DB_USER_VERSION = 4

/** 工业企业利润原始表（单列出来：迁移重建时用它）。
 *  业务键 = period：发布日与文章 URL 都是会变的派生属性，不进键，也不参与"是否变化"的比对
 *  （同期发布了更正版文章且数值不同 → 追加新 revision，带上新的 URL 与发布日） */
export const RAW_NBS_PROFIT_DDL = `CREATE TABLE IF NOT EXISTS raw_nbs_industrial_profit (
    period TEXT NOT NULL,
    source_url TEXT,
    publish_date TEXT,
    publish_date_est INTEGER NOT NULL DEFAULT 1,
    revenue_ytd REAL,
    revenue_yoy REAL,
    cost_ytd REAL,
    cost_yoy REAL,
    profit_ytd REAL,
    profit_yoy REAL,
    title TEXT,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ingest_time TEXT NOT NULL,
    PRIMARY KEY (period, revision)
  )`

/** 表与索引（不含视图） */
export const DDL_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // ---- 同步日志；校验结果也写入此表，api='validate:<table>'；重置操作 api='reset:<source>' ----
  `CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    source TEXT NOT NULL,
    api TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    last_date TEXT,
    min_date TEXT,
    max_date TEXT,
    fetched_max_date TEXT,
    run_mode TEXT,
    row_count INTEGER DEFAULT 0,
    inserted INTEGER DEFAULT 0,
    total_rows INTEGER,
    status TEXT NOT NULL,
    error TEXT,
    notes TEXT,
    duration_ms INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sync_log_source ON sync_log(source, id)`,
  `CREATE INDEX IF NOT EXISTS idx_sync_log_run ON sync_log(run_id)`,

  // ---- 数据源注册表（UI 状态页用，随 sync 前初始化写入）----
  `CREATE TABLE IF NOT EXISTS source_meta (
    source TEXT PRIMARY KEY,
    name_zh TEXT NOT NULL,
    provider TEXT NOT NULL,
    freq TEXT NOT NULL,
    raw_table TEXT,
    description TEXT,
    sort_order INTEGER NOT NULL DEFAULT 100
  )`,

  // ---- 月频/季频/低频指标表（只追加，保留 vintage；最新值见 v_macro_latest，PIT 可得日见 v_macro_pit）----
  // period: 月频 YYYY-MM，季频 YYYYQn，不定期 YYYYMMDD
  // publish_date: YYYYMMDD。实际/官方日程日为 publish_date_est=0，规则估算为 1。
  //   发布日解析规则「估算只升不降、实际优先」见 scripts/release.ts；同一天的值变化或发布日变化都追加新 vintage 行。
  //   caliber：口径标记（如社融首次发布口径 / 现行口径、Tushare 口径断点；阶段二 step 2 起使用）。
  // vintage: 入库时点（YYYY-MM-DDTHH:mm:ss）
  `CREATE TABLE IF NOT EXISTS macro_raw (
    indicator TEXT NOT NULL,
    period TEXT NOT NULL,
    value REAL,
    unit TEXT,
    freq TEXT NOT NULL,
    publish_date TEXT,
    publish_date_est INTEGER NOT NULL DEFAULT 0,
    vintage TEXT NOT NULL,
    source TEXT NOT NULL,
    source_url TEXT,
    ingest_time TEXT NOT NULL,
    caliber TEXT,
    PRIMARY KEY (indicator, period, vintage)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_macro_raw_ind_period ON macro_raw(indicator, period)`,

  // ---- 指标元数据 ----
  `CREATE TABLE IF NOT EXISTS indicator_meta (
    indicator TEXT PRIMARY KEY,
    name_zh TEXT NOT NULL,
    unit TEXT,
    freq TEXT NOT NULL,
    source TEXT NOT NULL,
    category TEXT,
    direction_hint TEXT,
    publish_rule TEXT,
    notes TEXT,
    sort_order INTEGER NOT NULL DEFAULT 100,
    release_series TEXT,
    caliber_breaks TEXT
  )`,

  // ---- 发布日历：每个发布程序列每一期的最佳已知发布日（估算只升不降、实际优先）----
  // origin：日期来源（合并规则：估算只升不降、实际优先）。cn_schedule / tushare_cn_schedule（统计局官方日程）| pbc_news / pbc_*_report（央行发布列表或报告）
  //        | article_page（文章页内发布时间）| rule / nominal_rule（保守规则）| placeholder_rule（占位）
  // 程列键与 data-staging/release_calendar_unified.csv 一致：pbc_money、pbc_afre_stock、pbc_afre_flow、cpi、ppi、pmi、
  // industrial_va、industrial_profit、gdp；另有本项目的 lpr。
  `CREATE TABLE IF NOT EXISTS release_calendar (
    release_series TEXT NOT NULL,
    period TEXT NOT NULL,
    publish_date TEXT NOT NULL,
    is_est INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL,
    evidence TEXT,
    note TEXT,
    first_seen TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (release_series, period)
  )`,

  // ---- 待补抓队列：某个源里抓失败或不完整的片段，增量同步优先补它，补齐后记 resolved_at ----
  `CREATE TABLE IF NOT EXISTS sync_gap (
    source TEXT NOT NULL,
    gap_key TEXT NOT NULL,
    reason TEXT,
    first_seen TEXT NOT NULL,
    last_attempt TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    resolved_at TEXT,
    PRIMARY KEY (source, gap_key)
  )`,

  // ---- 列级单位元数据 ----
  `CREATE TABLE IF NOT EXISTS column_meta (
    table_name TEXT NOT NULL,
    column_name TEXT NOT NULL,
    unit TEXT,
    canonical_unit TEXT,
    multiplier REAL,
    note TEXT,
    PRIMARY KEY (table_name, column_name)
  )`,

  // ---- 序列元数据（daily_info 板块代码、两融交易所等）----
  `CREATE TABLE IF NOT EXISTS series_meta (
    dataset TEXT NOT NULL,
    series_key TEXT NOT NULL,
    role TEXT,
    valid_from TEXT,
    valid_to TEXT,
    is_stable INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    PRIMARY KEY (dataset, series_key)
  )`,

  // ---- 免费源原始文件留档（文件 + 哈希）----
  `CREATE TABLE IF NOT EXISTS raw_archive (
    source TEXT NOT NULL,
    chunk_key TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER,
    rows INTEGER,
    PRIMARY KEY (source, chunk_key, fetched_at)
  )`,

  // ---- 因子宽表（阶段一仅建表预留，不计算；阶段二写入）----
  `CREATE TABLE IF NOT EXISTS factor_wide (
    trade_date TEXT NOT NULL,
    factor_name TEXT NOT NULL,
    value REAL,
    percentile REAL,
    direction TEXT,
    data_date TEXT,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (trade_date, factor_name)
  )`,
  `CREATE TABLE IF NOT EXISTS factor_meta (
    factor_name TEXT PRIMARY KEY,
    name_zh TEXT NOT NULL,
    category TEXT,
    source_indicators TEXT,
    direction TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    calc_note TEXT,
    sort_order INTEGER NOT NULL DEFAULT 100
  )`,

  // ---- 派生：涨跌停家数（由 raw_daily + raw_stk_limit 自算，按交易日覆盖）----
  `CREATE TABLE IF NOT EXISTS limit_stats (
    trade_date TEXT PRIMARY KEY,
    total_stocks INTEGER NOT NULL,
    up_limit_count INTEGER NOT NULL,
    down_limit_count INTEGER NOT NULL,
    up_limit_ratio REAL,
    down_limit_ratio REAL,
    source TEXT NOT NULL,
    computed_at TEXT NOT NULL
  )`,

  // ---- 免费源原始表（结构固定，append-only + revision）----
  // akshare bond_china_yield：中债/中短期票据/商业银行债收益率曲线（源列名为 "3月","6月",... 映射为 ASCII）
  `CREATE TABLE IF NOT EXISTS raw_bond_china_yield (
    date TEXT NOT NULL,
    curve_name TEXT NOT NULL,
    y_3m REAL, y_6m REAL, y_1y REAL, y_3y REAL, y_5y REAL, y_7y REAL, y_10y REAL, y_30y REAL,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ingest_time TEXT NOT NULL,
    PRIMARY KEY (date, curve_name, revision)
  )`,
  // akshare macro_china_gyzjz：规模以上工业增加值同比（月度）
  `CREATE TABLE IF NOT EXISTS raw_ak_gyzjz (
    month TEXT NOT NULL,
    yoy REAL,
    accu REAL,
    source_publish_hint TEXT,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision)
  )`,
  // 国家统计局官网「全国规模以上工业企业利润」发布文章表格（累计值，亿元 / %）
  RAW_NBS_PROFIT_DDL,
  // 中国人民银行官网「社会融资规模存量统计表」（万亿元 / %），长表保留所有项目
  `CREATE TABLE IF NOT EXISTS raw_pbc_afre_stock (
    period TEXT NOT NULL,
    item TEXT NOT NULL,
    stock REAL,
    growth_rate REAL,
    unit TEXT,
    publish_date TEXT,
    publish_date_est INTEGER NOT NULL DEFAULT 1,
    source_url TEXT,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ingest_time TEXT NOT NULL,
    PRIMARY KEY (period, item, revision)
  )`,
  // 中国人民银行官网「社会融资规模增量统计表」（亿元），长表保留所有项目
  `CREATE TABLE IF NOT EXISTS raw_pbc_afre_flow (
    period TEXT NOT NULL,
    item TEXT NOT NULL,
    value REAL,
    unit TEXT,
    publish_date TEXT,
    publish_date_est INTEGER NOT NULL DEFAULT 1,
    source_url TEXT,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    ingest_time TEXT NOT NULL,
    PRIMARY KEY (period, item, revision)
  )`,

  // ---- 市场温度辅助层（item 26 / A+B 9 项）：raw 市场面数据，append-only + revision ----
  `CREATE TABLE IF NOT EXISTS raw_market_turnover (
    trade_date TEXT NOT NULL,
    sh_a_amount_yi REAL, sh_star_amount_yi REAL, sz_market_amount_yi REAL, total_amount_yi REAL,
    sh_a_float_mv_yi REAL, sh_star_float_mv_yi REAL, sz_market_float_mv_yi REAL, total_float_mv_yi REAL,
    total_mv_yi REAL, com_count_total REAL, turnover_float_pct REAL, turnover_total_mv_pct REAL, star_included INTEGER,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (trade_date, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_market_below_net_asset (
    trade_date TEXT NOT NULL,
    below_net_asset REAL, total_company REAL, below_net_asset_pct REAL, close REAL,
    quantile_all_history REAL, quantile_recent_10y REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (trade_date, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_market_dividend_erp_monthly (
    month TEXT NOT NULL,
    trade_date TEXT, weight_date TEXT,
    dv_w REAL, dv_w_skipnull REAL, dv_mv REAL, w_nonnull REAL,
    y_gov_10y REAL, erp_dv_w_pct REAL, erp_dv_mv_pct REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_market_new_fund_monthly (
    month TEXT NOT NULL,
    n_equity_shareclasses REAL, n_stock REAL, n_mixed REAL, n_with_issue_amount REAL,
    shares_stock_yi REAL, shares_mixed_yi REAL, shares_equity_yi REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_market_new_fund_em_monthly (
    month TEXT NOT NULL,
    n_equity_funds REAL, n_active REAL, n_index REAL,
    shares_equity_yi REAL, shares_active_yi REAL, shares_index_yi REAL,
    n_1day_funds REAL, shares_1day_yi REAL, max_fund_shares_yi REAL, n_missing_shares REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_market_new_fund_em_top (
    fund_code TEXT NOT NULL, fund_base_name TEXT, fund_type TEXT, company TEXT,
    sub_start TEXT NOT NULL, sub_end TEXT, sub_days REAL, is_1day INTEGER, shares_yi REAL, establish_date TEXT,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (fund_code, sub_start, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS raw_repurchase_monthly (
    month TEXT NOT NULL,
    n_ann_rows REAL, n_board_plan REAL, plan_amount_yi REAL,
    n_completed REAL, completed_amount_yi REAL, n_shareholder_approved REAL, n_other REAL,
    source TEXT NOT NULL, revision INTEGER NOT NULL, ingest_time TEXT NOT NULL,
    PRIMARY KEY (month, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS market_import_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    imported_at TEXT NOT NULL,
    staging_file TEXT NOT NULL,
    target_table TEXT NOT NULL,
    rows INTEGER NOT NULL,
    inserted INTEGER NOT NULL,
    unchanged INTEGER NOT NULL,
    revised INTEGER NOT NULL,
    sha256 TEXT,
    manifest_sha256 TEXT,
    verified INTEGER NOT NULL DEFAULT 0,
    notes TEXT
  )`,
]

/** 视图：每次打开库时重建（DROP + CREATE）。日频日期一律 YYYYMMDD，跨表可直接按日期关联。 */
export const VIEW_DEFINITIONS: Array<{ name: string; sql: string }> = [
  {
    // 最新 vintage 的指标值。回测取数应读 v_macro_pit（含 PIT 可得日），本视图只用于展示最新值。
    name: 'v_macro_latest',
    sql: `CREATE VIEW v_macro_latest AS
     SELECT indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, source_url, ingest_time, caliber
     FROM (
       SELECT m.*, ROW_NUMBER() OVER (PARTITION BY indicator, period ORDER BY vintage DESC) AS rn
       FROM macro_raw m
     ) WHERE rn = 1`,
  },
  {
    // PIT 对齐：available_date = 发布日之后第 1 个上交所交易日（+1 交易日缓冲）。
    // as-of 取数规则：某交易日的信号只能用 available_date <= 该交易日（严格早于信号日则更保守）的行。
    name: 'v_macro_pit',
    sql: `CREATE VIEW v_macro_pit AS
     SELECT m.indicator, m.period, m.value, m.unit, m.freq, m.publish_date, m.publish_date_est, m.caliber,
            (SELECT c.cal_date FROM raw_trade_cal c
              WHERE c.exchange = 'SSE' AND c.is_open = 1 AND c.cal_date > m.publish_date
              ORDER BY c.cal_date LIMIT 1) AS available_date
     FROM v_macro_latest m`,
  },
  {
    name: 'v_index_dailybasic_latest',
    sql: `CREATE VIEW v_index_dailybasic_latest AS
     SELECT ts_code, trade_date, total_mv, float_mv, total_share, float_share, free_share,
            turnover_rate, turnover_rate_f, pe, pe_ttm, pb,
            total_mv / 1e8 AS total_mv_yi, float_mv / 1e8 AS float_mv_yi,
            source, revision, ingest_time
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) AS rn
       FROM raw_index_dailybasic r
     ) WHERE rn = 1`,
  },
  {
    name: 'v_index_daily_latest',
    sql: `CREATE VIEW v_index_daily_latest AS
     SELECT ts_code, trade_date, close, open, high, low, pre_close, change, pct_chg, vol, amount,
            amount / 1e5 AS amount_yi,
            source, revision, ingest_time
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) AS rn
       FROM raw_index_daily r
     ) WHERE rn = 1`,
  },
  {
    // 中债国债收益率曲线日频干净序列
    name: 'v_bond_yield_daily',
    sql: `CREATE VIEW v_bond_yield_daily AS
     SELECT date, y_3m, y_6m, y_1y, y_3y, y_5y, y_7y, y_10y, y_30y, revision, ingest_time
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY date ORDER BY revision DESC) AS rn
       FROM raw_bond_china_yield r
       WHERE curve_name = '中债国债收益率曲线'
     ) WHERE rn = 1`,
  },
  {
    // 两融按交易日汇总（全部交易所）。is_complete：应有交易所数齐全（2023-02-13 北交所两融上线前 2 所，之后 3 所）。
    // 不完整的交易日 provisional = 1：交易所披露不同步造成的单边日，因子不得使用。
    name: 'v_margin_daily',
    sql: `CREATE VIEW v_margin_daily AS
     SELECT trade_date,
            COUNT(*) AS exchange_count,
            CASE WHEN trade_date < '20230213' THEN 2 ELSE 3 END AS expected_exchange_count,
            CASE WHEN COUNT(*) >= CASE WHEN trade_date < '20230213' THEN 2 ELSE 3 END THEN 1 ELSE 0 END AS is_complete,
            CASE WHEN COUNT(*) >= CASE WHEN trade_date < '20230213' THEN 2 ELSE 3 END THEN 0 ELSE 1 END AS provisional,
            SUM(rzye) AS rzye_total, SUM(rzmre) AS rzmre_total, SUM(rzche) AS rzche_total,
            SUM(rqye) AS rqye_total, SUM(rzrqye) AS rzrqye_total,
            SUM(rzye) / 1e8 AS rzye_total_yi, SUM(rzmre) / 1e8 AS rzmre_total_yi, SUM(rzche) / 1e8 AS rzche_total_yi,
            SUM(rqye) / 1e8 AS rqye_total_yi, SUM(rzrqye) / 1e8 AS rzrqye_total_yi
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY trade_date, exchange_id ORDER BY revision DESC) AS rn
       FROM raw_margin r
     ) WHERE rn = 1
     GROUP BY trade_date`,
  },
  {
    // 因子口径：只用沪深两市（北交所占比约 0.3%，且披露更晚）。两融数据固定滞后 T−1 使用。
    name: 'v_margin_sh_sz_daily',
    sql: `CREATE VIEW v_margin_sh_sz_daily AS
     SELECT trade_date,
            COUNT(*) AS exchange_count,
            CASE WHEN COUNT(*) >= 2 THEN 1 ELSE 0 END AS is_complete,
            CASE WHEN COUNT(*) >= 2 THEN 0 ELSE 1 END AS provisional,
            SUM(rzye) AS rzye_total, SUM(rzmre) AS rzmre_total, SUM(rzche) AS rzche_total,
            SUM(rqye) AS rqye_total, SUM(rzrqye) AS rzrqye_total,
            SUM(rzye) / 1e8 AS rzye_total_yi, SUM(rzmre) / 1e8 AS rzmre_total_yi, SUM(rzche) / 1e8 AS rzche_total_yi,
            SUM(rqye) / 1e8 AS rqye_total_yi, SUM(rzrqye) / 1e8 AS rzrqye_total_yi
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY trade_date, exchange_id ORDER BY revision DESC) AS rn
       FROM raw_margin r
       WHERE exchange_id IN ('SSE', 'SZSE')
     ) WHERE rn = 1
     GROUP BY trade_date`,
  },
  {
    name: 'v_daily_info_latest',
    sql: `CREATE VIEW v_daily_info_latest AS
     SELECT trade_date, ts_code, ts_name, com_count, total_share, float_share, total_mv, float_mv,
            amount, vol, trans_count, pe, tr, exchange, source, revision, ingest_time
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY trade_date, ts_code ORDER BY revision DESC) AS rn
       FROM raw_daily_info r
     ) WHERE rn = 1`,
  },
  {
    // 市场换手率（自选分母重算）：沪市 A 股用 SH_A，深市股票用 SZ_MARKET（实测 = SZ_MAIN + SZ_GEM）。
    // 源 tr 沪深分母不同不可跨比，这里统一用成交额 / 流通市值（另给总市值口径）。单位：金额与市值亿元，换手率 %。
    name: 'v_market_turnover_daily',
    sql: `CREATE VIEW v_market_turnover_daily AS
     SELECT h.trade_date,
            h.total_mv AS sh_total_mv, h.float_mv AS sh_float_mv, h.amount AS sh_amount, h.tr AS sh_tr_src,
            z.total_mv AS sz_total_mv, z.float_mv AS sz_float_mv, z.amount AS sz_amount, z.tr AS sz_tr_src,
            h.amount + z.amount AS all_a_amount,
            h.float_mv + z.float_mv AS all_a_float_mv,
            h.total_mv + z.total_mv AS all_a_total_mv,
            CASE WHEN h.float_mv > 0 THEN h.amount / h.float_mv * 100 END AS sh_turnover_float,
            CASE WHEN z.float_mv > 0 THEN z.amount / z.float_mv * 100 END AS sz_turnover_float,
            CASE WHEN h.float_mv + z.float_mv > 0 THEN (h.amount + z.amount) / (h.float_mv + z.float_mv) * 100 END AS all_a_turnover_float,
            CASE WHEN h.total_mv > 0 THEN h.amount / h.total_mv * 100 END AS sh_turnover_total,
            CASE WHEN z.total_mv > 0 THEN z.amount / z.total_mv * 100 END AS sz_turnover_total
     FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) AS rn
             FROM raw_daily_info WHERE ts_code = 'SH_A') h
     JOIN (SELECT *, ROW_NUMBER() OVER (PARTITION BY trade_date ORDER BY revision DESC) AS rn
             FROM raw_daily_info WHERE ts_code = 'SZ_MARKET') z ON z.trade_date = h.trade_date
     WHERE h.rn = 1 AND z.rn = 1`,
  },
  {
    name: 'v_daily_basic_latest',
    sql: `CREATE VIEW v_daily_basic_latest AS
     SELECT ts_code, trade_date, close, turnover_rate, turnover_rate_f, volume_ratio, pe, pe_ttm, pb,
            ps, ps_ttm, dv_ratio, dv_ttm, total_share, float_share, free_share, total_mv, circ_mv,
            total_mv / 1e4 AS total_mv_yi, circ_mv / 1e4 AS circ_mv_yi,
            source, revision, ingest_time
     FROM (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY ts_code, trade_date ORDER BY revision DESC) AS rn
       FROM raw_daily_basic r
     ) WHERE rn = 1`,
  },
]

/** 数据源注册信息（与 scripts 中的 SourceDef.key 一一对应） */
export const SOURCE_REGISTRY: SourceMeta[] = [
  {
    key: 'trade_cal', nameZh: '交易日历（上交所）', provider: 'Tushare', freq: '日频', rawTable: 'raw_trade_cal',
    description: 'trade_cal：判断开市日，用于增量调度与日期连续性校验', sortOrder: 10,
  },
  {
    key: 'cn_schedule', nameZh: '发布日程（统计局）', provider: 'Tushare', freq: '按年', rawTable: 'raw_cn_schedule',
    description: 'cn_schedule：国家统计局官方发布日程，只保留当年（须年内抓取留存）；写入 release_calendar', sortOrder: 12,
  },
  {
    key: 'release_calendar', nameZh: '发布日历（央行）', provider: '中国人民银行官网', freq: '月频', rawTable: 'release_calendar',
    description: '央行调查统计司发布列表：金融统计数据报告、社会融资规模存量报告的真实发布日；写入 release_calendar', sortOrder: 14,
  },
  {
    key: 'index_dailybasic', nameZh: '指数估值 PE/PB/换手率', provider: 'Tushare', freq: '日频', rawTable: 'raw_index_dailybasic',
    description: 'index_dailybasic：000300.SH / 000905.SH / 000852.SH / 000985.CSI / 399006.SZ / 000016.SH', sortOrder: 20,
  },
  {
    key: 'index_daily', nameZh: '指数日线行情', provider: 'Tushare', freq: '日频', rawTable: 'raw_index_daily',
    description: 'index_daily：指数收盘价与成交额（阶段二 200 日线风控、回测基准用）', sortOrder: 25,
  },
  {
    key: 'cn_m', nameZh: '货币供应量 M0/M1/M2', provider: 'Tushare', freq: '月频', rawTable: 'raw_cn_m',
    description: 'cn_m：余额与同比/环比；M1 口径断点在 2024-12（库内余额该月跳增 71%）', sortOrder: 30,
  },
  {
    key: 'cn_cpi', nameZh: 'CPI 居民消费价格', provider: 'Tushare', freq: '月频', rawTable: 'raw_cn_cpi',
    description: 'cn_cpi：同比/环比/累计（保留全国/城市/农村分组原始字段）', sortOrder: 32,
  },
  {
    key: 'cn_ppi', nameZh: 'PPI 工业生产者出厂价格', provider: 'Tushare', freq: '月频', rawTable: 'raw_cn_ppi',
    description: 'cn_ppi：ppi_yoy / ppi_mom 及生产资料/生活资料分组', sortOrder: 34,
  },
  {
    key: 'cn_pmi', nameZh: 'PMI 采购经理指数', provider: 'Tushare', freq: '月频', rawTable: 'raw_cn_pmi',
    description: 'cn_pmi：制造业/非制造业/综合；字段映射按 Tushare 文档（pmi011400=产成品库存）', sortOrder: 36,
  },
  {
    key: 'cn_gdp', nameZh: 'GDP 国内生产总值', provider: 'Tushare', freq: '季频', rawTable: 'raw_cn_gdp',
    description: 'cn_gdp：累计值（亿元）与累计同比（%）', sortOrder: 38,
  },
  {
    key: 'margin', nameZh: '两融余额（沪/深/北交易所）', provider: 'Tushare', freq: '日频（T−1）', rawTable: 'raw_margin',
    description: 'margin：融资余额/融资买入/融券余额等，源单位元；按交易所逐日校验完整性；因子只用沪深两市、滞后 T−1', sortOrder: 40,
  },
  {
    key: 'daily_info', nameZh: '市场统计（成交额/换手率/市值/PE）', provider: 'Tushare', freq: '日频', rawTable: 'raw_daily_info',
    description: 'daily_info：沪/深市场各板块，amount 单位亿元、tr 为换手率(%)；因子只用稳定序列（见 series_meta）', sortOrder: 42,
  },
  {
    key: 'daily_basic', nameZh: '个股每日指标快照', provider: 'Tushare', freq: '日频（最新交易日快照）', rawTable: 'raw_daily_basic',
    description: 'daily_basic：仅落最新交易日全市场快照（换手率/PE/股息率 dv_ttm 等），用于交叉校验与股息率合成', sortOrder: 44,
  },
  {
    key: 'shibor_lpr', nameZh: 'LPR 贷款市场报价利率', provider: 'Tushare（回退 akshare）', freq: '月频（每月 20 日）', rawTable: 'raw_shibor_lpr',
    description: 'shibor_lpr：1Y/5Y LPR；单次全量调用（接口配额很低，实测 5 次/天），冷却期或失败时回退 akshare macro_china_lpr', sortOrder: 46,
  },
  {
    key: 'limit_stats', nameZh: '涨跌停家数（自算）', provider: 'Tushare daily + stk_limit', freq: '日频', rawTable: 'raw_daily',
    description: '由 daily 收盘价与 stk_limit 涨跌停价合并计算涨停/跌停家数；默认仅拉最近 N 个交易日（--limit-days，默认 60）', sortOrder: 48,
  },
  {
    key: 'bond_china_yield', nameZh: '国债收益率曲线（10Y/1Y/30Y 等）', provider: 'akshare · 中国债券信息网', freq: '日频', rawTable: 'raw_bond_china_yield',
    description: 'bond_china_yield：中债国债/中短期票据(AAA)/商业银行债(AAA) 曲线，含 10Y；akshare 按年分段抓取，原始文件与哈希留档', sortOrder: 50,
  },
  {
    key: 'gy_zjz', nameZh: '工业增加值同比', provider: 'akshare · 国家统计局', freq: '月频', rawTable: 'raw_ak_gyzjz',
    description: 'macro_china_gyzjz：规模以上工业增加值同比/累计增长；1 月通常不单独发布', sortOrder: 52,
  },
  {
    key: 'pbc_afre', nameZh: '社会融资规模存量/增量', provider: '中国人民银行官网', freq: '月频', rawTable: 'raw_pbc_afre_stock',
    description: '央行调查统计司年度统计表（2019 年至今）：存量（万亿元）与增速、增量（亿元）；不使用滞后的东财版', sortOrder: 54,
  },
  {
    key: 'nbs_industrial_profit', nameZh: '工业企业利润总额（累计）', provider: '国家统计局官网', freq: '月频', rawTable: 'raw_nbs_industrial_profit',
    description: '统计局「全国规模以上工业企业利润」发布文章：营业收入/利润总额累计值及同比，发布日期取文章页内发布时间', sortOrder: 56,
  },
  {
    key: 'sf_month', nameZh: '社融增量/存量（Tushare sf_month）', provider: 'Tushare', freq: '月频', rawTable: 'raw_tushare_sf_month',
    description: 'sf_month：社融增量（亿元）与存量期末值（万亿元），修订值（2002-01 起共 299 个月）；与央行年度表、首次发布口径分表存放、互不覆盖', sortOrder: 58,
  },
  {
    key: 'repurchase', nameZh: '回购预案/完成（Tushare repurchase）', provider: 'Tushare', freq: '月频', rawTable: 'raw_repurchase_monthly',
    description: 'repurchase：按 ann_date 逐月全历史，proc 口径分预案/完成/股东大会通过/其他汇总（金额亿元）；市场温度辅助层回购预案事件温度计，不用东财最新公告口径', sortOrder: 60,
  },
]

const M1_BREAK =
  '[{"from":"2024-12","kind":"caliber_change","note":"M1 统计口径修订（纳入个人活期存款与非银支付机构备付金）。Tushare 序列自 2024-12 起用新口径：余额由 65.09 万亿元跳增至 111.31 万亿元（+71%）。跨断点的余额自算同比、M1−M2 剪刀差失真，须用官方同比或分段处理"}]'

/** macro_raw 指标元数据（同时作为发布日规则、单位与口径说明）。releaseSeries 决定发布日程序列。 */
export const INDICATOR_REGISTRY: IndicatorMeta[] = [
  // --- cn_m（月频）---
  { indicator: 'm0', nameZh: 'M0 余额', unit: '亿元', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '活性观察', publishRule: '央行发布日历实际日；无实际日时：2021 起次月 15 日，2014–2020 次月 21 日', notes: 'Tushare 终值', sortOrder: 10, releaseSeries: 'pbc_money' },
  { indicator: 'm0_yoy', nameZh: 'M0 同比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '活性观察', publishRule: '同上（pbc_money）', notes: '', sortOrder: 11, releaseSeries: 'pbc_money' },
  { indicator: 'm0_mom', nameZh: 'M0 环比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '活性观察', publishRule: '同上（pbc_money）', notes: '', sortOrder: 12, releaseSeries: 'pbc_money' },
  { indicator: 'm1', nameZh: 'M1 余额', unit: '亿元', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '越大越利多', publishRule: '同上（pbc_money）', notes: 'M1 口径断点 2024-12：自该月起用新口径，余额跳增 71%，2024-12 前后余额不可直接比较', sortOrder: 13, releaseSeries: 'pbc_money', caliberBreaks: M1_BREAK },
  { indicator: 'm1_yoy', nameZh: 'M1 同比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '越大越利多', publishRule: '同上（pbc_money）', notes: 'M1 口径断点 2024-12；余额自算同比跨断点失真，只用官方同比或分段处理；Tushare 仅给终值', sortOrder: 14, releaseSeries: 'pbc_money', caliberBreaks: M1_BREAK },
  { indicator: 'm1_mom', nameZh: 'M1 环比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '越大越利多', publishRule: '同上（pbc_money）', notes: 'M1 口径断点 2024-12', sortOrder: 15, releaseSeries: 'pbc_money', caliberBreaks: M1_BREAK },
  { indicator: 'm2', nameZh: 'M2 余额', unit: '亿元', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '活性观察', publishRule: '同上（pbc_money）', notes: '', sortOrder: 16, releaseSeries: 'pbc_money' },
  { indicator: 'm2_yoy', nameZh: 'M2 同比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '越大越利多', publishRule: '同上（pbc_money）', notes: '', sortOrder: 17, releaseSeries: 'pbc_money' },
  { indicator: 'm2_mom', nameZh: 'M2 环比', unit: '%', freq: 'M', source: 'cn_m', category: '货币信用', directionHint: '活性观察', publishRule: '同上（pbc_money）', notes: '', sortOrder: 18, releaseSeries: 'pbc_money' },

  // --- cn_cpi（月频）---
  { indicator: 'cpi', nameZh: 'CPI 当月指数（上年同月=100）', unit: '指数', freq: 'M', source: 'cn_cpi', category: '通胀', directionHint: '观察', publishRule: '当年用统计局官方日程；其余次月 16 日（保守估算）', notes: '源字段 nt_val', sortOrder: 20, releaseSeries: 'cpi' },
  { indicator: 'cpi_yoy', nameZh: 'CPI 同比', unit: '%', freq: 'M', source: 'cn_cpi', category: '通胀', directionHint: '温和为正/过高为负', publishRule: '同上（cpi）', notes: '源字段 nt_yoy', sortOrder: 21, releaseSeries: 'cpi' },
  { indicator: 'cpi_mom', nameZh: 'CPI 环比', unit: '%', freq: 'M', source: 'cn_cpi', category: '通胀', directionHint: '观察', publishRule: '同上（cpi）', notes: '源字段 nt_mom', sortOrder: 22, releaseSeries: 'cpi' },

  // --- cn_ppi（月频）---
  { indicator: 'ppi_yoy', nameZh: 'PPI 同比', unit: '%', freq: 'M', source: 'cn_ppi', category: '通胀/盈利周期', directionHint: '越高越利多（盈利周期）', publishRule: '当年用统计局官方日程；其余次月 16 日（保守估算）', notes: '核心因子候选：滚动分位', sortOrder: 30, releaseSeries: 'ppi' },
  { indicator: 'ppi_mom', nameZh: 'PPI 环比', unit: '%', freq: 'M', source: 'cn_ppi', category: '通胀/盈利周期', directionHint: '观察', publishRule: '同上（ppi）', notes: '', sortOrder: 31, releaseSeries: 'ppi' },

  // --- cn_pmi（月频）---
  { indicator: 'pmi', nameZh: '制造业 PMI', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长', directionHint: '越高越利多', publishRule: '当年用统计局官方日程；其余次月 1 日（保守估算）', notes: '源字段 pmi010000；50 为荣枯线。字段映射依据 Tushare 文档 doc_id=325', sortOrder: 40, releaseSeries: 'pmi' },
  { indicator: 'pmi_production', nameZh: 'PMI 生产指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长', directionHint: '越高越利多', publishRule: '同上（pmi）', notes: '源字段 pmi010400（构成指数/生产）', sortOrder: 41, releaseSeries: 'pmi' },
  { indicator: 'pmi_new_orders', nameZh: 'PMI 新订单指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长', directionHint: '越高越利多', publishRule: '同上（pmi）', notes: '源字段 pmi010500（构成指数/新订单）', sortOrder: 42, releaseSeries: 'pmi' },
  { indicator: 'pmi_finished_inventory', nameZh: 'PMI 产成品库存指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长/库存', directionHint: '越低越利多（需求-库存缺口）', publishRule: '同上（pmi）', notes: '源字段 pmi011400（其他/产成品库存）；新订单−产成品库存为缺口', sortOrder: 43, releaseSeries: 'pmi' },
  { indicator: 'pmi_raw_inventory', nameZh: 'PMI 原材料库存指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长/库存', directionHint: '观察', publishRule: '同上（pmi）', notes: '源字段 pmi010700', sortOrder: 44, releaseSeries: 'pmi' },
  { indicator: 'pmi_non_mfg', nameZh: '非制造业商务活动指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长', directionHint: '越高越利多', publishRule: '同上（pmi）', notes: '源字段 pmi020100', sortOrder: 45, releaseSeries: 'pmi' },
  { indicator: 'pmi_composite', nameZh: '综合 PMI 产出指数', unit: '点', freq: 'M', source: 'cn_pmi', category: '增长', directionHint: '越高越利多', publishRule: '同上（pmi）', notes: '源字段 pmi030000', sortOrder: 46, releaseSeries: 'pmi' },

  // --- cn_gdp（季频）---
  { indicator: 'gdp', nameZh: 'GDP 累计值', unit: '亿元', freq: 'Q', source: 'cn_gdp', category: '增长', directionHint: '观察', publishRule: '季后次月 20 日（保守估算）', notes: '源字段 gdp：年内累计值（现价，亿元）', sortOrder: 50, releaseSeries: 'gdp' },
  { indicator: 'gdp_yoy', nameZh: 'GDP 累计同比', unit: '%', freq: 'Q', source: 'cn_gdp', category: '增长', directionHint: '观察', publishRule: '季后次月 20 日（保守估算）', notes: '源字段 gdp_yoy（不变价累计同比）', sortOrder: 51, releaseSeries: 'gdp' },

  // --- shibor_lpr（不定期，发布日=数据日期）---
  { indicator: 'lpr_1y', nameZh: 'LPR 1 年期', unit: '%', freq: 'D', source: 'shibor_lpr', category: '利率', directionHint: '下行越利多', publishRule: '发布日=数据日期', notes: '每月 20 日公布（节假日顺延）；主源 Tushare（配额很低，实测 5 次/天），被限时用 akshare 回退', sortOrder: 55, releaseSeries: 'lpr' },
  { indicator: 'lpr_5y', nameZh: 'LPR 5 年期以上', unit: '%', freq: 'D', source: 'shibor_lpr', category: '利率', directionHint: '下行越利多', publishRule: '发布日=数据日期', notes: '每月 20 日公布（节假日顺延）', sortOrder: 56, releaseSeries: 'lpr' },

  // --- gy_zjz（月频）---
  { indicator: 'industrial_va_yoy', nameZh: '工业增加值当月同比', unit: '%', freq: 'M', source: 'gy_zjz', category: '增长', directionHint: '越高越利多', publishRule: '当年用统计局官方日程；其余次月 21 日（保守估算）', notes: 'akshare macro_china_gyzjz「同比增长」；1—2 月合并发布，2 月当月值为空；源数据的「发布时间」不可靠，不采用', sortOrder: 60, releaseSeries: 'industrial_va' },
  { indicator: 'industrial_va_accu', nameZh: '工业增加值累计同比', unit: '%', freq: 'M', source: 'gy_zjz', category: '增长', directionHint: '越高越利多', publishRule: '同上（industrial_va）', notes: 'akshare macro_china_gyzjz「累计增长」', sortOrder: 61, releaseSeries: 'industrial_va' },

  // --- pbc_afre（月频）---
  { indicator: 'afre_stock', nameZh: '社融存量', unit: '万亿元', freq: 'M', source: 'pbc_afre', category: '信用', directionHint: '观察', publishRule: '央行发布日历实际日（2025-09 起社融并入金融统计数据报告，同日发布）；无实际日时：2021 起次月 15 日，之前次月 21 日', notes: '央行官网「社会融资规模存量统计表」；社融脉冲=存量同比的 12 个月变化（阶段二计算）', sortOrder: 70, releaseSeries: 'pbc_afre_stock' },
  { indicator: 'afre_stock_yoy', nameZh: '社融存量同比', unit: '%', freq: 'M', source: 'pbc_afre', category: '信用', directionHint: '越高越利多（脉冲）', publishRule: '同上（pbc_afre_stock）', notes: '官方 growth_rate；存量同比必须用官方值，不能用余额相除（年度基数修订）。核心因子候选：社融脉冲', sortOrder: 71, releaseSeries: 'pbc_afre_stock' },
  { indicator: 'afre_flow', nameZh: '社融增量（当月）', unit: '亿元', freq: 'M', source: 'pbc_afre', category: '信用', directionHint: '观察', publishRule: '同上（pbc_afre_flow，社融增量报告日）', notes: '央行官网「社会融资规模增量统计表」', sortOrder: 72, releaseSeries: 'pbc_afre_flow' },
  { indicator: 'afre_rmb_loans_yoy', nameZh: '社融口径人民币贷款存量同比', unit: '%', freq: 'M', source: 'pbc_afre', category: '信用', directionHint: '越高越利多', publishRule: '同上（pbc_afre_stock）', notes: '存量表「人民币贷款」增速', sortOrder: 73, releaseSeries: 'pbc_afre_stock' },
  { indicator: 'afre_government_bonds_yoy', nameZh: '政府债券存量同比', unit: '%', freq: 'M', source: 'pbc_afre', category: '信用', directionHint: '观察（财政发力）', publishRule: '同上（pbc_afre_stock）', notes: '存量表「政府债券」增速；注意政府债口径', sortOrder: 74, releaseSeries: 'pbc_afre_stock' },

  // --- nbs_industrial_profit（月频；只做展示与交叉验证，不进打分：样本短、累计同比每年换基数）---
  { indicator: 'industrial_profit_ytd', nameZh: '工业企业利润总额（1—N月累计）', unit: '亿元', freq: 'M', source: 'nbs_industrial_profit', category: '增长/盈利', directionHint: '越高越利多', publishRule: '文章页内发布时间（发布滞后须 20–60 天）；否则当年用官方日程，再否则次月 27 日（估算）', notes: '统计局官网发布文章表格「总计」行；累计值；1—2 月合并发布，period 记为 02 月', sortOrder: 80, releaseSeries: 'industrial_profit' },
  { indicator: 'industrial_profit_yoy', nameZh: '工业企业利润累计同比', unit: '%', freq: 'M', source: 'nbs_industrial_profit', category: '增长/盈利', directionHint: '越高越利多', publishRule: '同上（industrial_profit）', notes: '统计局可比口径同比（每年调查范围调整，历史基数不可直接比较）', sortOrder: 81, releaseSeries: 'industrial_profit' },
  { indicator: 'industrial_revenue_ytd', nameZh: '工业企业营业收入（1—N月累计）', unit: '亿元', freq: 'M', source: 'nbs_industrial_profit', category: '增长/盈利', directionHint: '观察', publishRule: '同上（industrial_profit）', notes: '', sortOrder: 82, releaseSeries: 'industrial_profit' },
  { indicator: 'industrial_revenue_yoy', nameZh: '工业企业营业收入累计同比', unit: '%', freq: 'M', source: 'nbs_industrial_profit', category: '增长/盈利', directionHint: '观察', publishRule: '同上（industrial_profit）', notes: '', sortOrder: 83, releaseSeries: 'industrial_profit' },
]

/** 阶段二基线因子（阶段一仅登记占位，不计算） */
/**
 * 六个因子的展示元数据（factor-spec-v1 §5.4 / factor-spec-v2 §3，冻结口径；阶段四清理掉阶段一占位文案）。
 * 研究层展示口径不变；seedMeta 每次打开库时按此更新非 status 字段。
 */
export const FACTOR_REGISTRY: FactorMeta[] = [
  { factorName: 'erp', nameZh: '股债利差 ERP', category: '估值/风险溢价', sourceIndicators: 'index_dailybasic(000300.SH pe_ttm); bond_yield_10y', direction: '越高越利多', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md；PE 口径为 Tushare 自算滚动市盈率，非中证官方', sortOrder: 10 },
  { factorName: 'afre_impulse', nameZh: '社融脉冲', category: '信用', sourceIndicators: 'afre_stock_yoy', direction: '越高越利多', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md；2019-11 及以前为首次发布口径，2019-12 起为现行口径', sortOrder: 20 },
  { factorName: 'pmi', nameZh: 'PMI', category: '增长', sourceIndicators: 'pmi', direction: '越高越利多', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 30 },
  { factorName: 'ppi_yoy', nameZh: 'PPI 同比', category: '通胀/盈利周期', sourceIndicators: 'ppi_yoy', direction: '越高越利多', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 40 },
  { factorName: 'bond_yield_10y_trend', nameZh: '10Y 国债收益率趋势', category: '利率/流动性', sourceIndicators: 'bond_yield_10y', direction: '下行越利多', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 50 },
  { factorName: 'margin_sentiment', nameZh: '两融情绪（反向）', category: '资金/热度', sourceIndicators: 'margin(SSE,SZSE).rzye; daily_info float_mv', direction: '越高越利空（反向）', status: 'active', calcNote: 'factor-spec-v1：月频 36 个月 / 日频 750 个可用观测中位秩分位；口径见 docs/factor-spec-v1.md', sortOrder: 60 },
]

const YI = '亿元'
const PCT = '%'

/** 列级单位元数据。统一口径：金额与市值用亿元（*_yi 列已在视图里换算好），比率用 %。 */
export const COLUMN_META_REGISTRY: ColumnMetaRow[] = [
  // 两融（源单位：元）
  ...['rzye', 'rzmre', 'rzche', 'rqye', 'rqyl', 'rzrqye', 'rqmcl'].map((c) => ({
    tableName: 'raw_margin', columnName: c, unit: '元', canonicalUnit: YI, multiplier: 1e-8, note: null,
  })),
  ...['rzye_total', 'rzmre_total', 'rzche_total', 'rqye_total', 'rzrqye_total'].map((c) => ({
    tableName: 'v_margin_daily', columnName: c, unit: '元', canonicalUnit: YI, multiplier: 1e-8, note: '全部交易所合计；*_yi 为亿元',
  })),
  ...['rzye_total', 'rzmre_total', 'rzche_total', 'rqye_total', 'rzrqye_total'].map((c) => ({
    tableName: 'v_margin_sh_sz_daily', columnName: c, unit: '元', canonicalUnit: YI, multiplier: 1e-8, note: '仅沪深两市；*_yi 为亿元',
  })),
  { tableName: 'v_margin_daily', columnName: 'provisional', unit: null, canonicalUnit: null, multiplier: null, note: '1 = 该交易日交易所数据不齐全（披露不同步），不可用于因子' },
  { tableName: 'v_margin_sh_sz_daily', columnName: 'provisional', unit: null, canonicalUnit: null, multiplier: null, note: '1 = 沪深两市数据不齐全，不可用于因子' },

  // 市场统计（源单位：亿元）
  ...['amount', 'total_mv', 'float_mv'].map((c) => ({ tableName: 'raw_daily_info', columnName: c, unit: YI, canonicalUnit: YI, multiplier: 1, note: null })),
  { tableName: 'raw_daily_info', columnName: 'tr', unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '源换手率：沪市约按总市值、深市约按流通市值，分母不同不可跨市场比较；请用 v_market_turnover_daily' },
  { tableName: 'raw_daily_info', columnName: 'pe', unit: '倍', canonicalUnit: null, multiplier: null, note: null },
  { tableName: 'raw_daily_info', columnName: 'com_count', unit: '家', canonicalUnit: null, multiplier: null, note: '上市/挂牌公司数' },
  ...['sh_amount', 'sz_amount', 'all_a_amount', 'sh_float_mv', 'sz_float_mv', 'all_a_float_mv', 'sh_total_mv', 'sz_total_mv', 'all_a_total_mv'].map((c) => ({
    tableName: 'v_market_turnover_daily', columnName: c, unit: YI, canonicalUnit: YI, multiplier: 1, note: null,
  })),
  ...['sh_turnover_float', 'sz_turnover_float', 'all_a_turnover_float'].map((c) => ({
    tableName: 'v_market_turnover_daily', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '成交额 / 流通市值 × 100',
  })),
  ...['sh_turnover_total', 'sz_turnover_total'].map((c) => ({
    tableName: 'v_market_turnover_daily', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '成交额 / 总市值 × 100',
  })),

  // 指数行情与估值
  { tableName: 'raw_index_daily', columnName: 'amount', unit: '千元', canonicalUnit: YI, multiplier: 1e-5, note: null },
  { tableName: 'raw_index_daily', columnName: 'vol', unit: '手', canonicalUnit: null, multiplier: null, note: null },
  { tableName: 'v_index_daily_latest', columnName: 'amount_yi', unit: YI, canonicalUnit: YI, multiplier: 1, note: '由 amount（千元）换算' },
  { tableName: 'raw_index_dailybasic', columnName: 'total_mv', unit: '元', canonicalUnit: YI, multiplier: 1e-8, note: '实测为元（Tushare 文档写万元，与数据不符）' },
  { tableName: 'raw_index_dailybasic', columnName: 'float_mv', unit: '元', canonicalUnit: YI, multiplier: 1e-8, note: '实测为元' },
  { tableName: 'raw_index_dailybasic', columnName: 'total_share', unit: '股', canonicalUnit: null, multiplier: null, note: null },
  ...['turnover_rate', 'turnover_rate_f'].map((c) => ({ tableName: 'raw_index_dailybasic', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: null })),
  ...['pe', 'pe_ttm', 'pb'].map((c) => ({ tableName: 'raw_index_dailybasic', columnName: c, unit: '倍', canonicalUnit: null, multiplier: null, note: 'Tushare 自算口径（非中证官方）；D4 已定以 Tushare 为主并记录差异' })),
  ...['total_mv_yi', 'float_mv_yi'].map((c) => ({ tableName: 'v_index_dailybasic_latest', columnName: c, unit: YI, canonicalUnit: YI, multiplier: 1, note: '由元换算' })),

  // 个股
  { tableName: 'raw_daily', columnName: 'amount', unit: '千元', canonicalUnit: YI, multiplier: 1e-5, note: null },
  { tableName: 'raw_daily', columnName: 'vol', unit: '手', canonicalUnit: null, multiplier: null, note: null },
  { tableName: 'raw_daily', columnName: 'close', unit: '元', canonicalUnit: null, multiplier: null, note: null },
  ...['up_limit', 'down_limit'].map((c) => ({ tableName: 'raw_stk_limit', columnName: c, unit: '元', canonicalUnit: null, multiplier: null, note: '无涨跌幅限制时为哨兵值 999999.999 / 0.01 或 99999.99 / 0' })),
  ...['total_mv', 'circ_mv'].map((c) => ({ tableName: 'raw_daily_basic', columnName: c, unit: '万元', canonicalUnit: YI, multiplier: 1e-4, note: null })),
  { tableName: 'raw_daily_basic', columnName: 'close', unit: '元', canonicalUnit: null, multiplier: null, note: null },
  { tableName: 'raw_daily_basic', columnName: 'turnover_rate', unit: PCT, canonicalUnit: PCT, multiplier: 1, note: null },
  { tableName: 'raw_daily_basic', columnName: 'dv_ttm', unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '股息率（TTM）；全市场约 33% 为空' },
  ...['total_mv_yi', 'circ_mv_yi'].map((c) => ({ tableName: 'v_daily_basic_latest', columnName: c, unit: YI, canonicalUnit: YI, multiplier: 1, note: '由万元换算' })),

  // 债券收益率
  ...['y_3m', 'y_6m', 'y_1y', 'y_3y', 'y_5y', 'y_7y', 'y_10y', 'y_30y'].map((c) => ({ tableName: 'v_bond_yield_daily', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: null })),

  // 社融
  { tableName: 'raw_pbc_afre_stock', columnName: 'stock', unit: '万亿元', canonicalUnit: YI, multiplier: 1e4, note: null },
  { tableName: 'raw_pbc_afre_stock', columnName: 'growth_rate', unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '官方同比；存量同比须用此列，不能用余额相除' },
  { tableName: 'raw_pbc_afre_flow', columnName: 'value', unit: '亿元', canonicalUnit: YI, multiplier: 1, note: null },

  // 其他宏观
  ...['yoy', 'accu'].map((c) => ({ tableName: 'raw_ak_gyzjz', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: null })),
  ...['profit_ytd', 'revenue_ytd', 'cost_ytd'].map((c) => ({ tableName: 'raw_nbs_industrial_profit', columnName: c, unit: '亿元', canonicalUnit: YI, multiplier: 1, note: '累计值' })),
  ...['profit_yoy', 'revenue_yoy', 'cost_yoy'].map((c) => ({ tableName: 'raw_nbs_industrial_profit', columnName: c, unit: PCT, canonicalUnit: PCT, multiplier: 1, note: '可比口径累计同比' })),

  // 涨跌停
  ...['up_limit_ratio', 'down_limit_ratio'].map((c) => ({ tableName: 'limit_stats', columnName: c, unit: '比例', canonicalUnit: null, multiplier: null, note: '0–1' })),

  // 日期列格式
  { tableName: 'raw_bond_china_yield', columnName: 'date', unit: null, canonicalUnit: null, multiplier: null, note: 'YYYYMMDD（入库时已由 YYYY-MM-DD 转换）' },
  { tableName: 'macro_raw', columnName: 'publish_date', unit: null, canonicalUnit: null, multiplier: null, note: 'YYYYMMDD' },
  { tableName: 'macro_raw', columnName: 'period', unit: null, canonicalUnit: null, multiplier: null, note: '月频 YYYY-MM；季频 YYYYQn；不定期 YYYYMMDD' },
]

const DI = 'daily_info'

/** daily_info 板块代码与两融交易所的序列元数据。isStable=1 的序列才允许进因子；其余只做展示。 */
export const SERIES_META_REGISTRY: SeriesMetaRow[] = [
  { dataset: 'margin', seriesKey: 'SSE', role: 'sh', validFrom: '20100331', validTo: null, isStable: true, note: '上交所；T 日数据约 T+1 09:05 更新' },
  { dataset: 'margin', seriesKey: 'SZSE', role: 'sz', validFrom: '20100331', validTo: null, isStable: true, note: '深交所；周五数据下周一才更新，单边日是常态' },
  { dataset: 'margin', seriesKey: 'BSE', role: 'bse', validFrom: '20230213', validTo: null, isStable: true, note: '北交所 2023-02-13 启动两融；占比约 0.3%，因子口径不用' },

  // 稳定序列（因子可用）
  { dataset: DI, seriesKey: 'SH_A', role: 'sh_a', validFrom: '20100104', validTo: null, isStable: true, note: '沪市 A 股；市值、成交额齐全，tr 按总市值口径' },
  { dataset: DI, seriesKey: 'SZ_MARKET', role: 'sz_market', validFrom: '20100104', validTo: null, isStable: true, note: '深市股票（实测 = SZ_MAIN + SZ_GEM）；全程连续' },
  { dataset: DI, seriesKey: 'SZ_MAIN', role: 'sz_main', validFrom: '20100104', validTo: null, isStable: true, note: '深市主板' },
  { dataset: DI, seriesKey: 'SZ_GEM', role: 'sz_gem', validFrom: '20100104', validTo: null, isStable: true, note: '创业板' },
  { dataset: DI, seriesKey: 'SH_B', role: 'sh_b', validFrom: '20100104', validTo: null, isStable: true, note: '沪市 B 股' },
  { dataset: DI, seriesKey: 'SH_STAR', role: 'sh_star', validFrom: '20190722', validTo: null, isStable: true, note: '科创板' },
  { dataset: DI, seriesKey: 'SH_MARKET', role: 'sh_market', validFrom: '20190102', validTo: null, isStable: true, note: '沪市整体（含基金、债券）' },

  // 不稳定或已停更的序列（只做展示；清单来自 2026-12-19 库内实测）
  { dataset: DI, seriesKey: 'SH_FUND', role: null, validFrom: '20100104', validTo: null, isStable: false, note: '沪市基金；无市值' },
  { dataset: DI, seriesKey: 'SH_FUND_ETF', role: null, validFrom: '20100104', validTo: null, isStable: false, note: '沪市 ETF' },
  { dataset: DI, seriesKey: 'SH_FUND_LOF', role: null, validFrom: '20100104', validTo: null, isStable: false, note: '沪市 LOF' },
  { dataset: DI, seriesKey: 'SH_FUND_REITs', role: null, validFrom: '20220304', validTo: null, isStable: false, note: null },
  { dataset: DI, seriesKey: 'SH_REP', role: null, validFrom: '20190102', validTo: null, isStable: false, note: '最新一日常缺' },
  { dataset: DI, seriesKey: 'SH_FUND_CEF', role: null, validFrom: '20100104', validTo: '20220321', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SH_FUND_METF', role: null, validFrom: '20100104', validTo: '20220902', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SH_FUND_REP', role: null, validFrom: '20100104', validTo: '20261027', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_A', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '2021-06-18 停更，由 SZ_MARKET 沿用；无换手率' },
  { dataset: DI, seriesKey: 'SZ_B', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_ABS', role: null, validFrom: '20180102', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_REP', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_CB', role: null, validFrom: '20100104', validTo: '20171229', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_COR', role: null, validFrom: '20100104', validTo: '20171229', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_ENT', role: null, validFrom: '20100104', validTo: '20171229', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_GOV', role: null, validFrom: '20100104', validTo: '20171229', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_BOND_CN', role: null, validFrom: '20180102', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_FUND', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_FUND_CEF', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_FUND_ETF', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_FUND_LOF', role: null, validFrom: '20100104', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_FUND_SF', role: null, validFrom: '20100104', validTo: '20201231', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_GEM_A', role: null, validFrom: '20200824', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_OPTION', role: null, validFrom: '20191223', validTo: '20210618', isStable: false, note: '已停更' },
  { dataset: DI, seriesKey: 'SZ_SME', role: null, validFrom: '20100104', validTo: '20210402', isStable: false, note: '已停更（中小板并入主板）' },
  { dataset: DI, seriesKey: 'SZ_WR', role: null, validFrom: '20100104', validTo: '20100212', isStable: false, note: '已停更' },
]
