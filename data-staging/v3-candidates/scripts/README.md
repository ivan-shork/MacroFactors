# scripts：v3 候选第 7 因子小样备料脚本

这些脚本生成了 `data-staging/v3-candidates/` 下的全部数据文件。属于一次性的备料脚本，写法直白，供开发评估是否复用进日常抓取。
全部只读外部来源：Tushare 接口、中国货币网（chinamoney）、央行官网、akshare 免费源、`data/macro.db`（只读 `mode=ro&immutable=1`）。不写数据库，不改项目文件。

## 运行环境

- Python 3.13；依赖 `requests`、`akshare==1.18.56`、`pandas==3.0.2`（akshare 只用于 `fetch_akshare.py`，版本漂移会影响解析）。
- 环境变量 `TUSHARE_TOKEN`（脚本只读、不打印、不落盘）。
- `ts_fetch.py` 与 `ts_early_monthly.py` 里的 `DB_URI` 指向 `D:/workspace/avensProject/MacroFactors/data/macro.db`（只用于 SSE 交易日历），换机器要改。
- 建议加 `-B` 运行，避免在本目录生成 `__pycache__`。

## 脚本一览（按运行顺序）

| 顺序 | 脚本 | 用途 | 调用 | 耗时（本次实测） |
| --- | --- | --- | --- | --- |
| 1 | `ts_fetch.py <work> meta` | Tushare：`shibor`（2006-10 起，2000 行/次须分段）、`fx_midrate`（CNYUSD，元/100 美元，3000 行/次分段）、`fx_daily`（USDCNH.FXCM，1000 行/次按年）、`repo_daily`（GC001/GC007/R-001/R-007，按年）、`index_weight`（000300.SH 2023-12 至 2026-11） | `python -B ts_fetch.py <work> meta` | 约 1.5 分钟 |
| 2 | `ts_fetch.py <work> daily` | Tushare `daily_basic` 逐交易日 2024-01 至 2026-12（720 日，单次返回全 A，过滤到 000300 成分并集 363 只），存 `<work>/daily_basic/<date>.json` | `python -B ts_fetch.py <work> daily` | 约 5.5 分钟（0 限流） |
| 3 | `ts_early_monthly.py <work>` | `index_weight` 2010–2023（每年 3600 行）+ 每月末交易日 `daily_basic`（168 个月）→ `<work>/daily_basic_monthly/` | `python -B ts_early_monthly.py <work>` | 约 2.5 分钟 |
| 4 | `fetch_akshare.py <work>` | akshare：`currency_boc_safe`（SAFE 中间价 8113 行）、`stock_zh_index_value_csindex('000300')`（官方近 20 日）、`stock_a_gxl_lg`（乐咕 3 个市场）、以及 `forex_hist_em`（记录失败）与 `repo_rate_query` 探测 | `python -B fetch_akshare.py <work>` | 约 10 秒 |
| 5 | `cm_fetch.py <work>` | 中国货币网：回购定盘利率 `FrrHis`（1996–2026 按年分段，每次 ≤1 年）、人民币汇率指数 `RmbIdxHis`（近 1 年）、5 个静态 csv（frr/fdr/prr/orr/iblr-chrt） | `python -B cm_fetch.py <work>` | 约 30 秒 |
| 6 | `omo_list.py <work> [stop_before]` | 央行「公开市场业务交易公告」列表（194 页、3869 条，2004-01 起），20 条/页 | `python -B omo_list.py <work> 2012-12-01` | 约 1 分钟 |
| 7 | `omo_articles.py <work> --from 2012-11-01` | 抓公告正文并解析「逆回购操作情况」表：期限、利率、量；含 `--test` 每月抽一篇看解析 | `python -B omo_articles.py <work> --from 2012-11-01` | 约 22 分钟（3036 篇，0.35 秒间隔） |
| 8 | `omo_refetch.py <work>` | 找出首次提取被内嵌 `<div>` 截断的公告（逆回购文字但无解析行），用配对 `<div>` 提取重抓并回写 | `python -B omo_refetch.py <work>` | 35 篇约 20 秒 |
| 9 | `build_fx.py <work> <out>` | 写 `usdcny_sample.csv`、`usdcny_mid_long_history.csv`、`cfets_rmb_index_sample.csv`、`usdcnh_fxcm_raw.csv` | `python -B build_fx.py <work> <out>` | 1 秒 |
| 10 | `build_rates.py <work> <out>` | 写 `repo_fixing_long_history.csv`、`shibor_long_history.csv`、`omo_operations_parsed_2012_2026.csv`、`omo_policy_rate_changes_2012_2026.csv`、`omo_7d_policy_rate_long.csv`、`dr007_r007_sample.csv`、`exchange_repo_sample.csv` | `python -B build_rates.py <work> <out>` | 1 秒 |
| 11 | `build_dv_out.py <work> <out>` | 重建沪深 300 股息率：写 `csi300_dividend_yield_sample.csv`、`csi300_dividend_yield_monthly_2010_2026.csv`、`csi300_official_valuation_latest20.csv`、`market_dividend_yield_lg_sample.csv` | `python -B build_dv_out.py <work> <out>` | 数秒 |
| 12 | `build_manifest.py <work> <out>` | 写 `manifest.json`：全部文件的行数、字节、SHA-256，以及各来源抓取时间、请求次数、分页说明 | `python -B build_manifest.py <work> <out>` | 1 秒 |

本次实际执行的完整命令见上一级 `README.md` 第 6 节。`<work>` 用项目外的临时目录（本次用后已删除）。

## 给日常抓取的复用要点

- **央行列表**：增量只需抓前 2–3 页；但 `build_rates.py` 是全量重建，需保留 `<work>/omo_articles.json` 并合并新公告。列表里的文章网址后缀 `<id>` 前 14 位就是公告发布时间（YYYYMMDDHHMMSS，仅 2025 年后的文章带）。
- **央行文章正文提取**：必须用配对 `<div>`（`omo_articles.body_text`）；`zoom1` div 内常有 `<div style="clear: both"></div>`，按首个 `</div>` 截取会切断后一张表（MLF+逆回购同日的公告正是这样丢了数据）。
- **百分比文字**：去掉全部空白后再用正则（表格单元格在 HTML 里被拆成 `1. 25 %`、`2470 亿元`）。
- **Tushare**：单次上限 shibor 2000 / fx_midrate 3000 / fx_daily 1000 / repo_daily 2000 / daily_basic 6000；遇 `频率|超限|最多访问` 退避 65 秒重试。`fx_midrate` 的币对是 `CNYUSD`，原值单位元/100 美元。
- **中国货币网**：`FrrHis` 区间 ≤1 年（更长返回空并提示「只提供一年历史数据查询及下载」）；必须用 POST + `params`；`RmbIdxHis` 同样只给近 1 年。`repo_rate_hist`（akshare）的日期参数是 YYYYMMDD，传带横线格式会把查询搞错。
- **akshare**：`stock_a_gxl_lg` 的 `get_cookie_csrf` 需要先请求页面拿 cookie；`forex_hist_em` 在本机被东财断开（ConnectionError），不要作为依赖。
- 脚本里 Tushare 的截止日写死到 2026-12-31 左右（如 `end_date='20261231'`），日常使用改成当前日期即可。
