# scripts：data-staging/authoritative-indicators 的抓取与构建脚本

这些脚本生成 `data-staging/authoritative-indicators/` 下的全部 CSV 与 manifest。外部只读来源：Tushare Pro API（环境变量 `TUSHARE_TOKEN`，2000 积分）、akshare（Legulegu 破净统计/全A PB/全A 股息率、东财新发基金/回购、QVIX、上交所期权日统计/风险指标）；库内 `data/macro.db` 只读 `mode=ro&immutable=1`。不改代码库/docs/规格，不写数据库。

## 环境
- Python 3.13；依赖 `pandas`、`numpy`、`requests`、`akshare==1.18.56`（或兼容版本）；`TUSHARE_TOKEN` 环境变量。
- 工作目录 `<work>` 放项目外临时目录（已清理）；输出 `<out>` 为本目录。
- Tushare 限速：实测 `daily_basic` 约 200 次/分钟（触发「频率超限」时脚本自动等待 20–120 秒重试）；`daily`/`fut_daily` 单次约 0.5–0.8 秒；`fut_daily` 单日返回全市场约 900–1100 行；`stk_holdertrade` 单次上限约 3000 行（2018 高峰月 5–8 千条须按 5 日分段）；`repurchase` 单次上限约 2000 行（按月/半月拆分）；`fund_basic` 单次 15000 行需 `limit/offset` 分页。
- akshare 限速：东财/乐咕/上交所约 0.15–0.35 秒/次；`option_daily_stats_sse(date=)` 0.1 秒/次。

## 脚本与顺序
| 顺序 | 脚本 | 用途 | 调用 | 本次实测 |
|---|---|---|---|---|
| 1 | `fetch_akshare.py` | Legulegu 破净股日频（2005+，同一公开接口）+ 全A PB/全A 股息率（参考）；QVIX 日频（50/300/500ETF、1000 指数）；东财新发基金（约近 3 年）；东财回购全量；上交所期权日统计 PCR 160 个日期、逐合约 IV 4 个日期 | `python fetch_akshare.py <work>` | 约 90 秒；破净 5327 行；QVIX 2858 日；新发 7422 份额类；回购 6100 条；PCR 409 行；IV 1659 合约行 |
| 2 | `fetch_tushare.py` | `stock_basic`（L/D/P，行业→剔金融）；`daily_basic` 月频 264 日 + 7 个关键窗口 143 日逐日 PB 汇总；CFFEX `fut_basic`+`fut_daily` 279 个日期→IF/IC/IM 主力基差；`repurchase`/`stk_holdertrade` 2018&2024 逐月（增减持 5 日分段）；`fund_basic` 全量分页 34,497 只（O/E + D） | `python fetch_tushare.py <work>` | 约 5 分钟（399 次 daily_basic 因限速重试；279 次 fut_daily；24 月回购+增减持；6 次 fund_basic）；`limit_list_d` 返回 40203 无权限（不在脚本内） |
| 3 | `build_db_series.py` | 库内构造：期限/信用利差日频+13 事件；全A总市值/GDP TTM 与年度→巴菲特指标月频+6 时点；v3 沪深300 重建股息率月频 + 10Y→股息率 ERP；库内 `limit_stats` 61 日 | `python build_db_series.py <out> [v3_csi300_monthly_csv]` | 数秒；5204/204/203/61 行 |
| 4 | `build_work_outputs.py` | 由 `<work>` 原始/汇总生成：破净率 Legulegu + Tushare 对照；新发基金 Tushare 月频 1998–2026 + 东财精分月频 2023–2026（A/C 去重）；东财回购月频+Tushare 回购/增减持 2018/2024 月频；QVIX 清洗；上交 PCR/IV 汇总；股指期货基差样本 | `python build_work_outputs.py <work> <out>` | 数秒；见各 CSV |
| 5 | `build_manifest.py` | 写 `manifest.json`（文件行数/字节/SHA-256、来源、接口实测、口径与局限） | `python build_manifest.py <out>` | 1 秒 |

## 解析/抓取要点（踩过的坑）
1. **破净率**：Legulegu 接口 `below-net-asset-statistics-data` 的 `ratio` 已是百分比（×100）；`close`/`quantile*` 可选。Tushare `daily_basic` 的 `pb` 空/≤0 需区分：`pb_below_1_pct` 分母为有效 `pb>0`；`ex_fin` 用 `stock_basic.industry` 含「银行/证券/保险/多元金融/信托/期货」剔除。Legulegu 总家数（约 5223–5225）与 Tushare 有效 PB 家数（5519）不同，差异来自 ST/负 PB/新股处理，对比时须理解。
2. **Tushare 全量拉取**：`daily_basic` 单日全市场，无日期范围时按 trade_date 逐日；`fund_basic` 单次 15000 行、默认按 `market` 分 O/E，需 `offset` 翻页（O 3 页 31417 条 + E 3080 条 + O-D 4511 条 = 34,497 只）；`repurchase` 单次 2000 行需按月/半月拆；`stk_holdertrade` 单次 3000 行需 5 日分段（否则高峰月截断，2018-09 会被截成 6000 条）；`fut_daily(trade_date)` 返回全交易所（含商品），按 `^(IF|IC|IM)\d{4}\.` 过滤，日历日后缀 `.CFX`，合约到期日用 `fut_basic.delist_date`。
3. **东财新发基金**：`FundNewIssue.aspx` 仅返回约近 3 年（本次 2023-01..2026-12；`y=2015` 等年份参数被忽略）；A/C 份额行重复填同一基金总募集份额（如 2024-11 中证A500ETF联接 A/C 各 79.96 亿份），必须按 `发行公司+去掉尾字母的简称+成立日期` 去重，否则总额翻倍；`募集份额` 亿份、340 行缺失；`集中认购期` 两位年份；一日售罄用起=止判定。
4. **Tushare 新发基金**：`fund_basic` 的 `issue_amount`（亿份）是份额类各自发行份额（A/C 不同，可相加），与东财重复口径不同；`fund_type=混合型` 含偏债/灵活配置等宽口径；`issue_amount` 最近 1–2 个月未回填（本次 2026-10 部分、11–12 为 0/空）；无认购天数，不能识别一日售罄。
5. **回购/增减持**：东财回购「最新公告日期」是最近进度更新，不是首次预案日（2018-10 只见 13 条更新，实际 Tushare 同日预案 203 条），不能当公告事件流；Tushare `repurchase` 同一计划分阶段多行（预案/股东大会通过/实施/完成）且 `amount` 为元，需按 `proc` 分层；`stk_holdertrade.change_vol` 单位是**股**（不是万股），`avg_price` 缺失 30–70%，金额只能估算，方向以股数为准；2018-10/2024-02 净增持为负。
6. **QVIX/期权**：Legulegu QVIX 上游停更/缺口：50ETF 有效到 2026-11-18；1000 指数 2026-03-13 后为 0（清洗为空）；300ETF 起 2019-12-23、500ETF 2022-09-19；SSE `option_risk_indicator_sse` 的 `IMPLC_VOLATLTY` 是小数（×100 得 %），用于补最新日；SSE `option_daily_stats_sse` 的「认沽/认购」已是百分比。
7. **股指期货**：主力按当日 `oi` 最大合约选取（非连续合约）；年化基差 `(fut/spot−1)*365/days_to_expiry` 在到期日近时极端放大，需同时看简单基差；`000852.SH` 中证 1000 指数 2005+ 在库内，与 IM 2022-07-22 上市匹配。
8. **库内总市值/巴菲特**：`SH_MARKET = SH_A + SH_B + SH_STAR`（2019-01-02 起），用 `SH_MARKET−SH_B` 得沪市 A 股（含科创板），再加 `SZ_MARKET`（深市总市值）；2019 前用 `SH_A + SH_STAR + SZ_MARKET`；2025-07-31 库内缺 `SH_A` 行自动用 `SH_MARKET−SH_B`（939,720.7 亿，与 market-factors 修复值一致）；`raw_cn_gdp.gdp` 为年内累计，差分得单季后滚动四季；按季末归属非 PIT（6 月末用 Q2，实际 7 月发布）。
9. **读取 DB**：必须 `file:///...?mode=ro&immutable=1`、uri=True，避免生成 `-shm/-wal`。
10. **临时目录**：本次抓取在项目外临时目录进行，完成后已删除；只保留脚本和输出。

## 一次性探测结论（未入脚本）
- Tushare 接口实测（2026-12-26，2000 积分 token）：`daily_basic`、`daily`、`repurchase`、`stk_holdertrade`、`fut_basic`、`fut_daily`、`fut_mapping`、`opt_basic`、`opt_daily`、`index_dailybasic`、`index_weight`、`fund_basic`、`stk_limit`、`stock_basic` 均可访问；`limit_list_d`、`opt_mkt_d`、`opt_factor`、`csrc_fund_new` 返回 40203 无权限；`holdertrade` 接口名错误（应为 `stk_holdertrade`）。`fund_basic` 需 `offset` 翻页。
- 上交所 `option_daily_stats_sse(date=)` 从 2015-02-09（50ETF 期权上市）起可取，单次 0.1 秒；`option_risk_indicator_sse(date=)` 可取历史合约 IV/Greeks（2015-06-15/2018-10-18/2024-02-05/2026-12-21 实测）。
- 基金业协会/同花顺：`fund_new_found_ths` 仅当前/待发 311 只；协会公开月度数据为存量规模口径，本次未找到免费结构化新发份额长历史。
