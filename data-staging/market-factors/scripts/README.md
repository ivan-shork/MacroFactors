# scripts：data-staging/market-factors 的采集与生成脚本

这些脚本生成 `data-staging/market-factors/` 下的全部数据文件。只读外部来源（Tushare Pro、akshare 的中证指数官网估值、`data/macro.db` 只读 `mode=ro&immutable=1`）。不改项目代码，不写数据库。

## 环境

- Python 3.13；依赖 `requests`、`pandas`、`xlrd`/`openpyxl`（pandas 读 xls/xlsx 自动）；`akshare==1.18.56`（仅 `fetch_akshare_csindex.py` 用）。
- 环境变量 `TUSHARE_TOKEN`（脚本只读取，不打印，不落盘）。
- `<work>` 为项目外临时目录（本次用后已删除）；`<out>` 即 `data-staging/market-factors/`。

## 脚本与顺序

| 顺序 | 脚本 | 用途 | 调用 | 本次实测 |
| --- | --- | --- | --- | --- |
| 1 | `fetch_ts_index.py` | Tushare `index_daily` 6 个指数全历史 + `index_dailybasic` 10 个指数全历史（单次 3000 行上限，按 `end_date` 逐段回溯） | `python -B fetch_ts_index.py <work>` | 26 次请求，0 限流；`index_daily` 单次返回最多 8793 行（000001.SH），`index_dailybasic` 每指数 1–2 次，共约 10 秒 |
| 2 | `fetch_ts_index_basic.py` | Tushare `index_basic` 12 个指数代码的名称、基期日、基期点位、上市日、发布机构 | `python -B fetch_ts_index_basic.py <work>` | 12 次请求，约 5 秒 |
| 3 | `fetch_akshare_csindex.py` | 中证指数公司官网 000906（中证 800）最近约 20 个交易日官方估值（市盈率 1/2、股息率 1/2），经 akshare `stock_zh_index_value_csindex` 读官网 `000906indicator.xls` | `python -B fetch_akshare_csindex.py <work>` | 20 行，1 秒 |
| 4 | `fetch_daily_info_fix.py` | Tushare 实时 `daily_info(trade_date='20250731')`，补库内缺的 `SH_A` 一行（以及其他 11 个 ts_code 原始行留档） | `python -B fetch_daily_info_fix.py <work>` | 12 行，1 秒 |
| 5 | `build_market_factors.py` | 读 `work/ts_index_all.json`、`ts_index_basic.json`、`ak_csindex_000906.csv`、`ts_daily_info_20250731.json` 和库内 `raw_daily_info`、`raw_index_daily`、`raw_index_dailybasic`、`raw_trade_cal`，生成全部 CSV（见主 README §4） | `python -B build_market_factors.py <work> <out>` | 约 10 秒 |
| 6 | `build_manifest.py` | 写 `manifest.json`：文件行数/字节/SHA-256 + 来源元数据（抓取时间、行数、接口） | `python -B build_manifest.py <work> <out>` | 1 秒 |

## 解析与口径要点

1. **`index_dailybasic` 单次最多 3000 行**：从 `20261231` 往回取，拿到返回的最早日期后把 `end_date` 设为前一日继续，直到某次返回 < 3000 行。000906.SH / 000906.CSI 返回 0 行（不支持），不报错。
2. **`index_daily` 单次返回不截断**（实测 000001.SH 一次返回 8793 行历史）；文档仍提醒可循环取。`index_daily.amount` 是**千元**，`vol` 是手；`index_dailybasic.total_mv/float_mv` 是**元**、`*_share` 是股；`daily_info.amount/total_mv/float_mv` 是**亿元**。
3. **基期行**：000905/000906/000985 的 2004-12-31、399006 的 2010-05-31 只有 close（1000），没有 `open/high/low/vol/amount`；真正完整日线自下一交易日（2005-01-04 / 2010-06-01）起。`000300` 的 2002-01-04..2004-12-31 有 `close/amount/vol`，但 `open/high/low` 为空（回溯段）。
4. **`raw_daily_info` 构造全A换手率**：`SH_A`（2019-07-22 前含全部沪市 A 股；之后不含科创板，需加 `SH_STAR`）+ `SZ_MARKET`（深市 A 股汇总）。实测 `SH_MARKET = SH_A + SH_B + SH_STAR` 与 `SZ_MARKET.com_count = SZ_MAIN + SZ_GEM (+ SZ_SME)` 在所有日期成立；但 **SZ 子板块的 total_mv/float_mv/amount 在 2020-05 及以前错乱**（如 2019-12-02 SZ_GEM total_mv 0.000562），2020-06-01 起才一致，所以只取 `SZ_MARKET` 汇总。不要用 `daily_info.tr`（分母年份间漂移，见主 README §5.1）。
5. **2025-07-31 的 `SH_A`**：库内该日只有 `SH_MARKET/SH_B/SH_STAR` 等，缺 `SH_A` 及三个 `SH_FUND*`；`fetch_daily_info_fix.py` 用实时接口取到 `SH_A`（amount 6647.07 亿, float_mv 474211.95 亿, total_mv 494835.35 亿, com_count 1693），且 `SH_MARKET = SH_A+SH_B+SH_STAR` 验证通过（差值在 0.01 亿内）。构造时以 `sh_a_source=live_tushare_daily_info_backfill` 标注，不改库。
6. **中证 800 估值推导**：`000906 = 000300 ∪ 000905`（成分不重叠、并集为中证 800），用 `index_dailybasic` 的 `total_mv` 与 `pe/pe_ttm/pb` 合成：`PE_800 = (mv300+mv500) / (mv300/pe300 + mv500/pe500)`；同法 TTM/PB。仅为推算（Tushare 社区统计口径），不冒充官方观测；中证官网 20 日 `市盈率1（总股本）` 作对照。
7. **`index_basic`** 用于确认基期日/上市日（如 000906 基期 2004-12-31、上市 2007-01-15；000985 基期 2004-12-31、上市 2011-08-02；000300 基期 2004-12-31、上市 2005-04-08；399006 基期 2010-05-31、上市 2010-06-01；000905 基期 2004-12-31、上市 2007-01-15）。
8. **长均线可行性**：主口径按「起始日 + N 年后的首个交易日」（日历周年），另附 250 交易日/年口径（1250/2500/5000 个交易日）的首次可得日；`tushare_full_data` 用 Tushare 最早可得日为起点，`post_launch_only` 用官方上市日为起点并剔除上市前回溯段。
9. 库只读连接串固定 `file:///...?mode=ro&immutable=1`（uri=True），不会在 data/ 下生成 `-shm/-wal`。
