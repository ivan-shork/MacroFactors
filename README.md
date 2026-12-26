# A股宏观多因子分析系统（MacroFactors）

独立桌面应用（Electron + React + TypeScript + Vite + better-sqlite3），目标是通过一组宏观/估值/资金/情绪指标回答：
**当前宏观与市场状态如何、是否接近历史底部/顶部区域、建议总仓位几成、为什么**。

> 本仓库当前为 **阶段一（应用骨架 + 数据层 + A 组必改项）+ 阶段二（计算层 / 回测 / 社融历史入库 / ETF 全收益）+ 阶段三面板 MVP（三态：research / baseline_reference / advice）+ factor-spec-v2 可执行层 / 电池 / 向前跟踪账本 + 阶段四收尾（打包 / 回测结果页 / 景气时钟 / DB 路径统一 / raw 保留策略）**。
> 阶段二按 `docs/factor-spec-v1.md` 实现（研究层：因子/综合分/回测，保留不动）；阶段三按 `docs/design-spec.md` 与 `docs/prototype/overview.html` 实现总览 / 因子 / 分位 / 数据 4 模块 + 导航壳 + 主进程只读 IPC + 手动同步；factor-spec-v2 按 `docs/factor-spec-v2.md` 实现可执行层候选（固定五成 + MA200 叠加）、预登记电池、24 个月向前纸面跟踪账本与 panel_state 三态。
> 阶段二正式回测（v1）五条判定未通过（2/5），宏观综合分永远是研究展示；v2 电池首跑 5/5 通过（2026-12-21，group bt-v2-in-20261221-220853），跟踪 campaign `fwd-v2-2027-01` 已激活（`running`，窗口 2027-01 ~ 2028-12，当前已记录 0/24 个月）；当前 `panel_state` 为 `baseline_reference` / `candidate` / `passed` / `running`，跟踪达标才升 `advice`。详见 §9、§10、§11、§12。
> 与 2freedom、ETFTracking、TradeTraining 无代码/数据耦合，仅参考了 Electron 工程配置；不引入任何付费数据源。

---

## 1. 快速开始

环境要求：Windows 10/11、Node.js ≥ 18（实测 20.20.2）、npm ≥ 9、Python 3.10+（实测 3.13）。
Tushare 数据源需要环境变量 `TUSHARE_TOKEN`（沿用既有 Token，**不得硬编码**）；免费源不需要 Token。

```powershell
cd D:\workspace\avensProject\MacroFactors

# 1) 安装依赖（postinstall 会为 Electron ABI 重建 better-sqlite3）
npm install

# 2) 安装 Python 免费源抓取依赖（版本全部锁定）
pip install -r requirements.txt

# 3) 设置 Tushare Token（当前终端会话；或系统环境变量）
$env:TUSHARE_TOKEN = "你的token"

# 4) 首次同步（写入权威库 %APPDATA%\MacroFactors\macro.db；旧库 data\macro.db 首次打开时自动迁移；约 6–8 分钟，主要耗时为国债收益率按年分段抓取）
npm run sync

# 5) 启动 Electron 窗口（总览首屏：当前无仓位模式）
npm run dev
```

其他命令：

| 命令 | 说明 |
|---|---|
| `npm run dev` | 编译主进程与同步脚本并启动 Vite + Electron 窗口（开发态与打包态读取同一权威库 `%APPDATA%\MacroFactors\macro.db`，见 §12.2；支持界面「立即同步」） |
| `npm run build` | 编译 Electron 主进程 + 打包渲染进程到 `dist/` |
| `npm run pack` | `npm run build` + `npm run build:scripts` + `electron-builder --dir --win`（只生成 `release/win-unpacked/` 目录，不生成安装包） |
| `npm run dist` | 同上 + `electron-builder --win nsis`，生成 Windows x64 安装包 `release/MacroFactors-0.1.0-setup-x64.exe`（见 §12.1） |
| `npm run typecheck` | 渲染进程 / Electron / 同步脚本与测试 三套 TypeScript 类型检查 |
| `npm test` | 阶段一 TypeScript 测试基线（在 `ELECTRON_RUN_AS_NODE` 下运行，匹配 better-sqlite3 的 ABI） |
| `npm run test:python` | Python 解析回归测试（用 `tests/fixtures` 下的留档样本，不联网） |
| `npm run test:phase2` | 阶段二测试基线：中位秩分位、PIT 可用日、档位与滞回边界、缺因子规则、风控叠加、回测引擎、社融入库与口径差、迁移/锁 |
| `npm run compute` | 计算层：`factor_spec` / `factor_value` / `macro_daily_latest` / `signal_log`（只追加） |
| `npm run backtest -- --sample=in\|out\|formal [--end=YYYYMMDD] [--ts=510300.SH]` | 回测：`in` 样本内（到 2023-12）；`out` 样本外（2024-01 起，只跑一次）；`formal` 两者 + 五条判定，报告写入 `data/phase2/` |
| `npm run fetch:etf` | Tushare `fund_daily` / `fund_adj` / `fund_basic` → `raw_fund_*`（510300 / 510050 / 510880） |
| `npm run ingest:afre` | `data-staging` 的社融备料入库（首次发布口径与修订值分表、`afre_caliber_diff`、`macro_raw` 回填） |
| `npm run bootstrap` | 只读重算主回测段 `main5` 样本内，做 3 个月块 bootstrap（1,000 次、90% CI，种子 20261220）：写入 `data/phase2/backtest-bootstrap.{json,md}` 并把统计段补进正式报告（不改库） |
| `npm run v2:battery` | factor-spec-v2 预登记电池（仅 `--sample=in`）：主段+扩展段+10 项敏感性+bootstrap+换标的 510050/510880，写 `backtest_judgement`、`data/phase2/backtest-report-v2-in-sample*.{md,json}` 并刷新 `panel_state` |
| `npm run forward-track -- status\|activate\|append\|evaluate` | v2 向前纸面跟踪账本：查看状态 / 签核后激活 24 个月 campaign / 只追加追日 / 期末评估覆盖率与解锁 |
| `npm run phase2 -- drop-v0 --confirm` | 一次性运维：删除旧利润表 `raw_nbs_industrial_profit_v0`（事务内 + 审计；2026-12-21 已执行） |
| `npm run phase2 -- prune-raw [--confirm] [--keep-days=250] [--daily-basic-days=5]` | raw 原始表可选保留清理：默认只预演不删；`--confirm` 才先 `VACUUM INTO` 备份、同步锁内事务删除 `raw_daily` / `raw_stk_limit`（默认最近 250 交易日，下限 120）与 `raw_daily_basic`（默认 5 日）过期行、审计写 `sync_log`（见 §12.4） |
| `npm run sync` | 增量同步全部数据源 → 权威库 `<数据目录>/macro.db`，逐源打印状态、行数、覆盖区间、校验结果 |
| `npm run sync:full` | 全量重抓（`--full`；同值仍跳过，值变化才追加 revision） |
| `npm run sync -- --only=cn_pmi,bond_china_yield` | 只同步指定数据源（逗号分隔） |
| `npm run sync -- --skip=limit_stats` | 跳过指定数据源 |
| `npm run sync -- --limit-days=120` | 调整涨跌停自算窗口（默认最近 60 个交易日；0 为跳过） |
| `npm run sync -- --min-interval=300` | 调整 Tushare 请求最小间隔（默认 220ms） |
| `npm run sync -- reset --source=<数据源> --confirm` | 重置某个数据源：清空其已入库数据与派生指标并留审计记录，下次同步重抓 |
| `npm run sync -- import-calendar --file=<csv>` | 导入发布日历（`data-staging/release_calendar_unified.csv`，估算只升不降、实际优先） |
| `npm run sync -- --help` | 列出全部参数与数据源 |

环境变量：

- `TUSHARE_TOKEN`：Tushare Token（仅从环境变量读取；不会写入数据库、日志或界面）。
- `TUSHARE_API_URL`：可选，Tushare 接口地址，默认 `https://api.tushare.pro`（走 HTTPS，Token 不以明文上网）。
- `PYTHON`：Python 可执行文件，默认 `python`。
- `MACRO_DB_PATH`：显式覆盖数据库路径（优先于一切；测试/运维/回滚用）。未设置时一律使用权威路径 `<appData>/MacroFactors/macro.db`（Windows `%APPDATA%\MacroFactors\macro.db`），开发态 / 打包安装态 / CLI 同一库（§12.2）。
- `MACRO_DATA_DIR`：派生数据目录（`raw_archive/` 等）；未设置时与当前数据库同目录。主进程手动同步子进程会显式传入。
- `DIAG_SHOT` / `DIAG_PDF` / `DIAG_TEXT` / `DIAG_ACTION`（可加 `DIAG_EXIT=1`）：界面诊断，见 §7。

启动后窗口默认 1440×932（最小 1280×800），顶栏为 7 个文字标签（总览 / 仓位 / 因子 / 分位 / 回测 / 时钟 / 数据）+ 数据基准与新鲜度 + 刷新按钮。
当前 7 个标签全部实现：总览（三态首屏）、仓位（三态可执行层）、因子详情、历史分位与宏观指标、回测结果（v2 电池 + v1 正式回测历史，§12.3）、景气时钟（§12.3）、数据源状态与决策日志。
「数据」页可点「立即同步」：主进程 spawn 异步同步脚本并把逐源进度事件推送到界面；同步锁被占用时友好提示不启动。顶栏刷新按钮重读数据库。

> 数据库位置：权威库为 `<appData>/MacroFactors/macro.db`（Windows `%APPDATA%\MacroFactors\macro.db`；属本机运行数据，不进 git）；旧开发库 `<项目根>/data/macro.db` 只在首次迁移时作来源读取并保留作回滚副本（§12.2）。

---

## 2. 目录结构

```
MacroFactors/
├─ electron/                    # Electron 主进程
│  ├─ main.ts                   # 窗口创建、禁用 GPU（同 TradeTraining 的 Windows 兼容处理）、安全加固（sandbox + 崩溃回退）、DIAG_SHOT 截图诊断
│  ├─ preload.ts                # contextBridge 暴露 macroApi（只读查询 + 手动同步；不含 Token）
│  ├─ ipc.ts                    # IPC：状态/面板/回测页/时钟页查询与手动同步入口
│  ├─ status.ts                 # 汇总 sync_log / source_meta / 计数 → StatusPayload
│  ├─ db.ts                     # Electron 数据库单例（统一权威路径解析 + 首次自动迁移）
│  ├─ backtest-data.ts          # 回测结果页只读数据层（v2 电池组 + v1 正式回测组，§12.3）
│  ├─ clock-data.ts             # 景气时钟只读数据层（v_macro_pit + 沪深300 月末收盘，§12.3）
│  └─ database.ts               # openDb()：建表、迁移（user_version）、视图、静态元数据 seed（可被脚本复用）
├─ shared/
│  ├─ schema.ts                 # 全部表 DDL、视图、数据源/指标/因子/列单位/序列元数据
│  ├─ panel-types.ts            # 面板/回测页/时钟页 IPC 数据契约
│  ├─ panel-logic.ts            # 面板纯逻辑（闸门/温度/判定摘要/格式化）
│  ├─ clock-logic.ts            # 景气时钟纯逻辑（象限/统计/热图/对照表）
│  ├─ app-paths.ts              # 统一数据路径解析（canonicalDataDir / resolveAppDbPath）
│  └─ types.ts                  # 主进程/渲染进程/脚本共享类型
├─ phase2/                      # 阶段二（factor-spec-v1）：计算层 + 回测 + 社融/ETF 数据
│  ├─ cli.ts                    # 命令行：compute / backtest / fetch-etf / ingest-afre / drop-v0
│  ├─ spec.ts                   # 冻结参数（因子定义、段、阈值、滞回、档位、params_hash）
│  ├─ calendar.ts               # 交易日历工具（k-th 交易日、月内最后交易日、日差）
│  ├─ panel.ts                  # 因子有向原值与滚动分位（中位秩）、PIT 可用日、过期线
│  ├─ signals.ts                # 综合分、滚动标准化、档位与滞回、缺因子沿用、风控叠加、computeSignals(asof)
│  ├─ backtest.ts               # 回测引擎：收盘/开盘执行、成本、B1/B2/B3 权重、指标
│  ├─ backtest-suite.ts         # 三段 + 代理扩展段、对照、敏感性、逐因子删除、权重扰动、样本外、判定、报告
│  ├─ etf.ts                    # ETF 全收益（fund_daily×fund_adj，上市前沪深300+股息）与现金腿
│  ├─ afre-ingest.ts            # 社融历史入库（首次发布/修订分表、afre_caliber_diff、macro_raw 回填）
│  ├─ ddl.ts                    # 阶段二新表 DDL（只新增）
│  ├─ runner.ts                 # 计算层落库（factor_spec/factor_value/macro_daily_latest/signal_log）
│  ├─ ops.ts                    # drop-v0 运维
│  ├─ csv.ts  types 与 tests/   # 测试：spec / panel / signals / backtest / afre / ops
│  └─ tests/*.test.ts
├─ tsconfig.phase2.json         # phase2 编译到 dist-phase2/（不与阶段一 scripts 混编）
├─ src/                         # React 渲染进程（7 个标签：总览/仓位/因子/分位/回测/时钟/数据）
│  ├─ App.tsx  main.tsx  global.d.ts
│  ├─ modules/                  # Overview / Position / Factors / Percentiles / Backtest / Clock / DataStatus
├─ scripts/                     # 同步管线（TypeScript，唯一的 SQLite 写入方）
│  ├─ sync.ts                   # 同步入口：CLI、同步锁、running 记录、汇总；reset / import-calendar 子命令
│  ├─ tushare.ts                # Tushare HTTP 客户端：HTTPS、限速/超时/指数退避重试/频控识别/分页/重复页检测/脱敏
│  ├─ tushare-sources.ts        # Tushare 数据源（交易日历、发布日程、指数、宏观、两融、市场统计、快照、LPR、涨跌停）
│  ├─ free-sources.ts           # 免费源（央行发布日历、国债收益率、工业增加值、社融、工业企业利润）
│  ├─ release.ts                # 发布日历：估算只升不降、实际优先；规则日回填
│  ├─ ingest.ts                 # raw_* 动态建表 + append-only 写入 + 入库闸门；macro_raw vintage 写入
│  ├─ validate.ts               # 数据校验（连续性/按组完整性/缺失率/值域/发布滞后/跨表关联冒烟）
│  ├─ incremental.ts            # 日历驱动的增量起点（30 个交易日修订窗口 + 缺口回退）
│  ├─ gaps.ts                   # 待补抓队列 sync_gap
│  ├─ lock.ts                   # 同步锁（app_settings 租约 + 心跳）
│  ├─ python.ts                 # Python 子进程异步调用（不透传 TUSHARE_TOKEN、超时、JSON 解析、进度回调）
│  ├─ python/free_sources.py    # 免费源抓取：国债收益率、工业增加值、央行社融、统计局利润、央行发布日历、LPR 回退
│  ├─ db-location.ts            # 权威库路径解析、旧库一次性迁移（VACUUM INTO）、CLI 路径解析
│  ├─ types.ts  util.ts
├─ tests/                       # 测试基线
│  ├─ *.test.ts                 # TypeScript 测试（node:test）：入库、发布日历、校验、Tushare 客户端、运维机制、端到端
│  ├─ python/test_free_sources.py
│  └─ fixtures/python/          # 回归样本：央行年度表附件、统计局文章页片段、央行新闻列表片段
├─ electron-builder.yml         # 阶段四打包配置（Win x64 NSIS、asar、extraResources、sync 运行时依赖）
├─ release/                     # 打包产物（gitignored）：win-unpacked/、MacroFactors-0.1.0-setup-x64.exe
├─ requirements.txt             # Python 依赖（全部锁定）；requirements.lock.txt 为完整传递依赖
├─ docs/                        # 设计规范与归档（由其他角色维护）
├─ data-staging/                # 数据分析师的备料（只读）：发布日历、社融历史等
├─ data/                        # 运行数据（gitignored）：macro.db、原始文件留档 raw_archive/、数据库备份 backup/、日志
└─ README.md
```

技术栈与 TradeTraining 一致：Electron 28.3.3 + React 18 + TypeScript 5.3 + Vite 5 + better-sqlite3 9.6.0；`package.json` 的 `postinstall` 执行 `electron-builder install-app-deps`，把 better-sqlite3 重建为 Electron ABI（v119），
因此同步脚本与测试都通过 `ELECTRON_RUN_AS_NODE=1 electron …` 运行，与 Electron 主进程共用同一原生模块，无需两套二进制。

为什么是 TS + Python 混合：Tushare 接口统一、结构固定，直接用 Node `fetch` 实现分页/限速/重试最简洁；免费源依赖 akshare（Python）与官网 HTML/Excel 解析，放在 Python 辅助脚本中并将结果以 JSON 交给 TS 侧统一入库/校验/日志，避免两套数据库写入逻辑。
**边界：只有 TypeScript 写 SQLite；Python 只做 HTTP 抓取与解析**（输出 JSON，不接触 Token，不写库）。

---

## 3. 数据源清单与实现要点

| 源 key | 内容 | 上游 | 频率 | 落地 raw 表（append-only + revision） | macro_raw 指标 |
|---|---|---|---|---|---|
| `trade_cal` | 上交所交易日历 | Tushare `trade_cal` | 日 | `raw_trade_cal` | — |
| `cn_schedule` | 统计局官方发布日程（只保留当年） | Tushare `cn_schedule` | 按年 | `raw_cn_schedule` → `release_calendar` | — |
| `release_calendar` | 金融统计数据报告 / 社融报告的真实发布日 | 央行官网新闻栏目 | 月 | `release_calendar` | — |
| `index_dailybasic` | 指数 PE/PB/换手率/市值 | Tushare `index_dailybasic` | 日 | `raw_index_dailybasic` | — |
| `index_daily` | 指数收盘/成交额 | Tushare `index_daily` | 日 | `raw_index_daily` | — |
| `cn_m` | M0/M1/M2 余额与同比/环比 | Tushare `cn_m` | 月 | `raw_cn_m` | `m0,m0_yoy,m0_mom,m1,m1_yoy,m1_mom,m2,m2_yoy,m2_mom` |
| `cn_cpi` | CPI | Tushare `cn_cpi` | 月 | `raw_cn_cpi` | `cpi,cpi_yoy,cpi_mom` |
| `cn_ppi` | PPI | Tushare `cn_ppi` | 月 | `raw_cn_ppi` | `ppi_yoy,ppi_mom` |
| `cn_pmi` | 制造业/非制造业/综合 PMI | Tushare `cn_pmi` | 月 | `raw_cn_pmi`（59 字段全保留） | `pmi,pmi_production,pmi_new_orders,pmi_finished_inventory,pmi_raw_inventory,pmi_non_mfg,pmi_composite` |
| `cn_gdp` | GDP（累计值/累计同比） | Tushare `cn_gdp` | 季 | `raw_cn_gdp` | `gdp,gdp_yoy` |
| `margin` | 两融余额（沪/深/北） | Tushare `margin` | 日（T−1） | `raw_margin` | — |
| `daily_info` | 市场成交额/换手率/市值/PE | Tushare `daily_info` | 日 | `raw_daily_info` | — |
| `daily_basic` | 个股每日指标（最新交易日快照） | Tushare `daily_basic` | 日 | `raw_daily_basic` | — |
| `shibor_lpr` | LPR 1Y/5Y | Tushare `shibor_lpr`（失败回退 akshare `macro_china_lpr`） | 不定期（每月 20 日） | `raw_shibor_lpr` | `lpr_1y,lpr_5y` |
| `limit_stats` | 涨停/跌停家数（自算） | Tushare `daily` + `stk_limit` | 日 | `raw_daily`、`raw_stk_limit`、派生 `limit_stats` | — |
| `bond_china_yield` | 中债国债/中短票/商金债收益率曲线 | akshare `bond_china_yield` | 日 | `raw_bond_china_yield` | —（视图 `v_bond_yield_daily`） |
| `gy_zjz` | 工业增加值同比 | akshare `macro_china_gyzjz` | 月 | `raw_ak_gyzjz` | `industrial_va_yoy,industrial_va_accu` |
| `pbc_afre` | 社融存量/增量（2019 年至今） | 央行官网年度统计表 | 月 | `raw_pbc_afre_stock`、`raw_pbc_afre_flow` | `afre_stock,afre_stock_yoy,afre_flow,afre_rmb_loans_yoy,afre_government_bonds_yoy` |
| `nbs_industrial_profit` | 规上工业企业利润/营收（累计） | 统计局官网发布文章 | 月 | `raw_nbs_industrial_profit` | `industrial_profit_ytd,industrial_profit_yoy,industrial_revenue_ytd,industrial_revenue_yoy` |
| `sf_month` | 社融增量/存量期末值（修订值） | Tushare `sf_month` | 月 | `raw_tushare_sf_month`（阶段二新增，299 行 2002-01~2026-11） | —（与年度表、首次发布口径分表存放） |
| `repurchase` | 回购预案/完成（按公告日逐月汇总） | Tushare `repurchase` | 月 | `raw_repurchase_monthly`（市场温度辅助层新增，228 行 2005-06~2026-12） | —（仅作市场温度「回购预案潮」事件温度计） |

**没有调用无权限接口** `yc_cb`、`limit_list_d`；没有使用任何付费/商业终端数据源。

### 3.1 抓取层约束

- **单次行数上限与分页**：`index_dailybasic` 3000 / `margin`、`daily_info` 4000 / `daily`、`stk_limit`、`daily_basic` 6000；统一 `limit + offset` 翻页直至返回行数小于 pageSize。
  客户端检测「下一页首行与上一页相同」→ 判定 offset 被忽略并抛错中止，超过最大页数也中止，不会把不完整数据写入库。
  LPR 例外：**单次全量调用**（约 1,535 行 < 单次上限），不翻页——该接口配额很低（被拒时提示 1 次/小时或 5 次/天），翻页会触发第二次调用而被拒。
- **限速 / 重试 / 超时**：请求最小间隔默认 220ms；30s 超时；网络错误/超时/HTTP 429/5xx 指数退避重试最多 3 次。
- **频控**：识别 Tushare `40203` 及"频率/超限/最多访问"。分钟级限流自动等待重试；小时级与按天配额**不空等**，直接返回 `rate_limited` 并保留旧数据。
  `shibor_lpr` 另有冷却保护：距上次调用不足 60 分钟不再调用 Tushare，直接用 akshare 回退源；若上次被按小时或按天的配额拒绝，则冷却到配额恢复为止（上限 20 小时）。
- **表结构以代码为准**：`raw_<Tushare 接口>` 的列取自代码里的字段清单，不随接口返回的 fields 变化；业务键列 NOT NULL。
- **入库闸门（写库前）**：每批入库前检查行数下限、关键列空值率、值域与自定义规则；不通过则**整批不入库**，状态记 `failed` 并写明原因（见 §4.3）。
- **失败不覆盖旧数据**：抓取在内存中完成后才写库；任何异常/闸门拒绝/限流都不会写入新行，只在 `sync_log` 记录原因。
  `raw_*` 为 append-only：业务键首次出现写入 `revision=1`；与最新 revision 完全一致则跳过（幂等）；值不同则追加 `revision+1`（保留历史）。
- **Token 安全**：仅从环境变量读取；走 HTTPS；错误信息与日志统一脱敏；Python 子进程环境剔除 `TUSHARE_TOKEN`；渲染进程只能拿到 `tokenConfigured: boolean`。

### 3.2 增量同步（日历驱动）

- 日频源不再用"最大日期 − 固定天数"，而是按交易日历计算起点（`scripts/incremental.ts`）：至少回看 **30 个交易日**做修订比对，并在更早的 60–250 个交易日内找缺口、回退到最早的缺口；补抓队列（`sync_gap`）里若有更早的缺口，再往前退到那里。
- **两融固定拉到 T−1**：T 日数据 T+1 约 09:05 才更新完，交易日 09:10 之前运行时连上一交易日也不拉。交易所披露不同步造成的单边日（周五数据下周一才齐）记入补抓队列，下次增量自动回补。
- **`daily_info` 每月自动全量回补一次**：距上次成功全量超过 30 天，增量模式会自动改跑全量（`sync_log.run_mode = full`，汇总里标"全量(自动)"）。
- 全量型（`cn_*`、央行社融、工业增加值、统计局利润）每次全量拉取后逐键比对，同值跳过。
- `daily_basic` 仅当最新交易日快照不存在或行数偏少（< 4500）时拉取；`limit_stats` 只计算窗口内尚不存在的交易日；`trade_cal` 从已有最新年份起重拉到今年。

### 3.3 发布日历与 PIT（阶段二取数的基础）

宏观指标的发布日统一由 `release_calendar` 表管理（`scripts/release.ts`），`macro_raw.publish_date` 从它解析：

- **程序列**（`release_series`，与 `data-staging/release_calendar_unified.csv` 一致）：`pbc_money`、`pbc_afre_stock`、`pbc_afre_flow`、`cpi`、`ppi`、`pmi`、`industrial_va`、`industrial_profit`、`gdp`，另有本项目的 `lpr`。`indicator_meta.release_series` 记录每个指标属于哪个程序列。
- **规则（估算只升不降、实际优先）**：实际日（官方日程、央行发布列表、文章页内发布时间）覆盖估算日，实际日可以早于名义日；估算日永远不覆盖已有的实际日；同为估算取更晚的日期。同一期的发布日不会在后续同步中回退或提前。
- **保守规则**（没有实际日时；`scripts/util.ts estimatePublishDate`，与 `data-staging/scripts/rules.py` 一致）：
  CPI/PPI 次月 16 日；PMI 次月 1 日；工业增加值次月 21 日；工业企业利润次月 27 日；
  金融统计数据与社融 2021 年起次月 15 日、之前次月 21 日（12 月期同规则，首次发布在次年 1 月）；GDP 季后次月 20 日；LPR 发布日即数据日期。
- **实际日来源**：
  - 统计局当年：Tushare `cn_schedule`（**只保留当年，每年 1 月初要重抓并留存**），每次同步抓取，原始行落 `raw_cn_schedule`；
  - 央行：官网新闻栏目「金融统计数据报告」「社会融资规模存量/增量统计数据报告」的发布日（2025-09 起社融并入金融统计数据报告，同日发布），日常只翻到比上次最早的日期为止；
  - 工业企业利润：文章页内显示的发布时间（`<div class="detail-title-des">`），仅当发布滞后在 20–60 天内采用，否则用官方日程或规则日。
- **历史日历**：`data-staging/release_calendar_unified.csv`（2046 行）已用 `import-calendar` 导入；重复导入安全（估算只升不降、实际优先）。
- **PIT 可得日**：视图 `v_macro_pit.available_date` = 发布日之后第 1 个上交所交易日（+1 交易日缓冲）。阶段二 as-of 取数只能用 `available_date` 不晚于信号日的行；`v_macro_latest` 仅用于展示。
- 值或发布日变化时，`macro_raw` 追加新 vintage 行（主键 `(indicator, period, vintage)`），历史不覆盖。

已修正的历史问题：

- **工业企业利润 12 期发布日**：2021-12 与 2022-02 至 2022-12 曾全部记成统计局站点迁移日 2023-02-03。现按文章页内发布时间入库（如 2022-12 期为 2023-01-31、2022-02 期为 2022-03-27），全部 `publish_date_est=0`；该源业务键改为 `period`，发布日与文章 URL 都不再进键。
- **社融 2025-12 期**：曾按年度表附件时间戳记成 2026-02-14/16，实际随 2025 年金融统计数据报告于 **2026-01-15** 发布。附件时间戳只留档（`attachment_date`），不再当发布日。
- **M1 口径断点**：`indicator_meta.caliber_breaks` 标为 **2024-12**（余额该月跳增 71%）；跨断点的余额自算同比与 M1−M2 剪刀差失真，阶段二须用官方同比或分段处理。

### 3.4 单位与口径

- 保持源单位，**列级单位写在 `column_meta` 表**（88 列），统一口径的列已在视图里换算好（`*_yi` 为亿元）：两融元、`daily_info` 亿元、`index_daily` 千元、`index_dailybasic` 市值实测为元、`daily_basic` 市值万元。
- `daily_info` 只用口径连续稳定的序列（`series_meta.is_stable = 1`）：因子计算依赖 `SH_A`（沪市 A 股）、`SZ_MARKET`（深市股票，= 主板 + 创业板）、`SH_MARKET`（2019 起）等；其余 22 个板块已停更或无市值，只做展示。
- **换手率自选分母重算**：源 `tr` 沪深分母不同不可跨比。视图 `v_market_turnover_daily` 统一为 成交额 / 流通市值（另给总市值口径），并给出沪深与全 A 的成交额、流通市值。
- 社融存量同比必须用官方 `growth_rate`，不能用余额相除（年度基数修订）；也不要用 Tushare 余额跨 2016-12 与 2017-01 计算同比。
- **CPI 累计字段陷阱**：Tushare `cn_cpi` 全国口径 `nt_accu` 口径混杂，`raw_cn_cpi` 保留原字段但**不映射** `cpi_accu` 到 `macro_raw`。
- **涨跌停价哨兵值**：`stk_limit` 对无涨跌幅限制的交易日返回 `up_limit=999999.999, down_limit=0.01` 或 `99999.99/0`，`close >= up_limit` / `close <= down_limit` 判定不会命中。
- **北向资金**：2024-08-19 起停止日度净买入披露，不采集。

### 3.5 免费源实现细节

- **国债收益率**（`bond_china_yield`）：akshare 按自然年分段（2006 起），每段重试 3 次；增量模式从上次最新日期 − 7 天所在年份起抓取。保留 3 条曲线全部期限；视图 `v_bond_yield_daily` 提供中债国债曲线日频干净序列。
  **原始文件留档**：每个分块把源站返回的原始页面与解析后的表格存到 `data/raw_archive/bond_china_yield/`，SHA-256 与行数记入 `raw_archive` 表；某个年份分块失败会进补抓队列，下次增量点名重抓。
- **工业增加值**（`gy_zjz`）：akshare `macro_china_gyzjz`；源数据自带的「发布时间」为占位值，不采用；1 月不单独发布，2 月当月同比常为空（1—2 月合并发布）。
- **社融**（`pbc_afre`）：解析央行调查统计司年度统计表页面并下载 xlsx/xls 附件（2019—2026 年 8 个年度页面），保留全部项目为长表。
  已处理的 Excel 格式陷阱见 `tests/python/test_free_sources.py`（10 月被写成 `YYYY.1`、2019 年增量表首列无表头且同页附带调整后数据表）。**入库前残差校验**：本期存量 ≈ 上期存量 + 本期增量 / 10000，每期项目数必须为 11，不满足则整批不入库。
  2013—2018 年页面在央行网站改版后已无附件链接，官方表格覆盖自 2019-01 起（见 §5）。
- **工业企业利润**（`nbs_industrial_profit`）：抓取「最新发布」列表并解析正文表格「总计」行，用标题同比做交叉校验，不一致的文章不入库并进补抓队列。不再用列表页 URL 日期当发布日。
- **akshare 锁版本**：运行时校验 akshare 必须等于 `1.18.56`，并逐源检查返回列（曲线名称/日期、月份/同比增长、TRADE_DATE/LPR1Y/LPR5Y），源站改版时直接报错而不是静默错位。

---

## 4. 数据库结构（SQLite，权威库 `<appData>/MacroFactors/macro.db`；旧 `data/macro.db` 仅作首次迁移来源/回滚副本）

日期格式约定：**日 = YYYYMMDD**（入库边界统一转换，跨表可直接按日期关联）；月频 period = `YYYY-MM`；季频 = `YYYYQn`；不定期（LPR）= `YYYYMMDD`。

**结构版本**：`PRAGMA user_version`（当前 4）。`electron/database.ts` 的 `MIGRATIONS` 按版本顺序执行，每次打开库时自动升级；视图每次打开都重建。当前迁移：
1. `sync_log` 增 `run_mode` / `fetched_max_date`，`indicator_meta` 增 `release_series` / `caliber_breaks`；利润表业务键由 `(period, publish_date)` 改为 `(period, source_url)`（旧表留档为 `raw_nbs_industrial_profit_v0`）；日期统一 YYYYMMDD。
2. `sync_log` 月份格式恢复为 `YYYY-MM`。
3. 利润表业务键再改为 `period`（文章 URL 与发布日都是会变的派生属性，不进键，也不参与比对）。
4. `macro_raw` 增 `caliber` 口径标记列（社融首次发布口径 / 现行口径、Tushare 口径断点）；`v_macro_latest`、`v_macro_pit` 随视图重建带 `caliber`。阶段二新表（`factor_spec`、`factor_value`、`macro_daily_latest`、`signal_log`、`backtest_run`、`backtest_result`、`backtest_judgement`、`erp_source_diff`、`afre_history_monthly`、`afre_caliber_diff`、`raw_pbc_afre_report`、`raw_fund_basic/daily/adj`）由 `phase2/ddl.ts` 及 `npm run fetch:etf` / `ingest:afre` 创建，全部为 `CREATE TABLE IF NOT EXISTS`（只新增）。

四类表 + 元数据：

1. **`raw_<源>` 原始落地表**（append-only）
   - 公共列：全部源字段 + `source` + `revision` + `ingest_time`；主键 =（业务键…，`revision`）。
   - 最新数据用视图：`v_index_dailybasic_latest`、`v_index_daily_latest`、`v_bond_yield_daily`、`v_margin_daily`、`v_margin_sh_sz_daily`、`v_daily_info_latest`、`v_daily_basic_latest`、`v_market_turnover_daily`。
2. **`macro_raw` 低频指标表**（append-only vintage）
   - `(indicator, period, value, unit, freq, publish_date, publish_date_est, vintage, source, source_url, ingest_time)`；主键 `(indicator, period, vintage)`。
   - 最新值视图 `v_macro_latest`；PIT 视图 `v_macro_pit`（含 `available_date`）；指标口径、发布程序列、口径断点见 `indicator_meta`。
3. **`release_calendar` 发布日历**：`(release_series, period, publish_date, is_est, origin, evidence, note, first_seen, updated_at)`，主键 `(release_series, period)`。
4. **`sync_gap` 待补抓队列**：`(source, gap_key, reason, first_seen, last_attempt, attempts, resolved_at)`。
5. **`sync_log` 同步与校验日志**
   - `(id, run_id, source, api, started_at, finished_at, last_date, min_date, max_date, fetched_max_date, run_mode, row_count, inserted, total_rows, status, error, notes, duration_ms)`。
   - 每次同步每个源先写一行 `status='running'`，结束后更新为 `ok|warn|skipped|rate_limited|failed`；校验结果一行（`api='validate:<table>'`，`status ∈ ok|warn|fail`）；发布日历回填 `api='release:refresh'`；关联冒烟 `api='validate:joins'`；重置 `api='reset:<source>'`；raw 可选清理 `source='_ops'`、`api='prune:raw'`（`run_mode='maintenance'`，§12.4）。
   - `last_date` 统一为**库内覆盖最大日期**；本次抓到的最大日期单列 `fetched_max_date`；`run_mode` 为 `incremental` / `full`。
6. **元数据**：`source_meta`、`indicator_meta`、`factor_meta`、`column_meta`（列级单位与统一口径换算）、`series_meta`（daily_info 板块与两融交易所的起止与稳定性）、`limit_stats`、`raw_archive`（原始文件哈希）、`app_settings`（含同步锁）、`schema_meta`。

### 4.1 数据校验（每次同步后自动执行，结果写入 `sync_log`；只读）

- **日期连续性**：日频对照 `raw_trade_cal` 检查缺失交易日与尾部滞后，"应已可得"的日期按交易日 18:30 划线（盘中运行不把当天算落后）；月频/季频按期间索引检查缺口。
- **按组逐日完整性**：两融每个交易日应有的交易所必须齐全（2023-02-13 前后各有 2/3 所），允许最新 2 个交易日不齐（披露不同步），更早的缺数告警；`daily_info` 检查稳定序列 `SH_A` / `SZ_MARKET` / `SH_MARKET`。
- **缺失率 / 值域**：关键列空值率阈值与合理区间。
- **行数与覆盖变化**：全量型源行数骤降、最新日期回退、有效行数减少告警。
- **发布日**：不早于数据期结束，且发布滞后有上限（迁移日那种错误会被拦下）。
- **跨表关联冒烟**：沪深300 估值 × 中债 10Y、两融 × 市场换手率、指数行情 × 指数估值的关联行数不能塌成 0；`v_macro_pit` 缺 `available_date` 的比例不超过 5%。

### 4.2 入库闸门（写库前）

每个源入库前对本批做检查，不通过则整批不入库、状态 `failed`、错误信息写明原因：

- 行数下限（如全市场快照 ≥ 4500、LPR ≥ 1400、宏观接口按历史长度）；
- 关键列空值率（宏观接口只统计 2010 年以后的现代样本，LPR 5 年期 2019-08 才开始发布不设阈值）；
- 值域；
- 自定义规则：国债曲线必须含「中债国债收益率曲线」且 10Y 空值率 ≤ 2%；两融相邻完整日的融资余额合计不得翻倍或腰斩；社融每期项目数与存量−增量残差；统计局文章表格同比与标题一致。

### 4.3 补抓队列、同步锁、重置

- **补抓队列**：抓取失败或不完整的片段写入 `sync_gap`（两融不完整日、`daily_info` 缺稳定序列的交易日、国债收益率失败的年份、统计局失败的文章），增量同步优先回补，补齐后记 `resolved_at`。汇总末尾打印未解决的队列。
- **同步锁**：`app_settings.sync_lock` 租约（pid + runId + 心跳）。另一个同步在运行时拒绝启动并说明是谁持有；进程被杀后残留的锁在 pid 不存在或心跳超过 120 分钟时自动接管；残留的 `running` 日志行在下次启动时标成失败。
- **重置**：`npm run sync -- reset --source=<key> --confirm` 在一个事务里清空该源的 raw 表与派生的 `macro_raw` 指标（`limit_stats` 源同时清派生表），清掉该源的补抓队列，并写一行 `sync_log` 审计记录。这是 append-only 的正规出口，用于解析缺陷修正后重抓。

查看同步与校验记录：

```sql
-- 最近主同步（last_date 为库内覆盖最大日期，fetched_max_date 为本次抓到的最大日期）
SELECT source, status, run_mode, row_count, inserted, total_rows, min_date, max_date, last_date, fetched_max_date, error
FROM sync_log WHERE api IS NULL OR (api NOT LIKE 'validate:%' AND api NOT LIKE 'reset:%') ORDER BY id DESC LIMIT 30;
-- 最近校验告警
SELECT source, status, notes FROM sync_log WHERE api LIKE 'validate:%' AND status <> 'ok' ORDER BY id DESC LIMIT 10;
-- 未解决的补抓队列
SELECT source, gap_key, reason, attempts, last_attempt FROM sync_gap WHERE resolved_at IS NULL;
-- 发布日历：某期的发布日与可得日
SELECT indicator, period, value, publish_date, publish_date_est, available_date
FROM v_macro_pit WHERE indicator IN ('pmi','ppi_yoy','afre_stock_yoy') ORDER BY period DESC LIMIT 9;
```

---

## 5. 已知局限与降级说明

- **统计局反爬**：短时间大量请求会返回 JS 反爬验证页（IP 冷却约 10 分钟）。脚本识别后退避重试，仍失败则中止后续文章并保留已解析记录，失败的文章进补抓队列，冷却后 `npm run sync` 会自动带回，必要时 `--only=nbs_industrial_profit --full`。
- **cn_schedule 只保留当年**：每年 1 月初必须重抓并留存上一年最后的日程变化与新一年日程；`raw_cn_schedule` 按年、标题、日期去重，不删除。
- **发布日历的历史部分**：统计局 2025 年及以前各月没有真实发布日，用的是保守规则（名义日）；统计局日程日按实际日对待，但它是计划日，建议上线后与实际抓到的日期比对。
- **Tushare 月/季频无 vintage**：库内是修订后的终值。`vintage` 是入库时点，不是官方修订版本；历史回测声明"用修订终值"。
- **社融历史**：央行官网现行页面仅 2019 年及以后有附件；2019 前（`data-staging/afre_history.csv` 等）本轮未入库，阶段二再处理。
- **daily_info 上游缺口**：2025-07-31 上交所 A 股（`SH_A`）等 5 个沪市板块行 Tushare 至今不返回（全量重抓后仍缺），`v_market_turnover_daily` 没有这一天；阶段二按缺日处理（不得插值成交易日）。
- **两融最新一日常不完整**：交易所披露不同步（深交所、北交所周五数据下周一才更新）。`v_margin_daily.provisional = 1` 的交易日不可用于因子；因子口径用 `v_margin_sh_sz_daily`（仅沪深），数据固定滞后 T−1。
- **`daily_basic` 仅最新交易日快照**；漏跑会缺该日，行数不足 4500 的快照会在下次增量时重拉。
- **`limit_stats` 窗口**：只计算最近 60 个开市日（`--limit-days` 可调）；`raw_daily` / `raw_stk_limit` 每年约 270 万行、数百 MB。阶段四给出**可选**保守清理命令 `prune-raw`（默认预演不删，`--confirm` 才先备份再删过期原始行；因子/回测/跟踪账本/发布日历等受保护表一律不动，详见 §12.4）。默认不删任何数据。
- **LPR**：Tushare `shibor_lpr` 配额很低（阶段一实测「1 次/小时」，2026-12-20 实测被拒时提示「5 次/天」）；单次全量调用、冷却期或失败时自动用 akshare `macro_china_lpr` 回退（2026-12-21 测试人员的同步已实测 Tushare 主源单次全量成功入库 1,535 期）。当前库内 `raw_shibor_lpr` 为 1,545 期（2013-10-25 ~ 2026-12-21，含 2019-08 改革前日频报价；来源 akshare），状态显示"警告"并在备注里注明回退源与原因。
- **工业企业利润样本短**：有效 PIT 史从 2023-03 起、累计同比每年换基数，只做展示与交叉验证，不进打分。
- **打包态**（阶段四已解决，见 §12.1–§12.2）：`electron-builder.yml` 生成 Windows x64 NSIS 安装包；`dist-scripts`（`resources/sync/`，含同步运行时 `better-sqlite3`/`bindings`/`file-uri-to-path`）、`scripts/python/free_sources.py` 与 `requirements{,.lock}.txt` 进包；Python 解释器与 akshare 依赖不随包分发，需系统 Python 3.10+ 并按包内 requirements 安装（§12.1）。开发态、打包安装态与 CLI 统一使用 `<appData>/MacroFactors/macro.db`。

---

## 6. 阶段二（因子计算 + 综合分 + 回测）交接

已有可直接使用的数据：

| 因子/用途 | 可用表与字段 |
|---|---|
| ERP 股债利差 | `v_index_dailybasic_latest`（000300.SH 的 `pe_ttm`，2005-04 起）；`v_bond_yield_daily.y_10y`（2006-03 起）；两者日期都是 YYYYMMDD，可直接关联（5059 个交易日） |
| 社融脉冲 | `v_macro_pit`：`afre_stock_yoy`（2019-01 起，官方同比，实际发布日）；2019 前见 `data-staging/afre_history.csv` |
| PMI | `v_macro_pit`：`pmi`、`pmi_new_orders`、`pmi_finished_inventory`（2005-01 起） |
| PPI 同比 | `v_macro_pit`：`ppi_yoy`（2010 起连续；当年为官方日程日，其余为保守规则日） |
| 10Y 收益率趋势 | `v_bond_yield_daily.y_10y`（日频，取 3 个月变化或滚动分位反向） |
| 两融情绪 | `v_margin_sh_sz_daily`（`rzye_total_yi` 等，亿元，仅沪深，含 `provisional`）；`v_market_turnover_daily`（`all_a_turnover_float` 等，流通市值分母）；数据固定滞后 T−1 |
| 增长验证 | `industrial_va_yoy/accu`（2008 起）、`industrial_profit_yoy`（有效 PIT 2023-03 起）、`gdp_yoy`（季频） |
| 通胀/货币 | `cpi_yoy/cpi_mom`、`m1_yoy/m2_yoy`（**M1 口径断点 2024-12**，见 `indicator_meta.caliber_breaks`）、`lpr_1y/lpr_5y` |
| 市场广度/情绪 | `limit_stats`（涨跌停家数与占比，窗口内日频）、`raw_index_daily`（指数行情） |

阶段二约定：

1. **PIT 对齐**：月频因子只取 `v_macro_pit.available_date` 不晚于信号日的最新一期（已含 +1 交易日缓冲）；信号 T+1 生效。`v_macro_latest` 仅用于展示。+3/+5 缓冲敏感性在 `data-staging/release_calendar_unified.csv` 里有 `pit_t3` / `pit_t5` 可对照，运行时也可用交易日历自行计算。
2. **单位**：一律用视图里换算好的 `*_yi`（亿元）列，其余列的单位查 `column_meta`。
3. **序列选择**：只用 `series_meta.is_stable = 1` 的序列；`provisional = 1` 的两融日不进因子。
4. **回测数据缺口**：社融 2019 前、工业企业利润 2023 前缺失；若回测起点为 2010，先用 `data-staging` 的社融历史补齐（口径断点见其 README §2.2）。
5. **参数与防过拟合**：基线因子等权起点、walk-forward；不要用全样本优化权重。

---

## 7. 故障排查

- **`未设置环境变量 TUSHARE_TOKEN`**：需要 Token 的源会记为 `skipped` 并给出一次提示，免费源照常同步（LPR 自动用 akshare）；状态页顶部也会提示。
- **`已有同步在运行`**：另一个同步进程持有锁。确认没有同步在跑后，删除 `app_settings` 里 key 为 `sync_lock` 的那一行即可。
- **`入库闸门拒绝`**：本批数据没有写入（旧数据不受影响），错误信息里有具体原因；多为上游返回了残缺或错位的数据，下次同步会重试。
- **Python 相关失败**：确认 `python --version` 可用且已执行 `pip install -r requirements.txt`（akshare 必须是 1.18.56）。可用 `PYTHON=python3` 等覆盖解释器。
- **better-sqlite3 ABI 错误**（`NODE_MODULE_VERSION` 不匹配）：执行 `npx electron-builder install-app-deps` 重建；不要用系统 Node 直接运行 `dist-scripts/scripts/sync.js`，应使用 `npm run sync`。
- **数据库结构异常**：`openDb` 发现 `user_version` 与代码期望不一致会直接报错，避免新旧代码混用同一个库。
- **日志里出现「沙箱渲染进程崩溃（STATUS_DLL_NOT_FOUND）」**：这台机器上有第三方软件往渲染进程注入 DLL，在 Chromium 沙箱里加载失败。应用会自动改用关闭 sandbox 的渲染进程重建窗口（contextIsolation、CSP、导航拦截保持不变），每次运行只回退一次，功能不受影响。
- **窗口黑屏/GPU 崩溃**：`electron/main.ts` 已沿用 TradeTraining 的禁用 GPU/软件渲染处理；如仍异常，检查第三方注入 DLL 或运行 `npm run build` 后以打包模式启动。
- **渲染进程安全**：默认 `sandbox: true` + `contextIsolation` + CSP（脚本只允许同源外链，不允许内联与 eval）+ 拦截新窗口与页外导航；开发态由 `vite.config.ts` 给 Vite 注入的模块脚本加一次性 nonce。
- **同步很慢**：全量 `bond_china_yield` 约占 3–4 分钟；可用 `--skip=bond_china_yield` 缩短；增量约 40 秒。
- **界面诊断**：可设置 `DIAG_SHOT=<png路径>`、`DIAG_PDF=<pdf>`、`DIAG_TEXT=<txt>`、`DIAG_ACTION=<js>`（可加 `DIAG_EXIT=1`），页面加载约 3 秒后执行可选操作并导出退出；`npm run dev`、`npm run build` 后 `electron .` 与打包后的 `MacroFactors.exe` 均支持。截图优先走 CDP `Page.captureScreenshot`（带超时），失败再退回 `capturePage`；进程已禁用遮挡/后台节流开关（`disable-backgrounding-occluded-windows` / `disable-renderer-backgrounding`），避免无头/远程会话下合帧停止导致截图挂起。
- **手动同步**：界面「立即同步」调用主进程 spawn `dist-scripts/scripts/sync.js`（需先 `npm run build:scripts`，`npm run dev` 会自动构建）；锁被占用时返回「已有同步在运行（run_id=…）…本次未启动」，不会误动残留 running 记录。

---

## 8. 附：本机实测结果快照（2026-12-20，`data/macro.db`，A 组实施后）

| 数据源 | 有效行数 | 覆盖区间 | 库内最新 | 校验 |
|---|---:|---|---|---|
| trade_cal | 8,035 | 20050101 ~ 20261231 | 20261231 | ok |
| cn_schedule | 176（映射 62 条到发布日历） | 20260104 ~ 20261231 | 20261231 | ok |
| release_calendar | 4,174 | — | — | ok |
| index_dailybasic | 26,168 | 20050104 ~ 20261218 | 20261218 | ok |
| index_daily | 25,357 | 20050104 ~ 20261218 | 20261218 | ok |
| cn_m / cn_cpi / cn_ppi / cn_pmi / cn_gdp | 587 / 515 / 422 / 263 / 179 | — | 202611 / 202611 / 202611 / 202611 / 2026Q3 | ok |
| margin | 9,058 | 20100331 ~ 20261218 | 20261218（周五，暂只有上交所，已进补抓队列） | ok |
| daily_info | 86,398 | 20100104 ~ 20261218 | 20261218 | warn（20250731 缺 SH_A，上游缺口） |
| daily_basic | 5,578 | 20261218 单日快照 | 20261218 | ok |
| shibor_lpr | 1,544 | 20131025 ~ 20261120 | 20261120 | ok（Tushare 配额用尽，用 akshare 回退，状态显示"警告"） |
| limit_stats | 60 个交易日（raw_daily 334,196 / raw_stk_limit 339,308） | 20260918 ~ 20261218 | 20261218 | ok |
| bond_china_yield | 14,444（国债曲线 5,203 日） | 20060301 ~ 20261218 | 20261218 | ok |
| gy_zjz | 208 | 200802 ~ 202611 | 202611 | ok |
| pbc_afre | 1,045 + 1,045 | 201901 ~ 202611 | 202611 | ok |
| nbs_industrial_profit | 54 | 202112 ~ 202610 | 202610 | ok |

发布日历与指标：

- `release_calendar` 4,174 行：实际日 2,167 条（央行发布日 521、统计局官方日程 62、统计局文章页内发布时间 16、利润 2023-03 起与页内发布时间一致的日期 28、LPR 1,540），其余 2,007 条为保守规则日（统计局 2025 年及以前各月、2009-11 之前的金融统计数据等）。
- `macro_raw` 最新值 11,448 行 / 36 个指标（含 LPR），全部有发布日（实际日 4,330、估算日 7,118）；`v_macro_pit.available_date` 无空值。历史 vintage 行累计 20,698 行。
- 工业企业利润 12 期发布日已更正（2022-12 期 2023-01-31、2022-02 期 2022-03-27 …）；社融 2025-12 期更正为 2026-01-15。
- 关联冒烟：ERP 关联 5,059 个交易日、两融 × 换手率 4,061 个交易日、指数行情 × 估值 20,834 行，均通过。
- 测试：TypeScript 55 项、Python 24 项全部通过；`npm run typecheck`、`npm run build` 通过。
- LPR：1,544 期（20131025 ~ 20261120，5 年期自 20190820），当前来自 akshare 回退源。Tushare 主源今天调用过两次：第一次（10:20）成功解析，但当时我把入库闸门的空值率阈值设得过严而未入库（已修正并补了端到端测试）；第二次（11:21）被 Tushare 以「5 次/天」配额拒绝，于是按新逻辑冷却到配额恢复，之后的同步会自动改走主源（与 akshare 同值跳过）。
- 实跑记录：迁移前的数据库备份在 `data/backup/macro.db.bak-20261220-before-A`；旧利润表（含错误的迁移日发布日）留档为 `raw_nbs_industrial_profit_v0`（54 行），确认无误后可删除。

---

## 9. 阶段二：计算层、回测与数据（factor-spec-v1，2026-12-21）

规格唯一依据 `docs/factor-spec-v1.md`（冻结，含 2026-12-20 修订 1）。实现位于 `phase2/`，自带 `tsconfig.phase2.json`，编译到 `dist-phase2/`，用 `npm run phase2 -- <命令>` 运行（`ELECTRON_RUN_AS_NODE=1 electron dist-phase2/phase2/cli.js`）。

### 9.1 做了什么

| 项 | 结果 |
|---|---|
| 旧利润表 `raw_nbs_industrial_profit_v0` | 已删除（54 行，`sync_log #396` 审计；`data/backup/macro_db.bak-20261220-before-A` 与 `bak-20261221-before-phase2` 保留） |
| 计算层 | `factor_spec` 6 行冻结参数（`factor_meta` 同步为规格 §5.4 的六行，`status=active`）；`factor_value` 31,920 行（六因子 × 5,320 个交易日，带 `spec_version` 与每因子 `params_hash`，重算不覆盖其他版本）；`macro_daily_latest` 34 个月/季频指标 × 交易日 146,038 行（发布日之后第 1 个交易日起前向填充）；`signal_log` 515 行（四段决策日：ext4 210、main5 130、inc6 84、ext4_proxy 91，只追加，主键 `asof_date, strategy, spec_version, params_hash`） |
| 决策信号（最新 2026-11-30） | 五因子主策略：综合分 55.1、Z 0.37、第 4 档（档位仓位 70%）、风控叠加触发 ×0.8 → 最终仓位 56.0%；有效起点决策日：四因子 2009-06-30、五因子 2016-02-29、六因子 2019-12-31（与规格试算一致） |
| 社融历史入库 | `raw_pbc_afre_report` 298 篇（央行报告首次发布值，键 期别+报告类型+发布日）；`afre_history_monthly` 299 个月（首次发布口径与现行口径分列，互不覆盖）；`afre_caliber_diff` 95 个月（2019-01~2026-11，跨口径切换 12 个月）；`macro_raw` 回填 281 行（afre_flow 2002-01~2018-12 共 204、afre_stock_yoy 2016-01~2018-12 共 36、afre_stock 2014-12~2018-12 有值 41），带 `caliber`（`tushare_old_pre2017` / `tushare_new_from_2017` / `report_at_release_old`）；2019 年起的库内社融行标 `db_official_current` |
| 社融脉冲主口径（§2.3） | 2019-11 及以前取 `afre_impulse_at_release_pp`（首次发布），2019-12 起取 `afre_impulse_revised_pp`（现行口径，库内官方同比）；`afre_caliber_diff.impulse_used_pp` 按此规则。注意：备料 `afre_impulse_recommended_pp` 在 2020-12 之后多数取首次发布口径，其中 2022-03（−1.7 vs −1.8）、2023-03（−0.6 vs −0.5）两月与本规则差 0.1pp，按规格 §2.3「2019-12 起取现行口径」取后者，差异记在 `afre_caliber_diff.note` |
| ETF 全收益 | `raw_fund_daily` / `raw_fund_adj` / `raw_fund_basic`：510300（3,541 行，2012-05-28 起）、510050（5,306 行，2005-02-23 起）、510880（4,842 行，2007-01-18 起）；总收益 `close×adj` 比值，上市前用沪深 300 价格指数 + 固定股息率 2%/年（按 244 个交易日计提），现金腿用 `v_bond_yield_daily.y_1y` 按自然日 /365 |
| `sf_month` 同步源 | 新增（Tushare `sf_month`，299 行，全量单次调用，已进 `npm run sync`；合计 20 个数据源） |

### 9.2 计算口径实现约定（规格未逐字固定、已实现并测试的细节）

- 中位秩分位：`(窗口内小于当前值个数 + 0.5 × 等于当前值个数) / 窗口数 × 100`；浮点并列容差 `1e-9`（同比差值如 `7.0−7.1` 与 `8.0−8.1` 视为相等）。窗口 = 该因子最近 N 个「有有效值的观测」（日频：有有效值的交易日；月频：可得期数，缺期跳过不插值）；窗口观测按因子定义的历史起点过滤。
- 查表标准差取规格表的印刷值：n=4 → 14.4、n=5 → 12.9、n=6 → 11.8；其他 n 用 28.87/√n（§4.2 表中数值即 28.87/√n 取一位小数）。
- 滚动标准化：m、s 取自同一策略此前及当期兼容的最近 60 个决策日里「可用因子数与当天相同」的 S 值（m = 中位数，s = 样本标准差 n−1）；不足 60 个用查表。六因子策略中若只有 5 个因子可用（n=5）同样出正常信号（§4.5），并只与 n=5 的决策日比较。
- 缺因子沿用：`minNormalN` 实盘段为 5，研究段（四因子扩展、代理扩展）为因子总数（须全部可用）；沿用仓位 = `min(上一次正常信号的档位仓位, 50%)`（从未出过正常信号取 50%），再乘当日风控叠加乘数；滞回状态只在正常信号上更新。
- 滞回：边界为 `m + k×s`（k = −1.5, −0.5, 0.5, 1.5 乘以阈值为 0.5/1.5；敏感性 0.4/1.2、0.6/1.8 同步改变内外边界）；以当前档位自己的上下边界为准，升/降判别两侧都含等号，一次最多跨一档；每段第一个正常决策日直接按 Z 定档。
- 风控叠加：200 日均线（`index_daily_latest` 000300.SH 收盘价，200 个交易日移动平均）；`buffer` 模式：收盘 < 0.98×MA 触发，收盘 ≥ MA 解除，之间保持；`five_below` 模式（敏感性）：连续 5 个交易日收盘 < MA 才触发，收盘 ≥ MA 解除。触发期间仓位 = 档位仓位 × 0.8。**时序**：T 日收盘判定的状态与 T 日信号一样在 T+1 收盘（开盘执行敏感性为 T+1 开盘）生效——日权重 `W[k]`（第 k 个交易日全天持有）取 k−2 日收盘的判定；开盘执行取 k−1 日收盘判定并在 k 日开盘成交。
- 每日净值：`W[k]` 为第 k 个交易日持有的权重；调仓成本 `0.10% × |ΔW|` 在权重生效时先扣（期初建仓同样收取一次）；现金腿 `y_1y / 100 / 365 × 自然日`。
- B2 固定五成：期初 50%（成本一次），权重随行情漂移，每月最后一个交易日收盘恢复到 50%（成本按 `|0.5 − 漂移权重|`）；B3 200 日均线择时：`overlay` 状态触发态空仓、其余满仓（T+1 生效同主策略）；B1 买入持有：期初 100%（成本一次）。所有对照与主策略同窗口、同成本口径（成本/股息敏感性下对照也使用敏感性后的成本/股息口径）。
- 指标：年化按 244 个交易日/年 `(期末/期初)^(244/交易日数) − 1`；最大回撤按日频净值（含初始成本）；Calmar = 年化 ÷ |最大回撤|；Sharpe = 日超额收益（减现金腿）均值/样本标准差 × √244；月胜率 = 月收益为正的月份占比；平均仓位 = 日均持有权重；年换手 = `Σ|ΔW| ÷ 2 ÷ 年数`（单边）；成本拖累 = `Σ|ΔW| × 成本率 ÷ 年数`。
- 敏感性各版本与「同窗口」的 B1、B2（用该版本参数下的成本/股息与自身窗口）比较条件 1、2；窗口 60 个月/1250 观测版本的有效起点顺延到首个正常决策日（四因子 2011-08-01、五因子 2018-03-01；六因子因 §4.5 n≥5 规则仍从 2019-12 起——持续以 5 个可用因子出信号直到社融 60 个月窗口填满，这是对规格 §6.2「六因子段约从 2022-01」备注的一处按字面规则处理的差异）。权重扰动 200 次：各因子权重 U(0.8, 1.2) 后归一，固定种子 20261220，95% = 190 次。
- 逐因子删除（仅五因子主回测段）：去掉一个因子后剩 4 个，作为研究固定因子集（须全部可用），决策窗口仍从 2016-02 月末起；判据：最大回撤 < 基线 B2 最大回撤。
- 配对比较：六因子 vs 五因子（同窗口 2020-01-02 起，全样本至 2026-11-30；五因子用同一套信号与窗口重放）；代理脉冲扩展 vs 四因子扩展（同窗口 2009-07-01~2016-12-30）。
- 样本划分：样本内 = 各段起点至 2023-12-29；样本外 = 2024-01-02 至 2026-11-30（运行日 2026-12-21 的前一个月末）。运行 `--sample=formal` 时样本外只跑一次；`--sample=in` 只到 2023-12-29，不触碰样本外。
- 数据截止日 `signal_log.data_cutoff` = 计分因子的数据日（日频为底层数据日；月频为可得日）中最早的一个。

### 9.3 正式回测结果（`data/phase2/backtest-report-formal.md` / `backtest-formal.json`，运行组 `bt-formal-20261221-205724`）

**主回测段 · 五因子（样本内 2016-03-01 ~ 2023-12-29）**

| 策略/对照 | 年化 | 最大回撤 | Calmar | Sharpe | 月胜率 | 平均仓位 |
|---|---:|---:|---:|---:|---:|---:|
| main（五因子 + 风控叠加） | 3.02% | 18.91% | 0.160 | 0.10 | 58.5% | 48.6% |
| B1 买入持有 | 3.97% | 40.15% | 0.099 | 0.17 | 55.3% | 100% |
| B2 固定五成 | 3.60% | 19.49% | 0.185 | 0.16 | 56.4% | 50.1% |
| B3 200 日均线择时 | 3.40% | 30.21% | 0.112 | 0.13 | 72.3% | 55.0% |
| A1 去掉风控叠加 | 2.91% | 22.06% | 0.132 | 0.09 | 58.5% | 53.5% |
| A2 两融同向 | 2.06% | 22.60% | 0.091 | −0.01 | 60.6% | 45.3% |

**判定（主回测段五条）**：
- ✔ 1 最大回撤 18.91% < B2 19.49%，< B1 40.15%
- ✘ 2 Calmar 0.160 不高于 B2 0.185
- ✘ 3 敏感性 11 项中 10 项未同时满足第 1、2 条（仅「窗口 60 个月/1250 观测」满足；最多允许 1 项失败）；权重扰动 3/200 满足（要求 ≥ 190）
- ✘ 4 逐因子删除：去掉 10Y 趋势（20.15%）、两融（22.04%）后最大回撤 ≥ B2；去掉 ERP、PMI、PPI 后 < B2
- ✘ 5 样本外（2024-01-02 ~ 2026-11-30）：最大回撤 10.13% < B2 11.41%，但 Calmar 0.420 < B2 0.491
- **总判定：未通过（2/5）→ 按规格 §6.4 面板只展示各因子与综合分，不给建议仓位。** 不为了通过而调参；如需改参数/口径须升 v2 并重新留出样本外。

**其他段（只报告）**：四因子扩展段（2009-07~2023-12，仅样本内）：main 年化 1.98%、回撤 22.04%、Calmar 0.090；B2 3.16%/24.45%/0.129；B1 2.30%/45.45%。代理脉冲扩展段（2009-07~2016-12）：main 3.07%/22.25%/0.138，四因子同窗口 2.94%/20.18%（配对仅报告）。六因子增量段（样本内 2020-01~2023-12）：main 年化 −0.49%、回撤 17.80%、Calmar −0.027；B2 0.02%/19.49%。**增量配对判定（全样本同窗口 2020-01-02~2026-11-30）**：六因子最大回撤 20.14% ≤ 1.05×五因子 20.68%，Calmar 0.111 ≥ 0.95×0.056 → 满足『保留社融（六因子）』规则（该判定在主回测段未通过的前提下只作为规格内的增量结论记录）。

**样本外（2024-01-02 ~ 2026-11-30，只测一次）**：main 年化 4.25%、回撤 10.13%、Calmar 0.420、Sharpe 0.35；B1 8.92%/22.24%/0.401；B2 5.61%/11.41%/0.491；B3 3.44%/16.25%/0.212。回撤优于 B2/B1，但 Calmar 低于 B2 → 样本外不通过。

**观测（仅解释，不用于改参数）**：样本内策略跑输 B2 主要因为风险调整收益不足（回撤接近 B2、年化更低）；2024 年以后回撤控制有效但仓位偏低、未跑赢固定五成的 Calmar。`backtest_run` / `backtest_result`（指标、月度/年度/分段收益）/ `backtest_judgement` 已落库，可按 `group_id` 复查。

### 9.4 测试基线

- 阶段一：`npm test` 58 项（在原 55 项基础上补了同步锁持有者/拒绝启动不清理、残留 running 清理时序等 LOW 修复用例）；`npm run test:python` 24 项。
- 阶段二：`npm run test:phase2` 41 项：档位边界/滞回含等号与单步上限、中位秩并列、月频窗口未满/过期、两融 T−1 与 5 日回溯、ERP 10Y 有效期、10Y 趋势 63 观测、社融脉冲口径拼接与变体、风控叠加两种模式、缺因子沿用与 50% 上限、滚动标准化 60 期切换与同 n 过滤、权重、收盘/开盘执行成本、B2 漂移与月末恢复、T+1 权重时序、现金腿、社融口径差与 2.0pp 告警、迁移 4、drop-v0 幂等、同步锁。
- `npm run typecheck`、`npm run build`、`npm test`、`npm run test:phase2`、`npm run test:python` 全部通过；`npm run sync`（20 源）成功 19、警告 1（LPR 冷却期回退 akshare）、失败 0。

### 9.5 已知局限（阶段二）

- 主回测段未通过五条判定；面板（阶段三）据此只能展示因子分与综合分，不展示建议仓位。若主人/策略师认为失败来自口径问题（如 §9.2 中六因子窗口敏感性的字面处理、配对窗口取全样本），须走 v2 规格流程并重新留出样本外，不能在本 v1 上改参数重测。
- `erp_source_diff`（ERP 三源差异记录，规格 §5.2）已建表但本轮未接自动采集（乐咕 / 中证官方免费接口易变、仅近 20 日）；展示口径为 Tushare `pe_ttm` 并在 `factor_meta.calc_note` 注明。
- `data-staging/afre_pbc_reports.csv` 的首次发布口径为 2014-12 起（2011–2014 早期仅旧式累计值）；社融脉冲主口径起点 2016-12，之前月份不参与打分。
- 阶段二命令（`compute` / `backtest` / `fetch:etf` / `ingest:afre`）入口在独立进程 `phase2/cli.ts`，尚未从 Electron 主进程/界面触发；面板接入留待阶段三。
- 数据为修订终值（§3.4 声明）；`daily_info` 2025-07-31 上游缺口照旧，`v_market_turnover_daily` 缺该日。

---

## 10. 阶段三：面板 MVP（无仓位模式）+ IPC 数据接口（2026-12-21）

主人裁决（2026-12-21）：正式回测五条判定未通过（2/5），面板按 **无仓位模式** 开发——只展示因子与综合分，不给建议仓位（factor-spec §6.4、design-spec §5.1 D7）；与策略师归因并行。

### 10.1 模块清单

| 模块 | 内容 |
|---|---|
| 导航壳 + 顶栏 | 文字标签（总览 / 仓位 / 因子 / 分位 / 回测 / 时钟 / 数据）；右侧数据基准日 + 新鲜度点 + 刷新按钮；窗口 1440×932、最小 1280×800；`:root` tokens 来自原型（`src/styles/tokens.css`），Geist / Geist Mono woff2 随包打包（`fonts.css`），中文走规范回退链 |
| 总览首屏 | 两种形态由 `positionMode` 一个状态标志切换：**research（当前）**＝综合分 88px 主角 + 温度标签（位置描述，不对应仓位）+ 近 5 年百分位/中位数轨 + 验证状态区（五条判定 ✓/✗ + 关键数值 + 这意味着/解锁条件）+ 为什么 + 因子贡献 + 综合分走势 + 6 张速览卡；**full（判定通过时）**＝最终单点仓位 88px（风控叠加后）+ 64px 综合分/阈值轨/距升改档 + 仓位刻度尺（阈值按 m、s 现算；滞回带 ±0.25σ 各占相邻档带宽 1/4；执行单点 1.5/3.5/5/7/9 成；档位 hover 说明）+ 建议仓位轨迹 + 下次评估；research 下刻度尺/档位/成/仓位轨迹不渲染（含 hover/tooltip） |
| 因子详情 | 6 因子按类别分组（组标题吸顶）：因子/方向、当前值（按各因子口径格式化）、滚动分位（0–100 五档色带细轨 + 游标 + 数值 + 五档方向词：强利空 / 利空 / 中性 / 利多 / 强利多）、权重（等权 16.7%）、数据日期 + 来源、状态（正常/过期/窗口未满/缺失）；点击行展开近 5 年单因子历史图（上子图原值、下子图滚动分位 0–100 色带 + 80/60/40/20 阈值线 + 当前点圆环，ECharts 5）与计算口径/数据局限；同时只展开一行 |
| 历史分位与宏观指标 | 3/5/10 年时间范围切换；6 张因子分位小多图（ECharts 分位色带 + 阈值线 + 当前点，同组十字准星联动）；速览卡（PMI 荣枯线、CPI 同比、社融存量同比、10Y 国债、ERP、沪深300 PE 分位）；6 张宏观指标图（制造业 PMI 50 荣枯线、CPI 同比 0 轴、M1−M2 剪刀差 0 轴、社融存量同比、10Y 国债收益率、沪深300 PE(TTM)） |
| 数据源状态与决策日志 | 左：20 个数据源状态（异常置顶并默认展开；来源/表·接口/覆盖区间/行数/校验/备注；LPR 回退 akshare 备注、两融「数据截至 T−1」；点行展开）+「立即同步」（主进程 spawn 异步同步脚本，逐源进度事件 + 进度条；锁占用时友好提示不启动）；右：signal_log 最近 24 期决策快照（日期/综合分/档位/仓位/理由/事后收益（沪深300）），点击展开各因子分位、m/s/z、风控叠加、数据截止与完整理由；research 下常驻标注「研究记录，非执行建议」，表头注明（研究），行内理由做去执行化处理 |
| 仓位 / 回测 / 时钟 | 无仓位模式下「仓位」页只保留验证状态说明；完整模式给出占位说明；「回测」「时钟」在阶段三为占位，阶段四已按 design-spec §5.5/§5.6 实现（见 §12.3） |

### 10.2 工程与文件

- `shared/panel-types.ts`：IPC 数据契约；`shared/panel-logic.ts`：纯逻辑（闸门 `resolvePositionMode`、综合分温度/因子方向五档/色带/信号、刻度尺几何、判定摘要、因子格式化、理由、新鲜度、去执行化文案）；`shared/sync-progress.ts`：同步进度事件与 stdout 行解析（`friendlyLockMessage`）。
- `electron/panel-data.ts`：主进程只读查询（`loadVerdict` / `loadOverview` / `loadFactors` / `loadMacro` / `loadDataStatus`）；`electron/sync-runner.ts`：手动同步 spawn + 进度广播（同时间只允许一个）；`electron/ipc.ts`：新增 `macro:getOverview`、`macro:getVerdict`、`macro:getFactors`、`macro:getMacro`、`macro:getDataStatus`、`macro:startSync`；`electron/preload.ts`：contextBridge 暴露对应方法与 `onSyncProgress`；`electron/status.ts`：SourceStatus 增加备注摘要/接口名。
- 渲染层：`src/styles/{tokens,fonts,app}.css`、`src/charts/{chartTheme.ts,EChart.tsx}`（ECharts 5 按需引入 + 单一主题，颜色运行时读 CSS 变量，无渐变/阴影）、`src/components/ui.tsx`、`src/modules/{Overview,Factors,Percentiles,DataStatus}.tsx`、`src/App.tsx`。
- 闸门口径：`backtest_judgement` 中 `segment='main5' AND criterion='verdict_main_passed'`，取当前规格版本（`factor_spec` 的 `spec_version`）最近一次且有 `backtest_run` 可核对规格的正式判定；`passed=1` → `full`；`passed=0`、无判定或仅有旧规格判定 → `research`（缺省不给仓位）。生效策略：同组 `inc6.increment_keep_afre=1` 且库内有 inc6 信号 → `inc6`（六因子），否则 `main5`。
- 因子展示元数据以 factor-spec §5.4 为准（`FACTOR_CANONICAL_META`）；阶段四已清理库内 `factor_meta` 阶段一占位文案（§12.5），界面不显示「待阶段二实现 / 需回测标定」。
- 分位窗口文案按规格写「日频 750 个可用观测 / 月频 36 个月」，不写「近 5 年」（原型示例里的措辞与冻结窗口不一致，以 factor-spec 为准）；顶栏/速览卡的「近 5 年」仅用于综合分自身分布与沪深300 PE 的展示统计。

### 10.3 块 bootstrap（可选统计项，只读）

`npm run bootstrap`（= `npm run phase2 -- bootstrap --write`）：以只读连接重算主回测段 `main5` 样本内（2016-03-01~2023-12-29，1,909 个交易日）的 main 与 B2，日频收益按自然月每 3 个月一块（32 块）配对有放回重采样 1,000 次，90% 分位数 CI，种子 20261220；不写数据库。
2026-12-21 结果：年化收益差（main − B2）点估计 −0.58pp，90% CI [−2.00pp, +0.81pp]；最大回撤差（main − B2，负值＝策略回撤更小）点估计 −0.58pp，90% CI [−1.86pp, +4.51pp]。输出 `data/phase2/backtest-bootstrap.{json,md}` 并幂等补进 `data/phase2/backtest-report-formal.md` 统计段；仅统计量，不参与五条判定。

### 10.4 测试基线

- `npm test` 78 项（原 58 + 阶段三 20）：`tests/panel-logic.test.ts`（闸门、温度/色带/信号、刻度尺几何与滞回线、因子格式化、判定摘要、去执行化、理由、新鲜度、综合分统计）、`tests/panel-data.test.ts`（判定缺口/未通过/通过/旧规格忽略、生效策略、总览与速览卡、因子范围与月频去重、宏观序列与阈值、20 源状态/LPR 回退备注/两融 T−1/决策日志与事后收益）、`tests/sync-progress.test.ts`（进度行解析、锁占用友好提示）。
- `npm run test:phase2` 45 项（原 41 + bootstrap 4 项）；`npm run test:python` 24 项；`npm run typecheck`、`npm run build` 通过。
- 无头/实机自检：`electron .` + `DIAG_TEXT`/`DIAG_PDF` 核对各标签页实际渲染文本；界面截图（1440×932）见 `data/snap/overview-research.png`、`full.png`、`factors.png`、`percentile.png`、`data.png`（诊断用静态快照，位于 gitignored 的 `data/`）。

### 10.5 已知局限（阶段三）

- 回测结果页与景气时钟在阶段三为占位，阶段四已实现（见 §12.3）。
- 手动同步完整链路（解析进度行、锁占用拒绝、spawn 参数）已实现并测试；本机真机点击同步请用 `npm run dev` 复核（同步脚本需要 `dist-scripts/scripts/sync.js`，`npm run dev` 会自动构建）。
- 沙箱渲染进程在本机仍会因第三方注入 DLL 自动回退到关闭 sandbox 的渲染进程（隔离/CSP/导航拦截不变）。
- 因子贡献与理由为等权口径；ERP 三源差异表 `erp_source_diff` 仍为空（有记录时因子详情会显示条数）。

---

## 11. factor-spec-v2：可执行层、电池、向前跟踪账本与三态面板（2026-12-21）

主人裁决（2026-12-21）：路线 A（固定仓位基线 + 趋势风控 + 宏观仪表盘）+ 向前纸面跟踪期 24 个月；规格唯一依据 `docs/factor-spec-v2.md`（冻结）。**研究层不动**：`factor_spec` / `factor_value`（31,920 行）/ `signal_log`（515 行）仍为 `factor-spec-v1`，未作废未重算；inc6 仍为主显示。

### 11.1 可执行层与引擎（`phase2/v2-spec.ts`）

- 候选 = 固定五成 sleeve（首日 0.5；月内漂移 `sleeve×(1+r_asset)/(1+r_port)`，`r_port = W×r_asset+(1−W)×r_cash`，`W = sleeve×叠加`；每月最后一个交易日收盘恢复 0.5）+ MA200 叠加（000300.SH 收盘；`< 0.98×MA` 触发、`≥ MA` 解除、之间保持；×0.8）。
- 逐日 `W[k] = sleeve[k] × (叠加状态[k−2] ? 0.8 : 1)`（开盘执行敏感性滞后 k−1）；成本按日 `|ΔW| × 0.10%`（含漂移/叠加切换/月末恢复），期初建仓收一次；现金腿 `y_1y` 前一交易日按自然日/365；资产 510300 全收益（上市前沪深300+2%/年×244）；指标口径与 v1 相同（244 日/年、MDD 含期初成本、Calmar=年化÷|MDD|，MDD≈0 时 fail-closed）。
- 冻结参数（`params_hash` 619cffffebcfcd39）：`sleeve_target=0.5, reset=month_end_close, ma_window=200, trigger_buffer=0.02, release_line=1.0, overlay_factor=0.8, execution=close, cost_rate=0.001, prelisting_div=0.02, asset=510300.SH, spec_version=factor-spec-v2`。
- 预登记敏感性 10 项（§4.2）：`ma_150 / ma_250 / buffer_0 / buffer_4pct / release_102 / factor_07 / factor_09 / execution_open / cost_005 / ma_five_below`。
- 样本外纪律守卫 `v2Guard`：`--v2` 只允许与 `--sample=in` 同用；与 `out/formal` 同用或 `--end` 晚于 `20231229` 一律硬报错（CLI 入口与运行函数双重校验）。

### 11.2 电池（§4/§8，`phase2/v2-battery.ts`）与首跑结果

命令：`npm run v2:battery`（= `npm run phase2 -- backtest --sample=in --v2`）；换标的单跑：`--ts=510050.SH` / `--ts=510880.SH`。运行组 `bt-v2-in-20261221-220853`；报告 `data/phase2/backtest-report-v2-in-sample.{md,json}` 与 `-510050.SH`、`-510880.SH` 各一份；落库 `backtest_run`/`backtest_result`（spec_version=factor-spec-v2，is_in_sample=1）与 `backtest_judgement`。

主段 2016-03-01~2023-12-29（1,909 个交易日，510300.SH）：

| 策略 | 年化 | 最大回撤 | Calmar | 平均仓位 | 年换手 | 成本拖累 |
|---|---:|---:|---:|---:|---:|---:|
| candidate | 3.486% | 18.314% | 0.190 | 45.59% | 0.439 | 0.088% |
| B1 买入持有 | 3.971% | 40.152% | 0.099 | 100.00% | 0.064 | 0.013% |
| B2 固定五成 | 3.595% | 19.485% | 0.185 | 50.07% | 0.088 | 0.018% |
| B3 200 日均线择时 | 3.399% | 30.213% | 0.112 | 55.00% | 1.278 | 0.256% |

扩展段 2009-07-01~2023-12-29（只报告）：candidate 3.163% / 22.783% / 0.139；B1 2.298% / 45.450%；B2 3.160% / 24.447% / 0.129。

判定（`backtest_judgement`，group_id=bt-v2-in-20261221-220853）：

| 判定 | 结果 | 关键数值 |
|---|---|---|
| v2_1_mdd_lt_B2_and_B1 | ✔ | 18.31% < B2 19.49% < B1 40.15% |
| v2_2_calmar_gt_B2 | ✔ | 0.190 > 0.185 |
| v2_3_sensitivity_robust | ✔ | 10 项中 0 项不满足（允许 1 项）；逐项见报告 |
| v2_4_bootstrap | ✔ | 年化差 90% CI [−0.93pp, +0.73pp]（下界 ≥ −1.00pp）；回撤差 90% CI [−5.07pp, −0.24pp]（上界 < 0）；日历季度 32 块、1,000 次、种子 20261221、最近秩 sorted[50]/sorted[950] |
| v2_5_ticker_switch | ✔ | 510050：MDD 19.05% vs B2 21.22%/B1 41.10%，Calmar 0.184 vs 0.178；510880：MDD 9.83% vs B2 11.24%/B1 23.40%，Calmar 0.506 vs 0.475 |
| **v2_battery_passed** | **✔ 通过（5/5）** | 未触发退回规则；可执行层仍为候选，进入跟踪期待签核 |

说明：策略师冻结时预警 ④ 可能边缘不满足（其探索性 bootstrap 年化差下界 −1.06pp）；引擎按冻结 §4.3（日历季度块 32 块、mulberry32 20261221、最近秩 sorted[50]/sorted[950]）实现结果为 −0.93pp，④ 满足；规格明文“探索性估计与引擎实现可能有微小差异，以引擎实现为准；阈值不变”。主段候选的收益/回撤/Calmar/平均仓位/换手/成本与 v2-proposal.md 的反事实探索结果（3.486% / 18.314% / 0.190 / 45.59% / 0.439 / 0.088%）逐项一致。换标的复核两只均满足本条预登记条件；结果以电池 JSON/判定为准交策略师核实推导。无调参。

### 11.3 向前纸面跟踪账本（§5，`phase2/forward-track.ts`）

- 新表（`phase2/ddl.ts`，全部 CREATE TABLE IF NOT EXISTS）：`forward_track_meta`（campaign 一行；status=running/passed/failed/invalid/fallback）、`forward_track_daily`（每交易日每层：candidate / b2；held_weight、asset_ret、cash_ret、cost、nav、data_gap）、`forward_track_decision`（月末决策日：sleeve_before/after、overlay_state/factor、held_position、reset_cost、note）。
- 起点规则：签核日之后第一个完整日历月（该月第一个交易日严格晚于签核日）；终点为起点月起第 24 个月末。**当前未激活**：`forward_track_meta` 为空（`panel_state.forward_status=not_started`），签核由主人验证后填入。
- 只追加：已写入的 `(campaign_id, trade_date, layer)` 永不 UPDATE/重写；数据修订不改历史 nav。缺日不插值：交易日数据不可用时 `nav` 沿用前值、`data_gap=1`、`cost=0`、收益空。
- 覆盖率与解锁：两层各 ≥95% 交易日有记录且无 >5 个连续交易日缺口，否则 `status=invalid`；期末评估同时满足 电池通过 + 候选 MDD < 同窗 B2 + 候选 Calmar ≥ 同窗 B2 + 覆盖率达标 → `v2_6_forward_track`/`v2_unlock_advice` 写 `backtest_judgement`（segment='forward'，同一电池 group_id），`panel_state` 升 `advice`。
- 定时任务：`electron/forward-scheduler.ts` 应用启动即检查一次 + 每 30 分钟检查（`appendForwardTracking` 幂等，只追加新交易日）；手动同步成功结束也会补查一次。未激活 campaign 时为空操作。追加新增交易日写 `sync_log`（source='forward_track', api='forward-track', status='ok' 审计）；异常写 `sync_log` failed 告警并在控制台输出。当前日程任务不依赖 `forward_track_meta` 激活，激活后自动开始追加。
- CLI：`npm run forward-track -- status`（默认）、`npm run forward-track -- activate --signoff=YYYY-MM-DD [--start-month=YYYY-MM]`（需电池已通过；拒绝覆盖已有 campaign）、`append [--as-of=YYYYMMDD] [--dry-run]`、`evaluate [--as-of=YYYYMMDD]`。

### 11.4 panel_state 与三态面板（§7，`phase2/panel-state.ts`、`electron/v2-status.ts`）

- `panel_state` 单行（id=1）派生缓存，五条冻结规则：battery not_run → research/candidate；failed → baseline_reference/b2_fallback；passed + forward not_started/running → baseline_reference/candidate；passed + passed → advice/candidate；passed + failed/invalid → baseline_reference/b2_fallback。`refreshPanelState` 在电池写入后、跟踪追加/评估后、应用启动/IPC 读取时刷新。
- IPC：新增 `macro:getPanelState` 与 `macro:getV2Status`（返回 panel_state、电池五条判定与摘要、样本内 B2 静态参考月度净值、跟踪 campaign/日度净值/决策记录/跟踪判定）；preload 经 contextBridge 暴露。
- UI 三态（按 2026-12-21 22:00 更新的 design-spec §5.1/§5.2）：`research`（综合分 88px 主角 + 验证状态：电池未运行、五条占位、跟踪未开始、v1 历史结论 + 研究候选卡与 B2 静态参考曲线）；`baseline_reference`（主角仍为综合分；基线参考卡：参考仓位 56px＝纯 B2 5 成 / 候选 5 成（叠加触发时 4 成，当前实库叠加触发为 4 成）、电池摘要、跟踪进度 x/24 或失败/无效摘要、解锁条件、基线参考非最优策略声明；右侧纸面跟踪净值或 B2 静态参考）；`advice`（主角＝建议仓位单点 88px + 叠加状态灯 + 简易仪表 5/4 成 + 永久免责声明；验证状态已解锁 + 证据；右侧纸面跟踪净值 24 个月；研究仪表盘 56px 分栏并注明“综合分不进入仓位建议”）。五档刻度尺与综合分→仓位映射在三态下均不显示；页脚按三态切换。`仓位`页同步为三态版本（候选定义/参数摘要、验证状态、调仓记录标注「纸面跟踪/基线建议」）；`数据`页 signal_log 始终标注「研究记录，非执行建议」，advice 态另列 forward_track_decision 调仓记录。
- 当前实库状态（电池已跑通过、跟踪未激活）：`panel_state` = position_mode `baseline_reference` · executable_layer `candidate` · battery_status `passed` · forward_status `not_started` · forward_months_done 0。注意：按 §7.2，电池通过后已是「基线参考」而非 research；research 仅在电池未运行/无判定时出现（实机已验证 baseline_reference；research/advice 以静态快照核对）。

### 11.5 签核就绪说明

- 跟踪账本三表与定时任务已就绪，当前未激活（`forward_track_meta` 空，签核日与起点未填）。
- 主人验证签核后执行：`npm run forward-track -- activate --signoff=YYYY-MM-DD`（例如签核日 2026-12-21 → 起点月 2027-01、终点 2028-12）；命令会校验电池已通过且不覆盖已有 campaign，写入 `implementation_signoff_at`、`start_month`、`end_month`、`status=running` 并刷新 `panel_state`。之后定时任务/手动同步后自动逐日追加，缺日不插值；24 个月末执行 `npm run forward-track -- evaluate`（或由定时任务在期末前逐日追加、期末手动评估）写 `v2_6_forward_track`/`v2_unlock_advice` 并按 §7.2 解锁 `advice`。

### 11.6 测试基线（2026-12-21）

- `npm test` 79 项（原 78 + v2 展示辅助 1）；`npm run test:phase2` 66 项（原 45 + v2 21：`v2.test.ts` 10、`forward-track.test.ts` 4、`panel-state.test.ts` 2、`v2-status.test.ts` 3 等覆盖候选权重路径与成本、叠加 buffer/five_below 与 release_line、敏感性清单 10 项、bootstrap 确定性与最近秩、判定推导含 fail-closed、`--v2` 守卫、起点月、账本只追加/幂等/缺日/修订不重写、覆盖率与解锁三态、panel_state 五规则、三态 IPC 数据）；`npm run test:python` 24 项；`npm run typecheck`、`npm run build` 通过。
- 自检截图：`data/snap/v2-overview-{research,baseline,advice}.png`、`v2-position-{research,baseline,advice}.png`、`v2-data-advice.png`（research/advice 为静态快照核对；baseline 为真实运行组状态）。

---

## 12. 阶段四收尾：打包、回测结果页、景气时钟、DB 路径统一与 raw 保留策略（2026-12-22）

主人批准（2026-12-22）。**硬约束保持不变**：`factor-spec-v2` 可执行层与冻结参数（`params_hash=619cffffebcfcd39`）、`factor_spec` / `factor_value` / `signal_log` 及 `backtest_*` 已有运行结果**未改动**；向前纸面跟踪账本 `forward_track_*` 与 campaign `fwd-v2-2027-01` 数据不变（`forward_track_meta` 1 行 `status=running`，`start_month=2027-01`、`end_month=2028-12`；`forward_track_daily` / `forward_track_decision` 0 行，定时追加逻辑沿用 §11.3）；`panel_state` 仍为 `baseline_reference / candidate / passed / running / 0` 个月（`updated_at` 为读取刷新缓存）。设计/原型依据 `docs/design-spec.md` §5.5/§5.6 与 `docs/prototype/{backtest,clock}.html`（docs/ 与 data-staging/ 未改）。

### 12.1 打包（electron-builder + Windows NSIS + Python 运行环境策略）

- **配置** `electron-builder.yml`：`appId=com.avens.macrofactors`、`productName=MacroFactors`、输出 `release/`；应用代码（`dist/**`、`dist-electron/**`、`package.json`）进 `app.asar`，`better-sqlite3` 原生模块 `asarUnpack` 解包到 `resources/app.asar.unpacked/`；Windows x64 NSIS（非 oneClick、非 perMachine、可改安装目录、创建桌面与开始菜单快捷方式）；`signAndEditExecutable: false`（本机无代码签名证书且 7za 无符号链接权限）。
- **进包资源**（`extraResources` → `resources/sync/`，asar 外）：
  - `dist-scripts`（同步编译产物）→ `resources/sync/`（filter 排除编译后的 `tests/`，只减体积、运行不依赖；L-1）；
  - `scripts/python/free_sources.py` → `resources/sync/scripts/python/`；
  - `requirements.txt` 与 `requirements.lock.txt` → `resources/sync/`；
  - `node_modules/better-sqlite3`（`package.json`、`lib/**`、`build/Release/better_sqlite3.node`）、`bindings`、`file-uri-to-path` → `resources/sync/node_modules/`。**原因**：打包后主进程从 `resources/sync/scripts/sync.js` spawn 同步脚本，Node 解析裸模块 `better-sqlite3` 不会进入 `app.asar`；带上这三个运行时依赖后 `resources/sync` 可独立加载（已用打包后的 `MacroFactors.exe resources/sync/scripts/sync.js --help` 验证）。
- **构建命令**：`npm run pack`（仅 `release/win-unpacked/` 目录）与 `npm run dist`（同时生成 NSIS 安装包）。2026-12-22 实测 `npm run dist` 产出：
  - `release/MacroFactors-0.1.0-setup-x64.exe`（约 91.0 MB；`latest.yml` / `.blockmap` 同在 `release/`）；
  - `release/win-unpacked/`（便携目录，用于无头冒烟与实机自检）。
  - `release/` 已加入 `.gitignore`（构建产物不入库）。
- **Python 运行环境策略**：不随安装包分发 Python 解释器（避免安装包膨胀与多版本 ABI 风险）。A 股数据的大部分源（Tushare 系）与面板/回测/时钟页面不依赖 Python；仅免费源（国债收益率、工业增加值、央行社融、统计局利润、央行发布日历、LPR 回退）需要 **系统 Python 3.10+（实测 3.13）** 与 `requirements.txt` 中锁定版本（akshare 1.18.56 等；完整传递依赖见 `requirements.lock.txt`）。安装后在安装目录执行 `pip install -r "<安装目录>\resources\sync\requirements.txt"`（或按 `requirements.lock.txt` 复现）；可用环境变量 `PYTHON` 指定解释器。缺少 Python/依赖时，同步日志/状态页会给出带 `resources\sync\requirements.txt` 绝对路径的错误提示，界面与已有数据不受影响。
- **同步资源根解析（H-1 修复）**：`scripts/python.ts` 的 `resolveSyncRoot()` 每次调用解析 `scripts/python/free_sources.py` 与 `requirements.txt` 所在目录——优先显式 `MACRO_SYNC_ROOT`（`electron/sync-runner.ts` 启动手动同步时传入：打包态 `<resources>\sync`、开发态项目根，并作为子进程 cwd），否则探测 `__dirname/..`（打包态 `resources/sync/scripts` → `resources/sync`）与 `__dirname/../..`（开发态 `dist-scripts/scripts` → 项目根），取含 `scripts/python/free_sources.py` 的候选；两处路径（Python 脚本与 requirements 提示）同源。打包实测：假 `PYTHON` 时错误提示指向真实存在的 `release\win-unpacked\resources\sync\requirements.txt`；真实 Python 运行 `--only=gy_zjz` 成功 208 行（2008-02 ~ 2026-11，校验 ok，写入临时库）；开发态假 `PYTHON` 错误提示指向仓库根 `requirements.txt`。
- **打包冒烟（无头）**：`release/win-unpacked/MacroFactors.exe` + `DIAG_ACTION/DIAG_TEXT/DIAG_SHOT/DIAG_EXIT=1` 实测打开总览、回测（v2/v1）与时钟页，读取权威库并渲染真实数据（文本 `data/app-phase4-packaged-*.txt`、截图 `data/snap/packaged-*.png`）；`resources/sync/scripts/sync.js --help` 通过；`tests/packaging.test.ts` 校验配置与产物布局（全新检出无 `release/` 时跳过产物用例）。未做交互式安装向导点击（NSIS 安装包与 `win-unpacked` 为同一份载荷）。

### 12.2 权威数据库路径统一与迁移 / 回滚

**唯一权威路径**（`shared/app-paths.ts` + `scripts/db-location.ts`，纯路径计算，不依赖 Electron）：

1. 环境变量 `MACRO_DB_PATH`（显式覆盖，测试/运维/回滚用）优先；
2. 否则 `<appData>/MacroFactors/macro.db`：Windows `%APPDATA%\MacroFactors\macro.db`；macOS `~/Library/Application Support/MacroFactors/macro.db`；Linux `$XDG_CONFIG_HOME|~/.config/MacroFactors/macro.db`。

开发态（`npm run dev` / `electron .`）、打包安装态（`MacroFactors.exe`）与全部 CLI（`npm run sync`、`npm run phase2 …`）都解析到同一权威库；`electron/main.ts` 在 ready 前把 Electron `userData` 也设到同一数据目录（缓存/日志与库同目录），`electron/sync-runner.ts` 给同步子进程显式传 `MACRO_DB_PATH` 与派生数据目录 `MACRO_DATA_DIR`（`raw_archive` 等与库同目录）。旧开发库 `<项目根>/data/macro.db` 不再作为默认写入目标。

**一次性迁移（自动、幂等）**：首次以新版本打开时，若权威库不存在且旧 `<项目根>/data/macro.db` 存在，`scripts/db-location.ts`：

1. 只读打开旧库，用 SQLite `VACUUM INTO` 生成一致快照到权威目录临时文件后原子改名（**不改动旧库**，包括不触发其 WAL checkpoint）；
2. 把旧 `<项目根>/data/raw_archive/` 复制到权威数据目录 `raw_archive/`（若存在且目标不存在）；
3. 校验权威库可打开、跟踪 campaign 原样保留并记日志；任何一步失败都不覆盖旧库、不留下半成品目标（失败清理临时文件）。
   权威库已存在时跳过迁移（不覆盖新库）。

**2026-12-22 实库迁移结果**：权威库 `C:\Users\MSI\AppData\Roaming\MacroFactors\macro.db`（189,714,432 字节，`PRAGMA user_version=4`）已就绪；与旧库逐表核对一致：`backtest_run` 890、`backtest_result` 75,234、`backtest_judgement` 30、`factor_meta` 6、`sync_log` 449、`raw_daily` 339,771、`raw_stk_limit` 344,968、`raw_daily_basic` 11,153；`forward_track_meta` 为 `fwd-v2-2027-01`（`running`、2027-01 ~ 2028-12）、`forward_track_daily`/`forward_track_decision` 0 行、`panel_state` 为 `baseline_reference/candidate/passed/running/0`。旧库 `data/macro.db`（200,884,224 字节）保留未改动，作为回滚副本；`raw_archive` 已复制。此后开发态与打包态实机运行都落在权威库（`panel_state.updated_at` 刷新，其余跟踪数据不变）。

**迁移步骤（需要手动重放时）**：停掉应用与同步 → 确认旧库存在、权威库不存在（若存在先移走）→ 启动应用或执行任一 CLI 命令（`npm run sync -- --help` / `npm run phase2 -- --help` 也会触发路径解析）→ 查看日志 `[db-migrate] 已迁移旧库 → …` → 核对 `forward_track_meta` / `panel_state`。

**回滚步骤**（PowerShell 示例，先停应用与同步）：

```powershell
# 方案 A（临时，不改文件）：让应用与 CLI 指向旧库或备份
$env:MACRO_DB_PATH = "D:\workspace\avensProject\MacroFactors\data\macro.db"   # 或 <数据目录>\backup\<备份文件>
# 方案 B（永久）：移走权威库后重启，会重新从旧库迁移
Move-Item "$env:APPDATA\MacroFactors\macro.db" "$env:APPDATA\MacroFactors\macro.db.rollback-20261222"
Remove-Item "$env:APPDATA\MacroFactors\macro.db-wal","$env:APPDATA\MacroFactors\macro.db-shm" -ErrorAction SilentlyContinue
# 或：用备份覆盖权威库（停应用后，先移走 -wal/-shm）
Copy-Item "$env:APPDATA\MacroFactors\backup\<备份文件>" "$env:APPDATA\MacroFactors\macro.db" -Force
```

测试：`tests/db-location.test.ts` 覆盖三平台路径解析、`MACRO_DB_PATH` 优先、首次迁移保留 campaign/panel_state/raw 行并复制 `raw_archive`、旧库保留、二次幂等不覆盖、无旧库不建库、目标已存在不覆盖。

### 12.3 回测结果页与景气时钟

**IPC（只读，不触发运行）**：`macro:getBacktestPage`（`electron/backtest-data.ts`）与 `macro:getClockPage`（`electron/clock-data.ts`），经 preload 暴露 `getBacktestPage` / `getClockPage`；两页与已有 `macro:getV2Status` 共用同一 `panel_state` 三态与 `forward_track_*` 跟踪数据（回测页的向前跟踪区与总览/仓位是同一张跟踪净值图，当前 0 条记录时显示空状态）。

**回测结果页**（`src/modules/Backtest.tsx`，design-spec §5.5）：

- 分组切换默认 **v2 电池**，可切 **v1 正式回测**；标题下常驻「验证记录 · 不构成投资建议」/「真实回测数据 · 生成日期」；**页面不出现建议仓位**。
- v2 组：五条判定（①–⑤，右对齐关键数值由 `backtest_judgement.detail` 解析为简短数值并保留完整 detail 作为 title）+ 汇总 `v2_battery_passed：5 / 5 通过`；**备注 ④ 常驻**（补块口径按澄清件 01、年化差下界 −0.93pp、距阈值 −1.00pp 余量 0.07pp——余量由解析的 CI 下界动态计算）；样本外纪律说明常驻；候选/冻结参数定义；**向前跟踪 · 纸面记录**（进度 0 / 24、窗口 2027-01 ~ 2028-12、解锁条件、非真实持仓；有跟踪记录后在同一面板渲染候选 vs B2 跟踪净值图）；净值与回撤图（**月末口径**：`backtest_result.monthly_return` 复利为月末净值与月末回撤，库内无日频净值序列，按规范标注、不扩 scope；候选亮白 1.5px、B2 中灰、B1 虚线、B3 点线，上净值下回撤共用 x 轴，十字准星悬停显示当月四条净值与回撤）；6 张指标卡（年化 / 最大回撤 / Calmar / Sharpe / 年换手 / 成本拖累，第二行 B2 值与差值）；敏感性 10 项表（改动 / 候选回撤 / 候选 Calmar / 同窗 B2 两列 / 满足）；bootstrap 90% 置信区间两条 SVG 区间条（点估计 + 90% CI + 琥珀阈值线；区间自 `v2_4_bootstrap` detail 解析、点估计由主段候选−B2 指标计算）；换标的复核 510050 上证 50 / 510880 红利两行 + 扩展段只报告摘要（2009-07 ~ 2023-12：候选 3.16% / 22.78% / 0.139，B2 3.16% / 24.45% / 0.129）。research（电池未运行）时判定为 ○/—、其余区为空状态。
- v1 组：常驻横幅「历史记录 · v1 方案已停用」（1 通过 4 未通过）；五条判定 + 汇总 `verdict_main_passed：未通过（1 / 5）` + 权重扰动 3/200（要求 ≥ 190，自判定 detail 解析）；样本外 2024-01 ~ 2026-11 表（回撤 10.13% vs 11.41% ✓、Calmar 0.420 vs 0.491 ✗、年化 4.25% vs 5.61%）；「为什么 v1 停用」；样本内 + 样本外连续净值/回撤图（样本外区间 4% 白底标注「已被 v1 消耗」）；指标卡；敏感性 11 项表；逐因子删除 5 行（ERP / 10Y 趋势 / PMI / PPI / 两融，与 B2 回撤 19.49% 比）。

**景气时钟**（`src/modules/Clock.tsx` + `shared/clock-logic.ts`，design-spec §5.6）：

- 数据：`v_macro_pit`（PMI、PPI 同比、CPI 同比，按发布日对齐、当时可得；同发布日多期取最新期/最新 vintage）+ `v_index_daily_latest`（000300.SH 月末收盘，后续 r3 / r6 = 3 / 6 个月后月末收盘收益，不含股息，无未来月份为 null）；实库 **263 个月点**（2005-02 ~ 2026-12，asOf=2026-12-21），与设计原型逐点一致。
- 2×2 象限解释型：增长轴 PMI 阈值 50；通胀轴默认 PPI 同比阈值 0，可切 CPI 同比阈值 2%；象限名用通用叫法（过热 / 复苏 / 滞胀 / 衰退）；历史点 15% 白、近 12 月 42% 白、当前点亮白圆环 + 数据期；当前象限 4% 白底；悬停显示当月 PMI、通胀读数、所属象限与后 3 / 6 月表现。
- 当前象限卡：象限名 + 读数 + 历史同象限月数/占比（**样本月数直示**：PPI 轴当前滞胀 21 个月 / 8%；CPI 轴当前衰退 50 个月 / 19%）+ 后 3 / 6 个月中位数、四分位、上涨占比（PPI 轴滞胀：后 3 个月中位 −1.1%、四分位 −8.5% ~ +3.8%、上涨 37%、19 个月；后 6 个月中位 +3.5%、四分位 −10.5% ~ +7.1%、上涨 53%、17 个月）+ 全部月份对照（后 3 月 +0.7% / 后 6 月 +1.6%）+ 局限说明。
- 历史同象限后续表现点带（后 3 / 6 个月两条，中位数竖线 + 四分位浅带，横轴截到 −45% ~ +65%，超界空心贴边）；4×4 分格中位收益热图（增长/通胀各按历史四分位分 4 档，蓝涨琥珀跌、透明度 ≤ 50%，不足 5 个月不填色写「样本不足」）；四个象限对照表（当前象限行加粗）；「研究用途 · 解释而非预测」与「不进入仓位建议」常驻。
- **3D 收益柱阵**：按 D5/§6.4 默认关闭且**未实现**（应用禁用硬件加速，软件渲染下拖拽 ≥ 30fps 红线未实测达标，不做降级动画），页面仅显示禁用态开关与启用条件说明，2D 热图作为等价视图。

**两页截图与文本自检**（`data/` 为 gitignored 诊断产物）：`data/snap/backtest-v2.png`、`backtest-v1.png`、`clock-ppi.png`、`clock-cpi.png`、`packaged-overview.png`、`packaged-backtest.png`、`packaged-clock.png`；文本 `data/app-phase4-{backtest-v2,backtest-v1,clock-ppi,clock-cpi,packaged-overview,packaged-backtest,packaged-clock}.txt`。

### 12.4 raw 原始数据保留策略（保守、可选、默认不删）

- **原则**：因子/研究层/回测/跟踪账本/发布日历/宏观指标所需历史一律保留（`phase2/retention.ts` 的 `PROTECTED_TABLES` 列 48 张受保护表/视图，清理命令绝不触碰）；只对 `raw_daily`、`raw_stk_limit`（个股日线/涨跌停价，仅服务涨跌停家数重算且派生结果已落 `limit_stats`）与 `raw_daily_basic`（源本身只保留最新快照）做按交易日窗口的可选裁剪。
- **默认窗口**：`raw_daily` / `raw_stk_limit` 保留最近 **250 个交易日**（下限 120 日，覆盖默认 `--limit-days=60` 与常见手工重算窗口）；`raw_daily_basic` 保留最近 **5 个交易日**快照。`limit_stats` 历史不受影响。
- **命令**：`npm run phase2 -- prune-raw`（默认预演：打印各表总行数/日期覆盖/保留截止/可删行数/受保护表数，**不删除、不备份、不加锁**）；加 `--confirm` 才执行：`--keep-days=N`（≥120）、`--daily-basic-days=N`（≥1）。
- **执行顺序（`applyRawRetention`）**：守卫目标表不在受保护清单 → 获取同步锁（锁被占用则拒绝且不写备份）→ `VACUUM INTO` 备份到 `<数据目录>/backup/macro.db.bak-<时间>-before-prune-raw`（失败则不删任何数据）→ 单事务内 `DELETE … WHERE trade_date < cutoff` → 写 `sync_log` 审计行（`source='_ops'`、`api='prune:raw'`、`run_mode='maintenance'`、`status='ok'`，`notes` 含备份路径、截止日与各表删除行数）→ 提交。不执行 `VACUUM`。
- **实库预演（2026-12-22，未加 `--confirm`，未删任何数据）**：`raw_daily` 339,771 行（20260918~20261221，保留截止 20260918，可删 0）；`raw_stk_limit` 344,968 行（覆盖同上，可删 0）；`raw_daily_basic` 11,153 行（20261218~20261221，可删 0）；受保护表 48 张。
- **回滚**：停应用 → 把 `<数据目录>/backup/macro.db.bak-<时间>-before-prune-raw` 复制覆盖 `<数据目录>/macro.db`（先移走 `-wal`/`-shm`），或临时设 `MACRO_DB_PATH` 指向备份文件；审计行里的 `notes.backup` 记录备份路径。
- 测试：`phase2/tests/retention.test.ts` 3 项（计划与 120 日下限守卫；默认预演不删；`--confirm` 先备份后删、备份含删除前全量且可回滚、受保护表不动、窗口内保留、审计行字段、重复执行无新删除；同步锁占用拒绝且不写备份）。

### 12.5 factor_meta 占位文案清理

- `shared/schema.ts` 的 `FACTOR_REGISTRY` 按 factor-spec §5.4 / v2 §3 更新为规范元数据：`status='active'`，名称/分类/方向/口径（如 `margin_sentiment` =「两融情绪（反向）」「越高越利空（反向）」，来源 `margin(SSE,SZSE).rzye; daily_info float_mv`），移除「待阶段二实现 / 需回测标定」占位文案；研究层展示口径不变（`factor_value`/`signal_log` 不动）。
- `openDb()` 的 `seedMeta` 每次打开库时按 `status` 以外的展示字段更新 `factor_meta`（旧库打开即清理）；实库 `factor_meta` 6 行已是规范文案。测试 `tests/factor-meta.test.ts` 2 项（与 `phase2` 的 `FACTOR_META_V1` 逐项一致；旧库占位文案在打开时被更新且不改 `factor_value`/`signal_log`）。

### 12.6 测试基线（2026-12-22）

- `npm test`：**102 项全部通过**（原 79 + `tests/db-location.test.ts` 4 + `tests/factor-meta.test.ts` 2 + `tests/backtest-page.test.ts` 5 + `tests/clock-page.test.ts` 7 + `tests/packaging.test.ts` 5（含 H-1 同步资源根回归：模拟打包态/开发态目录与假 `PYTHON` 错误提示路径）等；覆盖打包配置/产物布局、权威路径与迁移、因子元数据、回测页 v2/v1 数据层、时钟数据层与纯逻辑）。
- `npm run test:phase2`：**69 项全部通过**（原 66 + `phase2/tests/retention.test.ts` 3）。
- `npm run test:python`：**24 项通过**；`npm run typecheck`（渲染进程/Electron/同步脚本三套）通过；`npm run build`、`npm run build:scripts`、`npm run dist` 通过。
- 无头/实机自检：开发态 `electron .` 与打包态 `MacroFactors.exe` 均以 `DIAG_TEXT/DIAG_SHOT` 核对总览/回测 v2/回测 v1/时钟 PPI/时钟 CPI 的真实渲染文本与截图（见 §12.3）；打包产物 `resources/sync/scripts/sync.js --help` 通过。

### 12.7 已知局限与未做事项

- 3D 收益柱阵未实现（默认关闭；软件渲染 30fps 红线未验证达标；以 2D 4×4 分格热图替代）。
- 回测曲线为月末口径（`backtest_result.monthly_return` 复利；库内无日频净值序列）；页面不展示年度收益柱状图（原型 v2 未含，规格也未要求）。
- Python 解释器不随包分发：免费源需要系统 Python 3.10+ 并按 `resources/sync/requirements.txt` 安装依赖；Tushare 源不需要。打包后的 `resources/sync` 同步脚本已带运行时 `better-sqlite3`，但完整联网同步仍需目标机器配置 `TUSHARE_TOKEN`（可选 Python）。
- `phase2` CLI（`prune-raw` 等运维命令）仍在源码仓库通过 `npm run phase2 -- …` 运行，未独立打进安装包；与界面使用同一权威库。
- 安装包未代码签名（`signAndEditExecutable: false`），其他机器首次运行可能触发 SmartScreen 提示；交互式 NSIS 安装向导未在本轮自动点击验证（使用同一载荷的 `win-unpacked` 无头实机自检）。
- 跨平台打包配置只验证了 Windows x64；macOS/Linux 路径解析已有单测但未出对应安装包。


---

## 13. 文案修正：因子温度词改方向直白表述（D9，2026-12-22）

主人批准（item 22，design-spec D9 / §2.1 / §5.3 / §8 / §9，原型 `docs/prototype/overview.html` 同步）：

- **因子分位五档**（`shared/panel-logic.ts` `bandOf`，边界 20/40/60/80，内部 `band` 与 `tone` 颜色映射不变：蓝＝利多方向、琥珀＝利空方向）：0–20 **强利空**、20–40 **利空**、40–60 **中性**、60–80 **利多**、80–100 **强利多**；移除「极冷/偏冷/偏热/极热」因子温度词（例：PPI 同比 99% 分位显示「强利多」而非「极冷」）。
- **综合分温度保留**：`temperatureOf`（Z 档）仍为极冷 / 偏冷 / 中性 / 偏热 / 极热，仅用于综合分，近 5 年分布的位置描述注脚常驻（`「{温度}」是综合分在近 5 年分布中的位置描述，不映射仓位。`）。
- **UI 落地**：因子详情分位列的方向词用语义色（利多/强利多 `--cold-3`、利空/强利空 `--warm-3`、中性 `--text-2`，12px 无背景）；总览「为什么」理由方向词按五档（如 `强利多 / 利多 / 利空`）；总览「因子贡献」新增「方向」列（与原型一致）；历史分位小图副标题使用方向词；`margin_sentiment` 数据局限与「为什么」在单边情形下的提示语改为「越利空」「暂无利空因子 / 暂无利多因子」，不再出现因子冷/热。
- **边界**：仅显示文案；不改任何计算、分位、闸门、`signal_log` 研究记录口径与 v2 冻结/跟踪账本；新文案为 `强利空/利空/中性/利多/强利多`，不命中无仓位模式禁用词（`建议/仓位/档位/成`）。
- **测试与截图**：`tests/panel-logic.test.ts` 与 `tests/panel-data.test.ts` 更新为五档方向断言（含边界、无冷/热、禁用词检查、理由方向词、单边提示语）；`npm test` 102 项、`npm run test:phase2` 69 项、`npm run test:python` 24 项全绿；`typecheck`/`build` 通过。截图见 `data/snap/overview-item22.png`、`factors-item22.png`。


---

## 14. 市场温度辅助层：第 8 个 tab + 总览摘要条（item 26，2026-12-26）

主人裁决（2026-12-26，item 26）：采纳 A+B 9 项市场面温度计进仪表盘辅助层；不进「因子」tab（六宏观打分因子保持纯净），独立为第 8 个导航 tab「市场温度」，总览首屏加一条紧凑摘要条可点进。设计依据 `docs/design-spec.md` §5.8 与原型 `docs/prototype/market.html`。

- **定位与纪律**：只做状态/区域描述（冷清 / 便宜 / 超跌 / 亢奋 / 资产荒 / 冰点 / 日光 / 回购潮 / 背离 / 常温 / 中性 / 偏高 / 转正）；不映射仓位、不给买卖建议、不进综合分、不进可执行层，页面页眉/横幅/页脚常驻「状态描述 · 非仓位建议」；不触碰 `factor-spec-v1/v2` 冻结参数、`factor_value`、`signal_log`、`backtest_*` 与 `forward_track_*` 账本。三态（research / baseline_reference / advice）下展示完全相同。
- **9 项分三组**：
  - 情绪 / 广度：全A换手率（冷清 / 常温 / 亢奋）、破净率（偏高·广度出清 / 常温）；
  - 估值 / 利差：沪深300 PB（便宜 / 中性 / 偏高）、股息率 ERP（转正 / 中性）、期限 / 信用利差（资产荒 / 中性）；
  - 位置 / 事件：250日乖离（多指数，超跌 / 超买 / 中性；6 指数 300/全指/创业板/500/上证/800）、全指 vs 300 背离哨兵（背离 / 无明显背离）、新发偏股基金（冰点 / 常温 / 日光）、回购预案潮（回购潮 / 常温）。
- **口径**：
  - 滚动分位统一为近 5 年中位秩：日频 1250 个有效交易日、月频 60 个有效月；窗口不足返回空（不伪造早期分位）。
  - 换手率 = 全A成交额 ÷ 全A流通市值 × 100（沪市 A 股含科创板 + 深市全部 A 股，不含北交所；`raw_daily_info` 逐日构造，2025-07-31 沪市 A 股缺行用备料 `raw_market_turnover` 兜底）；不用 `daily_info.tr`。
  - BIAS250 =（收盘 / 250 日均线 − 1）× 100；全指−300 哨兵 = 中证全指 BIAS250 − 沪深300 BIAS250；利差为 AAA 中短期票据 1Y − 国债 1Y（信用）与国债 10Y − 1Y（期限）；股息率 ERP = 沪深300 股息率重建（权重加权）− 10Y 国债；新发基金为 Tushare 股票型+混合型月发行份额（东财近 3 年精分与一日售罄仅作事件注记）；回购预案为 Tushare `repurchase` 公告日归月、`proc=预案` 金额合计（无记录月按 0，当月未完整会标注）。
- **界面**：9 卡三组（每行 3 张 4 列卡），卡头名称 + 区域标签（冷色 / 琥珀 / 中性 / 待补），当前值 + 单位 + 分位（或期限双值），状态语义，episode 对照，horizon caveat；回购预案潮卡额外含披露性注记（底部月重要股东仍可能净减持，本卡不以净增持为信号），并标明「预案≠实施」。点击卡片展开历史图（同一时间仅展开一张）：分位型画滚动 5 年分位 0–100 + 色带，区域型画原始走势 + 阈值色带；悬停同给原始值与滚动分位；日频 3/5/10 年切换、月频全历史月轴；图上标 episode 竖线与当前点；脚注写口径与 episode 列表。总览摘要条 6 个状态点（换手 / 破净 / PB / 利差 / 基金 / 乖离）三态均显示 +「详情 →」。
- **数据入库**：`npm run phase2 -- ingest-market [--staging=<dir>]` 读 `data-staging/market-factors/` 与 `data-staging/authoritative-indicators/`（只读，按 manifest.json sha256 与行数校验；**按业务键批内去重**，同键保留文件靠后一行并在告警与 `market_import_log.notes` 计数，重跑幂等 0 新增 0 修订；与 sync/prune 一致纳入 `SyncLock`，锁占用时拒绝执行），写入：
  - `raw_market_turnover` 4120（2010-01-04 ~ 2026-12-21）、`raw_market_below_net_asset` 5323（2005-01-05 ~ 2026-12-25）、`raw_market_dividend_erp_monthly` 203（2010-01 ~ 2026-11）、`raw_market_new_fund_monthly` 315（1998-03 ~ 2026-12）、`raw_market_new_fund_em_monthly` 48（2023-01 ~ 2026-12）、`raw_market_new_fund_em_top` 40、`raw_repurchase_monthly` 228（2005-06 ~ 2026-12，Tushare `npm run sync -- --only=repurchase` 逐月抓取 67360 条公告汇总）；
  - `raw_index_daily` 长历史补齐（+14860 行至 40237 行，覆盖上证/300/500/800/全指/创业板 2010 前后长历史）、`raw_index_dailybasic` 26208、`raw_bond_china_yield` 14456；
  - 审计写 `market_import_log`（7 条，含 sha256 与 manifest 校验），全部 append-only + revision，不覆盖既有 raw 历史。
- **代码**：`shared/market-temp-logic.ts`（纯计算）、`electron/market-temp-data.ts`（只读聚合 9 卡 + 摘要）、`shared/panel-types.ts`（`MarketTempPayload` 等）、`electron/ipc.ts`/`preload.ts`（`macro:getMarketTemp`）、`src/modules/Market.tsx`、`src/charts/chartTheme.ts`（`marketTempChartOption`）、`src/modules/Overview.tsx`（摘要条）、`src/App.tsx`（第 8 tab）、`phase2/market-ingest.ts`、`scripts/repurchase.ts`、`scripts/tushare-sources.ts`。
- **测试与截图**：新增 `tests/market-temp.test.ts`（6 项，含非图内指数不触发区域标签、市场页/摘要条禁用词与三态共用渲染断言）、`phase2/tests/repurchase.test.ts`（2 项）、`phase2/tests/market-ingest.test.ts`（3 项：批内去重、重跑两次幂等、同步锁拒绝）；`npm run typecheck`/`build` 通过；`npm test` 113 项、`npm run test:phase2` 74 项、`npm run test:python` 24 项全绿（基线 102 + 69 + 24 无回退）。真实库渲染自检截图 `data/snap/market-page.png`、`market-overview.png`、`market-drawer.png`、`market-drawer-turnover-5y.png` / `-3y.png` / `-10y.png`，文本 `data/app-market-page.txt`、`app-market-overview.txt`、`app-market-drawer.txt`。
- **已知局限**：股息率 ERP 2010–2018 权重覆盖约 84–91%（低置信期）；新发基金 Tushare 宽口径（含偏债混合）且 2026-11 起 issue_amount 上游未回填；回购预案事件级稀疏、预案≠实施；新奇发基金与回购为月频（当月未完整会标注）；全部仅作状态描述，不构成投资建议；是否升级 v3 由主人裁决。


---

## 15. 市场温度综合评分 + 值博率（item 31，2026-12-26）

主人采纳 W_salience（research-market-composite-score.md §1–§7）进市场温度面板；设计依据 `docs/design-spec.md` §5.8 与原型 `docs/prototype/market.html`（评分主角区 / 值博率卡 / 权重与门控可视化 / 分项贡献 / episode 擅长说明）。只读派生：**不产仓位、不进宏观综合分 S、不碰 v1/v2 冻结/回测/跟踪账本**；三态无差异。

- **计算口径（冻结自研究 §1）**：9 项 → 0–100（冷=高分）。分位型 = 滚动 5 年 60 个月末观测中位秩分位（换手/300PB/新发为 100−分位）；全指 250 日乖离（post-launch 2011-08-02 起算，MA250 含当日）score = clamp(50 − 1.5×BIAS, 0, 100)；哨兵 = 全指 BIAS250 − 300 BIAS250 同式，仅 div≤−5pp 门控激活；信用利差门控仅 spread≥1.0pp（危机区）激活；回购预案潮连续 0 权（仅佐证）。
- **W_salience 权重**：破净率 2.0 / 全指250日乖离 2.0 / 换手率 1.0 / 300PB 1.0 / 哨兵 1.0×门控（当前 OFF，−3.93）/ 股息率ERP 0.5（**饱和**标注）/ 信用利差 0.25×门控（当前 OFF，0.315 资产荒）/ 新发偏股基金 0.25（**降权**+滞后 1 月，当前用 2026-10）/ 回购 0（**0权**）。门控 OFF / 0权 **不计入加权分母**，有效项权重重归一（当前 6 项、权合 6.75）。
- **当前复现（权威库 2026-11-30 月末）**：综合分 **69.2**（W_equal 69.8）→「**偏冷 · 机会区域**」；分项：破净 94.2×2、全指乖离 71.4×2、换手 14.2×1、300PB 54.2×1、股息ERP 85.8×0.5（饱和）、新发 99.2×0.25（2026-10 降权）；哨兵 55.9 / 利差 12.5 门控 OFF 不计入。语义含 caveat（偏冷部分由饱和/失真项抬升；换手偏旺、利差/哨兵门控 OFF 为修复期/资产荒 regime；非绝对深度底）。
- **值博率（历史条件，非预测非承诺）**：当前分带 [60,70)；仅样本内 ≤2023-12-29 的月份 + 510300 全收益（close×adj，含股息）前向 6m/12m（126/244 交易日）：6m N=23、P(正) 0.609、95%CI [0.435,0.826]、赔率 **2.94:1**、95%CI [1.42,7.17]；12m N=22、P(正) 0.682、95%CI [0.500,0.864]、赔率 **2.47:1**、95%CI [1.39,4.70]。bootstrap 1000 次、种子 20261226（TS 端 PyRandom 兼容 CPython MT19937/init_by_array/randrange，CI 与研究 composite.py 逐位一致）。N≥20 门槛（ok）；常驻声明「历史条件赔率 · 非预测非承诺。样本 N 22–23、CI 宽，仅作区域参考，不构成买卖依据。」
- **episode 对照**：2018-10 84.4 最冷（擅长深度底）、2015-06 8.8 最暖（擅长泡沫顶）、2021-02 41.7 顶误判（不擅长：结构市破净高误导）、2024-09 43.7 政策底漏（不擅长：乖离不深）；分离度 47.4（底均 72.7 / 顶均 25.2，n 底 5 / 顶 2；2007/2008 因 5y 未满窗不可评分）。与宏观综合分独立（corr 0.219，n95）、与 MA200 中度（0.517）。
- **代码**：`shared/market-temp-composite.ts`（纯函数：月历月末/月末取值/BIAS/滚动分位/门控/权重/值博率/bootstrap/episode）、`electron/market-temp-data.ts`（只读聚合 DB 输入 + `composite` 字段）、`shared/panel-types.ts`（`MarketTempComposite*` 类型）、`src/modules/Market.tsx`（评分主角区 / 值博率卡+CI 条+非承诺声明 / 分项贡献条 / episode 对照 / 每卡权重与门控徽章+激活条件+OFF 灰显）、`src/styles/app.css`。
- **测试与截图**：新增 `tests/market-composite.test.ts`（5 项：变换/滚动分位/BIAS、MT19937 复现、门控 OFF 不计入分母 4.75→5.0、真实库复现 69.2/2.94/2.47/CI/episode/分离度、文案禁用词与固定声明/权重标注）；`npm test` 113、`npm run test:phase2` 74、`npm run test:python` 24 全绿；`npm run typecheck`/`build` 通过。真实库渲染自检截图 `data/snap/market-composite-page.png`（并在 `market-page.png` 更新）、`data/snap/market-overview-score.png`；文本 `data/app-market-composite.txt`。
- **口径注记（2026-12-26 提交轮前置）**：综合分头部与分项贡献面板各一行「评分口径：月末决策日 · 60个月末分位 · 按月跳档」（12px `--text-2`）；9 卡值旁标粒度「日频 · 5年分位」（6 张）/「月频 · 全历史」（3 张）；情绪/广度组头加方向注记「换手越低越冷；破净率越高越冷」。研究文档 §2.2/§2.4 的绝对值示例同步注明取数日（2026-11-30：破净 11.27% / 全指乖离 −14.3%，以最新月末权威库读数为准）。
- **已知局限**：偏冷是相对近 5 年分位、非绝对深度底（高显著项绝对读数不极端；股息ERP/新发饱和/失真项抬升）；2021-02 与 2024-09 为不擅长场景；值博率 N 22–23、CI 宽、历史条件非承诺；2024+ 仅描述未参与选权/样本内标定；regime 依赖非永久失效（门控非删除）；当前仅辅助温度层，v3 默认否。
