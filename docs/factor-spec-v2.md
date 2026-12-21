# A股宏观多因子分析系统 · 因子与验证冻结规格（factor-spec-v2）

> 版本：v2，已冻结 · 日期：2026-12-21 · 作者：交易策略师
> 依据：主人 2026-12-21 裁决「路线 A（固定仓位基线+趋势风控+宏观仪表盘）+ 向前纸面跟踪期 24 个月」（记录在主管事项「A股宏观多因子分析系统设计方案」item 1；主管任务书 msg_cb7a43bdf3e8 转达）。证据与论证见 `docs/v2-proposal.md`（归因、换标的复核、bootstrap）。
> 效力：本文替代 factor-spec-v1 的第 4 节（综合分→档位→仓位）与第 6 节（回测计划）中**可执行层**的部分；v1 的因子定义（第 2、3、5 节）原样保留为研究仪表盘口径。`docs/factor-spec-v1.md` 不改、存档为历史规格；v1 正式回测判定（1✔4✘）与「面板不得按 v1 综合分给仓位建议」的闸门结论继续有效。
> 变更规则：本文任何参数、判定阈值、敏感性清单、种子、跟踪规则的改动都算 v3，必须在运行前重新冻结，并重新开始向前跟踪期。**电池首次运行后，预登记内容（§4、§5）不得更改。**

## 0. 记法

沿用 v1 §0：交易日（上交所开市日）、决策日（每月最后一个交易日，记 T）、T−1/T+1、可用观测。新增：

- **可执行层**：唯一能产生仓位输出的层。v2 下是「固定五成 + MA200 风控叠加」候选（§2），不含任何宏观因子打分。
- **研究仪表盘**：六因子 + 综合分 + 社融的展示层（§3），永远不出仓位建议。
- **sleeve**：可执行层的基础仓位目标（0.5），月内随行情漂移、月末收盘恢复。
- **叠加（overlay）**：MA200 风控乘数，触发时 0.8，否则 1。
- **电池（battery）**：§4 预登记的样本内验证组合。**跟踪期**：§5 的 24 个月向前纸面记录。

## 1. 裁决对照与路线

| 裁决 | 主人的答复（2026-12-21） | 本文落点 |
|---|---|---|
| v2 路线 | A：固定仓位基线 + 趋势风控 + 宏观仪表盘 | §2、§3、§7 |
| 向前跟踪期 | 24 个月 | §5 |

路线 A 的证据基础（详见 v2-proposal.md，此处只列结论）：

1. v1 宏观档位择时相对固定五成无可检出优势：样本内年化差 −0.58pp（bootstrap 90% CI [−2.53, +1.17]pp）、回撤差 −0.58pp（CI [−3.78, +4.05]pp）。
2. 唯一边际显著成分是 MA200 叠加：去叠加回撤反超 B2；固定五成+叠加的回撤改善 bootstrap P=0.955，但年化代价 CI 下界 −1.06pp，优势薄。
3. 换标的（510050/510880）判定不翻转；权重扰动满足率随标的漂移（3/200、92/200、0/200）。
4. 因此：宏观综合分退出仓位路径，保留为研究仪表盘；可执行层简化为基线+叠加候选，**候选资格由电池裁决，不由人裁决**。

**诚实披露（冻结时已知）**：按提案中的探索性 bootstrap，候选在 §4 判定④的「年化差 CI 下界 ≥ −1.0pp」上已边缘不满足（−1.06pp）。阈值不为让候选通过而放宽；候选很可能被电池否决，届时按 §2.5 退回纯固定五成。路线 A 的价值在架构与诚实标注，不在保证叠加通过。

## 2. 可执行层（冻结定义）

### 2.1 候选：固定五成 + MA200 叠加

**基线 sleeve**

- 目标仓位 50%。窗口首个执行日 sleeve = 0.5。
- 月内漂移：`sleeve_next = sleeve × (1 + r_asset) ÷ (1 + r_port)`，其中 `r_port = W × r_asset + (1 − W) × r_cash`，W 为当日实际持有权重（含叠加）。
- 每月最后一个交易日收盘恢复 sleeve = 0.5（恢复成本按 `|0.5 − sleeve_drift|` 计，与 v1 B2 同口径）。

**风控叠加**

- 均线：`index_daily_latest` 000300.SH 收盘价的 200 个交易日简单移动平均（自 2005 年日历起算，状态跨窗口连续）。
- 触发：收盘 < 0.98 × MA200；解除：收盘 ≥ MA200；两者之间保持原状态。每个交易日收盘后检查。
- 乘数：触发态 0.8，否则 1。

**逐日持有权重与执行时序**（与 v1 引擎收盘执行口径一致）

- `W[k] = sleeve[k] × (叠加状态[第 k−2 个交易日收盘] ? 0.8 : 1)`。
- 首日 k−2 越界时叠加状态取 false。
- 成本：单边 0.10% × |ΔW|，对**每个交易日**的权重变动收取（含叠加切换与月末恢复），期初建仓收一次；成本在权重生效时先扣。
- 现金腿：`v_bond_yield_daily.y_1y`（不晚于前一交易日的最近一条），按自然日差 ÷ 365 计提。
- 资产：510300 全收益（`close × adj_factor` 比值）；上市前用沪深 300 价格指数日收益 + 2%/年按 244 交易日计提（仅扩展段用得到）。
- 指标口径与 v1 相同：244 交易日/年；年化 = (期末/期初)^(244/N) − 1；MDD 按日频净值（含期初成本）；Calmar = 年化 ÷ |MDD|。

### 2.2 候选的参数冻结表（params_json canonical 内容）

| 参数 | 值 |
|---|---|
| sleeve_target | 0.5 |
| reset | 每月最后交易日收盘 |
| ma_window | 200 |
| ma_source | index_daily_latest 000300.SH close |
| trigger_buffer | 0.02（收盘 < 0.98×MA） |
| release_line | 1.00（收盘 ≥ MA） |
| overlay_factor | 0.8 |
| execution | T+1 收盘（权重滞后 k−2） |
| cost_rate | 0.001（单边） |
| cash_leg | y_1y，前一交易日，自然日/365 |
| asset | 510300.SH 全收益 |
| prelisting_div | 0.02/年，244 交易日 |
| spec_version | factor-spec-v2 |

`params_hash` 为上表 canonical JSON 的哈希（沿用 v1 工具函数）。研究层因子参数的 hash 不变（§3）。

### 2.3 可执行层里没有什么

没有因子分位、没有综合分 S/Z、没有档位、没有滞回、没有月度宏观评估。宏观数据无论多极端，都不改变可执行层仓位。这是 v1 归因的直接结论：宏观择时在本样本没有可检出优势，且失败模式是 regime 转折处的系统性滞后。

### 2.4 对照

| 编号 | 定义 |
|---|---|
| B1 | 买入持有 100% 标的，期初一次买入 |
| B2 | 固定五成：期初 50%，月内漂移，月末收盘恢复 50%（**主对照**；即 v1 的 B2，引擎 simulateB2 原样） |
| B3 | MA200 择时 0/100：叠加触发态空仓、否则满仓，k−2 滞后（只报告） |
| A1' | 候选去掉叠加 = B2（别名，报告用，验证「叠加的净贡献」） |

### 2.5 退回规则（冻结，无裁量）

- 电池（§4 判定①–⑤）任一不满足 → 可执行层 = **纯固定五成（B2）**，叠加移除。
- 退回后**禁止**调参重测凑通过：不得改 §2.2 任何参数、不得改敏感性清单、不得改阈值或种子后再跑电池。
- 退回是 v2 可执行层的终态。要再尝试，走 v3：重新冻结 + 重新留向前跟踪期，且须有新的结构性依据（不是同一组参数再试一次）。
- 电池未跑时，候选只是「研究候选」，面板不得给出任何仓位建议（§7）。

## 3. 研究仪表盘（冻结定义）

- **因子定义不变**：v1 §2 六因子（erp、bond_yield_10y_trend、margin_sentiment 反向、pmi、ppi_yoy、afre_impulse 首次发布拼接口径）、v1 §3 PIT 约定、v1 §5 ERP/社融口径与元数据，全部原样沿用。
- **spec_version 分轨**：因子计算层（factor_spec / factor_value / macro_daily_latest / signal_log）继续用 `factor-spec-v1` 及其 params_hash——定义逐字未变，31,920 行 factor_value 与既有 signal_log 不作废、不重算。`factor-spec-v2` 只用于可执行层回测、向前跟踪与 v2 判定。
- **社融保留**：v1 增量判定（increment_keep_afre）已通过，inc6 六因子综合分是仪表盘主显示；main5/ext4/ext4_proxy 的 signal_log 继续作为研究对照追加。
- **signal_log 口径沿用**：只追加、历史不事后重算；grade/grade_position/final_position 列继续计算，但**全部是研究记录**，面板标注「研究记录，非执行建议」（design-spec 无仓位模式语义）。
- 综合分展示为「温度/位置描述」，不映射仓位；刻度尺与仓位轨迹按 design-spec 无仓位模式隐藏。
- 研究层计算到最新数据日（展示用途，不属于验证运行，不受 §6 样本外纪律对**可执行层回测**的限制；但研究层历史结果同样不得用来为可执行层选参）。

## 4. 验证电池（预登记，首次运行后不得更改）

### 4.1 窗口与标的（只样本内）

| 段 | 窗口 | 用途 |
|---|---|---|
| 主段 | 2016-03-01 ~ 2023-12-29 | 判定①②③④ |
| 扩展段 | 2009-07-01 ~ 2023-12-29 | 只报告（MA200 自 2005 可得） |
| 换标的 | 510050.SH、510880.SH，主段同窗口 | 判定⑤ |

所有运行 `is_in_sample=1`，截止日不晚于 2023-12-29。**禁止**任何 v2 可执行层运行触及 2024-01-01 之后（§6）。

### 4.2 敏感性清单（10 项，每次只改一项，其余同 §2.2）

| # | id | 改动 |
|---|---|---|
| 1 | ma_150 | ma_window = 150 |
| 2 | ma_250 | ma_window = 250 |
| 3 | buffer_0 | trigger_buffer = 0（收盘 < MA 触发） |
| 4 | buffer_4pct | trigger_buffer = 0.04 |
| 5 | release_102 | release_line = 1.02（收盘 ≥ 1.02×MA 解除） |
| 6 | factor_07 | overlay_factor = 0.7 |
| 7 | factor_09 | overlay_factor = 0.9 |
| 8 | execution_open | T+1 开盘执行（权重滞后 k−1，v1 开盘口径） |
| 9 | cost_005 | cost_rate = 0.0005（候选与 B2 同用） |
| 10 | ma_five_below | 连续 5 个交易日收盘 < MA 触发，收盘 ≥ MA 解除（v1 five_below 语义） |

每项与**同窗口 B2** 比（B2 机制不变，仅 cost_005 项随改成本率）。清单冻结：不得增删、不得换取值。

> 计数更正：v2-proposal.md §6 写「共 9 项」是计数错误，清单本身即上表 10 项，未增未减。本更正发生在任何电池运行之前。

### 4.3 bootstrap（预登记）

- 主段日收益，候选与 B2 **配对**重采样；块 = 日历季度（2016–2023 共 32 块）；有放回抽 32 块拼接至原长度 N；1000 次；RNG = mulberry32，种子 **20261221**（与引擎权重扰动同型）。
- 每次重算两条净值路径的年化与 MDD，取差；90% CI 用排序后最近秩：下界 = sorted[50]，上界 = sorted[950]（0 起）。
- 冻结：不做 winsorize、不改块长、不改次数与种子。探索性估计（Python random 同种子）与引擎实现可能有微小差异，以引擎实现为准；阈值不变。

### 4.4 判定（全部满足才算电池通过）

| 判定 | criterion 名（backtest_judgement） | 条件 |
|---|---|---|
| ① | v2_1_mdd_lt_B2_and_B1 | 主段候选 MDD < B2 且 < B1 |
| ② | v2_2_calmar_gt_B2 | 主段候选 Calmar > B2 |
| ③ | v2_3_sensitivity_robust | 10 项敏感性中不满足「MDD < 同窗 B2 且 Calmar > 同窗 B2」的 ≤ 1 项 |
| ④ | v2_4_bootstrap | MDD 差 90% CI 上界 < 0，且年化差 90% CI 下界 ≥ −1.0pp |
| ⑤ | v2_5_ticker_switch | 510050 与 510880 各自主段：MDD < B2 且 < B1，Calmar > B2 |
| 汇总 | v2_battery_passed | ①②③④⑤ 全真 |
| ⑥ | v2_6_forward_track | §5 跟踪期通过（24 个月后评估） |
| 解锁 | v2_unlock_advice | v2_battery_passed 且 v2_6_forward_track |

- 扩展段结果只报告，不进判定。
- Calmar 无定义（MDD≈0）时该条判不通过（fail-closed）。
- 任一不满足 → §2.5 退回，**无裁量、无重测**。
- 判定写入 `backtest_judgement`（沿用 v1 机制），group_id = 电池运行组（§8）；detail 写数值与比较对象。

## 5. 向前纸面跟踪期（24 个月，预登记）

### 5.1 起止

- **起点规则**：实施签核日（主管确认开发实施完成、测试基线全绿之日，记入 `forward_track_meta.implementation_signoff_at`）之后的第一个完整日历月（该月第一个交易日严格晚于签核日）。预期 2027-01（若 2026-12 内签核）。
- **终点**：起点月起第 24 个月末（预期 2028-12），共 24 个月度决策。
- 跟踪是纸面记录，不下真实订单。启动后不得中途改参数；改了即 v3，跟踪期作废重来。

### 5.2 账本表（只追加，开发实施）

**forward_track_meta**（每campaign 一行）

| 字段 | 含义 |
|---|---|
| campaign_id | 主键，`fwd-v2-<起始月>` |
| spec_version | factor-spec-v2 |
| params_hash | §2.2 冻结参数哈希 |
| start_month / end_month | YYYY-MM |
| implementation_signoff_at | 签核时间 |
| status | running / passed / failed / invalid / fallback |
| created_at / updated_at | |

**forward_track_daily**（每交易日每层一行）

| 字段 | 含义 |
|---|---|
| campaign_id, trade_date, layer | 主键；layer = candidate / b2 |
| held_weight | 当日实际持有（candidate 含叠加；b2 为漂移后权重） |
| asset_ret / cash_ret | 当日资产全收益、现金腿（首次入库值） |
| cost | 当日 |ΔW|×成本率 |
| nav | 当日净值（含成本，口径同引擎） |
| data_gap | 0/1，缺数据日标记 |

**forward_track_decision**（每月度决策日一行）

| 字段 | 含义 |
|---|---|
| campaign_id, asof_date | 主键 |
| sleeve_before / sleeve_after | 月末恢复前后 sleeve |
| overlay_state / overlay_factor | 当日收盘叠加状态 |
| held_position | 次日生效权重 |
| reset_cost | 恢复成本 |
| note | 异常说明 |

纪律：

- 每日收盘后由应用内定时任务追加（实现须含该任务与失败告警）；**缺日不插值**：nav 沿用前值、data_gap=1、计入覆盖率缺口。
- 数据修订不重写历史 nav（账本用首次入库值，与 v1 §3.4 上线后纪律一致）；重大修订（单日资产收益差 >0.5pp）记 note 并在年报说明。
- 覆盖率要求（解锁前置）：两层各 ≥95% 交易日有记录，且无 >5 个连续交易日的缺口；不满足 → status=invalid，**不解锁**，主人决定是否重开（重开 = 新 campaign，时钟归零）。

### 5.3 解锁条件（预登记，24 个月末评估）

同时满足：

1. 电池已通过（v2_battery_passed=1）；
2. 跟踪期候选 MDD < 同窗 B2 MDD；
3. 跟踪期候选 Calmar ≥ 同窗 B2 Calmar；
4. 覆盖率达标（§5.2）。

MDD/Calmar 从账本日净值按引擎口径计算。任一不满足 → status=failed，可执行层按 §2.5 退回纯 B2 基线参考，不解锁。**不得以延长跟踪、换窗口、剔异常月等方式凑通过**；延长只能由主人以 v3 裁决。

### 5.4 标注升级规则

- 跟踪期内：每年（第 12、24 个月末）出进度报告（策略师核实 → 主管 → 主人），**无中期解锁**。
- 解锁成立：`panel_state.position_mode` 由 baseline_reference 升为 **advice**（§7），策略师核实判定推导后自动生效，主管通知主人；无需再次裁决（规则已预登记）。
- 「建议」形态永久附带：候选定义、电池与跟踪证据链接、免责声明（24 个月度点统计效力弱，通过是必要非充分）；综合分仍为研究展示。
- 解锁后若数据断更或修订异常，按 §5.2 纪律处理，不回溯改写。

## 6. 样本外纪律（冻结）

1. **2024-01-02 ~ 2026-11-30 已被 v1 正式运行消耗**（bt-formal-20261221-205724），结果已被看到。对 v2 它不再是干净 holdout。
2. 禁止：在其上重跑任何 v2 可执行层验证；用其结果选参、调阈值、挑窗口；把它宣称为 v2 的样本外证据。v2 可执行层的历史模拟一律截止 2023-12-29。
3. 历史重切（如 ≤2021 冻结、2022–2023 重放）只作**污染声明下的一致性检查**，报告须明文标注「该段已被 v1 结果污染，非通过证据」，不得进判定。
4. v2 的干净验证只有两条：样本内电池（§4）+ 向前跟踪期（§5，2027 起的新数据）。
5. v1 的样本外记录存档保留，只用于解释 v1 失败（v2-proposal.md §3.4 的引用属此类，未参与候选选择）。
6. 研究仪表盘展示 2024–2026 的历史综合分属展示用途，不违反本条；但不得据此为可执行层选参。

## 7. UI 语义（给开发/设计的接口约定）

### 7.1 状态来源

- **backtest_judgement**（沿用 v1 表）：criterion 名见 §4.4，group_id = 电池运行组；跟踪判定 v2_6/v2_unlock 在跟踪期末写入同表。
- **forward_track_meta**：跟踪进度与 status。
- **panel_state**（新表，单行，派生缓存；由判定与跟踪状态按 §7.2 规则确定性生成，应用启动/判定更新时刷新）：

| 字段 | 取值 | 来源 |
|---|---|---|
| position_mode | research / baseline_reference / advice | §7.2 规则 |
| executable_layer | candidate / b2_fallback | 电池与跟踪结果 |
| battery_status | not_run / passed / failed | v2_battery_passed 行（无行=not_run） |
| forward_status | not_started / running / passed / failed / invalid | forward_track_meta.status |
| forward_months_done | 0–24 | forward_track_decision 计数 |
| source_group_id / source_campaign_id | | 判定与账本 |
| updated_at | | |

### 7.2 position_mode 派生规则（冻结）

| battery_status | forward_status | position_mode | executable_layer | 面板形态 |
|---|---|---|---|---|
| not_run | not_started | **research** | candidate（未验证） | 研究模式：宏观仪表盘为主；可执行候选仅展示定义并标注「研究候选，未验证」；B2 作静态参考曲线；**无任何仓位建议** |
| failed | —（不启动） | **baseline_reference** | b2_fallback | 仪表盘 + 「固定五成基线参考」（纯 B2，无叠加）+ 电池失败摘要；标注「基线参考，非最优策略声明」；无建议 |
| passed | not_started / running | **baseline_reference** | candidate | 仪表盘 + 「基线参考」（候选：50% 或 40%）+ **跟踪进度 x/24** + 电池通过摘要；无建议 |
| passed | passed | **advice** | candidate | 仪表盘 + 「建议仓位」= 候选当前持有权重（50%/40%，单点+叠加状态）+ 跟踪证据 + 永久免责声明；综合分仍研究 |
| passed | failed / invalid | **baseline_reference** | b2_fallback | 仪表盘 + 纯 B2 基线参考 + 跟踪失败/无效摘要；无建议 |

### 7.3 展示约定

- 任何模式下，宏观综合分/档位/温度标签都是研究展示，**不映射仓位**；刻度尺与仓位轨迹沿用 design-spec 无仓位模式。
- 可执行层用简单仪表（单点 50% 或 40% + 叠加状态灯），不用五档刻度尺。
- 验证状态区：v2 电池逐条（①–⑤）+ 跟踪进度条 + 解锁条件文案；判定数值读 backtest_judgement.detail。
- v1 的 position_mode 旧值（按 v1 综合分出仓位的模式）在 v2 下**永不取值**；design-spec 双模式映射更新为 research / baseline_reference / advice 三态。
- 决策日志常驻「研究记录，非执行建议」；advice 模式下可执行层的调仓记录单独标注「纸面跟踪/基线建议」。

## 8. 电池运行计划（供开发照单实施，只样本内）

### 8.1 命令约定

- 主电池：`npm run phase2 -- backtest --sample=in --v2`
  运行组 `bt-v2-in-<compact时间戳>`；内容：主段候选+B1/B2/B3、扩展段候选+B1/B2（只报告）、10 项敏感性（各配同窗 B2）、bootstrap（§4.3）、判定①–⑤与 v2_battery_passed 落 backtest_judgement。
- 换标的：`npm run phase2 -- backtest --sample=in --v2 --ts=510050.SH`、`--ts=510880.SH`（各自主段候选+B1/B2；结果汇总进主组 v2_5）。
- 报告文件：`data/phase2/backtest-report-v2-in-sample[-<ts>].md` 与同名 `.json`（每标的一份，不互相覆盖）。
- 落库：backtest_run（spec_version=factor-spec-v2，is_in_sample=1）、backtest_result（指标+月度/年度，storeSeries 同 v1）、backtest_judgement。
- 跟踪期：应用内定时任务（§5.2），非 CLI；可提供 `forward-track --status` 查询命令（开发自定）。
- **禁止**：`--v2` 与 `--sample=out|formal` 同用；任何 v2 可执行层运行 end 日晚于 20231229。

### 8.2 实施范围（开发）

1. 引擎：候选权重调度（§2.1 sleeve 漂移+月末恢复+叠加 k−2）、10 项敏感性定义、bootstrap（mulberry32 种子 20261221）、v2 判定推导与落库。
2. 账本：forward_track_meta/daily/decision 三表 + 月度定时任务 + 缺日告警。
3. 面板状态：panel_state 表 + §7.2 派生规则 + IPC 暴露给渲染层。
4. 研究层不动（factor_spec/factor_value/signal_log 沿用 v1 口径）。
5. 测试基线：新增候选权重时序（k−2、首日、月末恢复、叠加切换成本）、敏感性逐项、bootstrap 确定性（同种子同输出）、判定推导、panel_state 派生、账本只追加与缺日处理用例；既有 58+41+24 项保持全绿。

### 8.3 验收流程

1. 开发实施完成 → 测试基线全绿 → 主管签核（记 implementation_signoff_at，跟踪期起点由此确定）。
2. 开发跑电池（§8.1）→ 结果报主管 → **策略师核实判定推导与数值**（读 backtest_judgement/result，抽查重建）→ 在事项上写核实结论。
3. 通过 → panel_state 按 §7.2 进入 baseline_reference+跟踪；不通过 → 自动退回纯 B2，策略师核实退回正确。**无裁量环节。**
4. 跟踪期 24 个月末同流程评估解锁。

## 9. 相对 v1 的变更清单

| 项 | v1 | v2 |
|---|---|---|
| 仓位来源 | 综合分→Z→五档→15/35/50/70/90% | 固定五成 sleeve + MA200 叠加×0.8（候选）；宏观退出仓位路径 |
| 因子 | 六因子打分进仓位 | 六因子定义不变，仅研究展示（spec_version 仍 v1） |
| 社融 | 增量判定保留 | 保留（仪表盘主显示 inc6） |
| 风控叠加 | 压在档位仓位上 | 压在固定 sleeve 上（参数不变：200/0.98/≥MA/0.8） |
| 验证 | 五条判定 + 一次性样本外 | 六条电池（含 bootstrap、换标的）+ 24 个月向前跟踪；样本外 2024–2026 已消耗禁用 |
| 面板 | research / position 双态 | research / baseline_reference / advice 三态（§7.2） |
| 失败处置 | 回规格修订 | 明文退回纯 B2，禁止调参凑；再试走 v3 |

## 10. 修订记录

### 初版冻结（2026-12-21）

- 依主人裁决（路线 A + 24 个月）冻结。电池与跟踪规则自首次运行起不可改（§4、§5 预登记）。
- 更正 v2-proposal.md §6 的敏感性计数（9→10），清单内容未变，发生在任何运行之前。
- 探索性 bootstrap 已显示候选在判定④边缘不满足（年化差 CI 下界 −1.06pp vs 阈值 −1.0pp），如实披露（§1）；阈值不放宽。
- 本文只新建，不改代码、不改 factor-spec-v1.md。实施与电池运行由开发按 §8 执行，策略师核实。