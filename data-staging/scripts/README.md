# scripts：data-staging 的采集与生成脚本

这些脚本生成了 `data-staging/` 下的全部数据文件。它们是备料用的一次性脚本，写法偏直白，供开发评估是否复用到日常抓取。
脚本只读外部来源：Tushare 接口、央行官网、`data/macro.db`（只读并加 `immutable=1`）。它们不写数据库，不改项目里的任何文件。

## 运行环境

- Python 3.13，唯一的第三方依赖是 `requests`。
- 环境变量 `TUSHARE_TOKEN`（脚本只读取，不打印，不落盘）。
- `common.py` 里的 `DB_URI` 指向 `data/macro.db`，换机器要改。

## 脚本与顺序

| 顺序 | 脚本 | 用途 | 调用方式 | 耗时 |
| --- | --- | --- | --- | --- |
| 1 | `fetch_tushare.py` | 拉取 Tushare：`sf_month`（社融）、`cn_gdp`（名义 GDP）、`cn_schedule`（统计局当年日程），原样存成 JSON | `python fetch_tushare.py <work>` | 几秒 |
| 2 | `pbc_crawl_list.py` | 抓央行官网新闻栏目列表，得到每篇报告的标题、日期、网址 | `python pbc_crawl_list.py <work> [最大页数]` | 全站 415 页约 3 分钟 |
| 3 | `pbc_crawl_articles.py` | 按第 2 步的结果抓统计报告文章页，取出正文段落和发布日（不保存 HTML） | `python pbc_crawl_articles.py <work>` | 488 篇约 4 分钟 |
| 4 | `build_afre.py` | 生成社融历史：总表、央行报告抽取值、流量近似、GDP、与库内核对明细 | `python build_afre.py <work> <out>` | 几秒 |
| 5 | `build_calendar.py` | 生成发布日历：央行、统计局 2026、名义日、合并视图 | `python build_calendar.py <work> <out>` | 几秒 |
| 6 | `build_manifest.py` | 写 `manifest.json`（行数、大小、SHA-256、来源信息） | `python build_manifest.py <work> <out>` | 1 秒 |

`<work>` 是中间目录（Tushare 的 JSON、央行抓取结果），`<out>` 是输出目录（本次就是 `data-staging/`）。
被第 4、5 步引用的三个模块：`common.py`（读 Tushare JSON、只读打开数据库、写 CSV）、`rules.py`（A1 名义日规则和日期小工具）、`pbc_parse.py`（报告标题分类和首段数值抽取）。

一次完整重跑：

```
set TUSHARE_TOKEN=...
python -B fetch_tushare.py       <work>
python -B pbc_crawl_list.py      <work> 415
python -B pbc_crawl_articles.py  <work>
python -B build_afre.py          <work> data-staging
python -B build_calendar.py      <work> data-staging
python -B build_manifest.py      <work> data-staging
```

加 `-B` 是为了不在 `scripts/` 下生成 `__pycache__`。

## 日常维护时怎么用

- 增量更新不需要全量重跑。央行列表只抓前几页就能拿到新报告（`pbc_crawl_list.py <work> 3`），再跑第 3 步抓新文章；但第 4、5 步是全量重建，需要完整的 `<work>/pbc_news.json` 和 `pbc_articles.json`，增量结果要先并进去。
- `cn_schedule` 只保留当年日程，每年 1 月初要重新抓，而且要留存，不要覆盖删除。
- `fetch_tushare.py` 里的截止期别（`202612`、`2026Q4`）是这次写死的，日常使用要改成当前期。
- 请求间隔 0.35 秒，失败按 3 秒起翻倍退避，最多重试 5 次。央行站点必须走 https，并按 UTF-8 解码。

## 解析央行报告的注意点

- 报告标题有月度、一季度、上半年、前三季度、年度五种写法，社融报告还有 2011 至 2015 年的旧式标题和带「月末」的写法，`pbc_parse.period_of` 都已覆盖。
- 从 2025 年三季度报告起，社融并入金融统计数据报告，没有单独的社融报告了。
- 首段的写法有多种：只给当月值、只给累计值、两者都给、或「分别比上月和上年同期多…和…」。当月值没有直接给出时，用年内累计逐月相减补，只能跨一个月。
- 文章页的 `PubDate` 是发布日。`createDate` 和旧网址里的时间戳是网站迁移或页面重建的时间，不是发布时间。
