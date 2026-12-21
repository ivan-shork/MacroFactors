# -*- coding: utf-8 -*-
"""免费源抓取脚本的回归测试（不联网：全部用 tests/fixtures 下的留档样本）。

运行：npm run test:python（即 python -m unittest discover -s tests/python）

fixtures 说明：
- pbc/       央行社融年度表附件原文件：2019（xls，10 月被写成 2019.1）、2020 增量表（xls，首行无「月份」表头）、
             2025 与 2026（xlsx）。期望值取自库内已核对的数据。
- nbs/       统计局利润文章页的标题区 + 数据表（6 列版式）；页内发布时间 2026/11/27 09:30。
- pbc_news/  央行新闻列表第 1 页的条目（含一条应被忽略的导航链接）。
"""
import io
import os
import re
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts", "python"))

import free_sources as fs  # noqa: E402

FIX = os.path.join(ROOT, "tests", "fixtures", "python")


def pbc_path(name):
    return os.path.join(FIX, "pbc", name)


def load_pbc(name):
    with open(pbc_path(name), "rb") as f:
        return fs.read_excel_bytes(f.read(), name)


def stock_table(name):
    year = int(name[:4])
    order, items = fs.parse_pbc_stock_table(load_pbc(name), year)
    # 表里预先排好的空列（如 2026-12 尚无数据）不算一期
    return order, {label: {p: (s, r) for (p, s, r) in vals if s is not None or r is not None} for label, vals in items.items()}


def flow_table(name):
    year = int(name[:4])
    rows = fs.parse_pbc_flow_table(load_pbc(name), year)
    out = {}
    for r in rows:
        out.setdefault(r["period"], {})[r["item"]] = r["value"]
    return rows, out


TOTAL_STOCK = "社会融资规模存量"
TOTAL_FLOW = "社会融资规模增量"


class TestMonthLabels(unittest.TestCase):
    def test_strictly_increasing_kept(self):
        self.assertEqual(fs._month_labels([1, 2, 3, 12]), ["01", "02", "03", "12"])
        self.assertEqual(fs._month_labels([1, 2, 3, 11, 12]), ["01", "02", "03", "11", "12"])

    def test_october_written_as_january_maps_by_position(self):
        # 央行 Excel 里 10 月常被写成 YYYY.1，与 1 月重复：按出现顺序映射为 1..12
        self.assertEqual(fs._month_labels([1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 11, 12]), ["%02d" % i for i in range(1, 13)])

    def test_partial_year(self):
        self.assertEqual(fs._month_labels([1, 2, 3, 1, 4]), ["01", "02", "03", "04", "05"])


class TestPbcStockTable(unittest.TestCase):
    def test_2026_xlsx(self):
        order, items = stock_table("2026_stock_2026121418365525012.xlsx")
        self.assertEqual(len(order), 11)
        total = items[TOTAL_STOCK]
        self.assertEqual(sorted(total), ["2026-%02d" % m for m in range(1, 12)])
        self.assertAlmostEqual(total["2026-11"][0], 470.67, places=2)
        self.assertAlmostEqual(total["2026-11"][1], 7.0, places=2)

    def test_2019_xls_has_all_twelve_months_including_october(self):
        # 回归：旧解析把 2019.1（10 月）当成 1 月，导致 2019-10 整月缺失
        order, items = stock_table("2019_stock_2025110511314352412.xls")
        self.assertEqual(len(order), 11)
        total = items[TOTAL_STOCK]
        self.assertEqual(sorted(total), ["2019-%02d" % m for m in range(1, 13)])
        self.assertAlmostEqual(total["2019-01"][0], 231.55, places=2)
        self.assertAlmostEqual(total["2019-10"][0], 247.42, places=2)

    def test_2025_xlsx(self):
        _order, items = stock_table("2025_stock_2026021616264071771.xlsx")
        self.assertAlmostEqual(items[TOTAL_STOCK]["2025-12"][0], 442.12, places=2)
        self.assertAlmostEqual(items[TOTAL_STOCK]["2025-12"][1], 8.3, places=2)


class TestPbcFlowTable(unittest.TestCase):
    def test_2019_xls_takes_only_the_first_contiguous_block(self):
        # 同页附有「2017 年以来调整后数据表」「占比表」，只取首个连续数据块
        rows, by_period = flow_table("2019_flow_2025110511302316239.xls")
        self.assertEqual(sorted(by_period), ["2019-%02d" % m for m in range(1, 13)])
        self.assertAlmostEqual(by_period["2019-01"][TOTAL_FLOW], 46791.0, places=1)
        self.assertAlmostEqual(by_period["2019-10"][TOTAL_FLOW], 8680.0, places=1)
        self.assertTrue(all(r["unit"] == "亿元" for r in rows))

    def test_2020_xls_without_month_header(self):
        # 首列没有「月份」表头：以含「社会融资规模增量」的行为表头
        _rows, by_period = flow_table("2020_flow_2025110510115085998.xls")
        self.assertEqual(sorted(by_period), ["2020-%02d" % m for m in range(1, 13)])
        self.assertAlmostEqual(by_period["2020-12"][TOTAL_FLOW], 16476.0, places=1)

    def test_2026_xlsx(self):
        rows, by_period = flow_table("2026_flow_2026121418364091718.xlsx")
        self.assertEqual(sorted(by_period), ["2026-%02d" % m for m in range(1, 12)])
        self.assertAlmostEqual(by_period["2026-11"][TOTAL_FLOW], 15998.0, places=1)
        self.assertEqual(len({r["item"] for r in rows}), 11)

    def test_2025_xlsx(self):
        _rows, by_period = flow_table("2025_flow_2026021418235592487.xlsx")
        self.assertAlmostEqual(by_period["2025-12"][TOTAL_FLOW], 22132.0, places=1)


class TestPbcResidual(unittest.TestCase):
    """存量 − 上期存量 ≈ 本期增量 / 10000：月份标签错位时残差会变成数万亿。"""

    PAIRS = [
        ("2019_stock_2025110511314352412.xls", "2019_flow_2025110511302316239.xls", "2019"),
        ("2026_stock_2026121418365525012.xlsx", "2026_flow_2026121418364091718.xlsx", "2026"),
    ]

    def test_residual_is_small(self):
        for stock_name, flow_name, year in self.PAIRS:
            _order, items = stock_table(stock_name)
            _rows, flow = flow_table(flow_name)
            total = {p: v[0] for p, v in items[TOTAL_STOCK].items()}
            periods = sorted(total)
            for prev, cur in zip(periods, periods[1:]):
                residual = total[cur] - total[prev] - flow[cur][TOTAL_FLOW] / 10000
                tol = max(1.0 if cur.endswith("-01") else 0.5, total[cur] * (0.005 if cur.endswith("-01") else 0.002))
                self.assertLessEqual(abs(residual), tol, f"{cur}: 残差 {residual:.4f} 万亿")
                self.assertTrue(cur.startswith(year))


class TestPbcCalendar(unittest.TestCase):
    def test_period_of(self):
        f = fs.pbc_period_of
        self.assertEqual(f("2026年11月金融统计数据报告"), ("pbc_money", "2026-11"))
        self.assertEqual(f("2025年前三季度金融统计数据报告"), ("pbc_money", "2025-09"))
        self.assertEqual(f("2026年上半年金融统计数据报告"), ("pbc_money", "2026-06"))
        self.assertEqual(f("2026年一季度金融统计数据报告"), ("pbc_money", "2026-03"))
        self.assertEqual(f("2025年金融统计数据报告"), ("pbc_money", "2025-12"))
        self.assertEqual(f("2025年8月社会融资规模存量统计数据报告"), ("pbc_afre_stock", "2025-08"))
        self.assertEqual(f("2025年8月末社会融资规模存量统计数据报告"), ("pbc_afre_stock", "2025-08"))
        self.assertEqual(f("2019年社会融资规模存量统计数据报告"), ("pbc_afre_stock", "2019-12"))
        self.assertEqual(f("2025年8月社会融资规模增量统计数据报告"), ("pbc_afre_flow", "2025-08"))
        self.assertEqual(f("2014年11月社会融资规模统计数据报告"), ("pbc_afre_generic", "2014-11"))
        self.assertIsNone(f("中国人民银行公告〔2026〕第32号"))
        self.assertIsNone(f(""))

    def test_afre_merges_into_money_report_from_2025_09(self):
        rows = fs.calendar_rows_for("2025年前三季度金融统计数据报告", "u", "2025-10-15")
        self.assertEqual(sorted(r["series"] for r in rows), ["pbc_afre_flow", "pbc_afre_stock", "pbc_money"])
        self.assertTrue(all(r["period"] == "2025-09" and r["publish_date"] == "20251015" for r in rows))
        rows = fs.calendar_rows_for("2025年8月金融统计数据报告", "u", "2025-09-12")
        self.assertEqual([r["series"] for r in rows], ["pbc_money"])

    def test_generic_report_gives_flow_and_quarter_end_stock(self):
        self.assertEqual([r["series"] for r in fs.calendar_rows_for("2014年11月社会融资规模统计数据报告", "u", "2014-12-12")], ["pbc_afre_flow"])
        self.assertEqual(
            sorted(r["series"] for r in fs.calendar_rows_for("2015年6月社会融资规模统计数据报告", "u", "2015-07-14")),
            ["pbc_afre_flow", "pbc_afre_stock"],
        )

    def test_parse_news_list_page(self):
        with io.open(os.path.join(FIX, "pbc_news", "list_page1.html"), encoding="utf-8") as f:
            html = f.read()
        items = fs.parse_pbc_news_page(html)
        # 导航链接（href 不是文章路径、没有 istitle）不算条目
        self.assertEqual(len(items), 14)
        titles = [t for _d, t, _u in items]
        self.assertIn("2026年11月金融统计数据报告", titles)
        hit = [x for x in items if x[1] == "2026年11月金融统计数据报告"][0]
        self.assertEqual(hit[0], "2026-12-14")
        self.assertTrue(hit[2].endswith("/2026121415432414320/index.html"))
        self.assertTrue(all(d <= items[i - 1][0] for i, d in enumerate([x[0] for x in items]) if i > 0))


class TestNbsProfit(unittest.TestCase):
    ITEM = {"url": "https://www.stats.gov.cn/sj/zxfb/202611/t20261127_1965949.html", "title": "t", "publish_date": "20261127", "period": "2026-10"}

    def fixture(self):
        with io.open(os.path.join(FIX, "nbs", "profit_6col.html"), encoding="utf-8") as f:
            return f.read()

    def test_page_publish_time(self):
        html = self.fixture()
        self.assertEqual(fs.parse_nbs_page_date(html), ("20261127", "09:30"))
        self.assertEqual(fs.parse_nbs_page_date("<html><div class='detail-title-des'><h2><p>2023/01/31 09:30</p>"), ("20230131", "09:30"))
        self.assertEqual(fs.parse_nbs_page_date("<html>no date here</html>"), (None, None))

    def test_parse_six_column_table(self):
        row = fs.parse_profit_article(self.fixture(), dict(self.ITEM))
        self.assertIsNotNone(row)
        self.assertEqual(row["publish_date"], "20261127")
        self.assertEqual(row["publish_time"], "09:30")
        self.assertEqual(row["url_date"], "20261127")
        self.assertAlmostEqual(row["profit_ytd"], 67373.6, places=1)
        self.assertAlmostEqual(row["profit_yoy"], 16.0, places=2)
        self.assertAlmostEqual(row["revenue_ytd"], 1184144.8, places=1)
        self.assertAlmostEqual(row["revenue_yoy"], 6.7, places=2)
        self.assertAlmostEqual(row["cost_ytd"], 1007200.3, places=1)
        self.assertAlmostEqual(row["cost_yoy"], 6.2, places=2)

    def test_parse_four_column_table(self):
        html = """<html><head><title>2022年全国规模以上工业企业利润下降4.0% - 国家统计局</title></head><body>
        <div class="detail-title"><h1>2022年全国规模以上工业企业利润下降4.0%</h1>
        <div class="detail-title-des"><h2><p>2023/01/31 09:30</p></div></div></div>
        <table><tr><td>指标</td><td>营业收入（亿元）</td><td>同比增长（%）</td><td>利润总额（亿元）</td><td>同比增长（%）</td></tr>
        <tr><td>总计</td><td>137.91</td><td>5.9</td><td>84038.5</td><td>-4.0</td></tr>
        <tr><td>其中：采矿业</td><td>6</td><td>1</td><td>7</td><td>2</td></tr></table></body></html>"""
        row = fs.parse_profit_article(html, {"url": "u", "title": "t", "publish_date": "20230203", "period": "2022-12"})
        self.assertAlmostEqual(row["profit_yoy"], -4.0, places=2)
        self.assertAlmostEqual(row["profit_ytd"], 84038.5, places=1)
        self.assertIsNone(row["cost_ytd"])
        # URL 日期是站点迁移日 2023-02-03，页内发布时间才是真实的 2023-01-31
        self.assertEqual(row["url_date"], "20230203")
        self.assertEqual(row["publish_date"], "20230131")

    def test_title_from_page_for_backfill_articles(self):
        # 补抓队列点名的文章不带期别：从文章页标题里取
        mt = fs.NBS_PAGE_TITLE_RE.search(self.fixture())
        self.assertIsNotNone(mt)
        title = fs.clean_text(re.sub(r"<[^>]+>", "", mt.group(1)))
        self.assertEqual(fs._nbs_period_of_title(title), "2026-10")

    def test_challenge_or_wrong_page_returns_none(self):
        self.assertIsNone(fs.parse_profit_article("<html><noscript>Please enable JavaScript and refresh</noscript></html>", dict(self.ITEM)))

    def test_period_from_title(self):
        self.assertEqual(fs._nbs_period_of_title("2026年1—10月份全国规模以上工业企业利润增长16.0%"), "2026-10")
        self.assertEqual(fs._nbs_period_of_title("2022年全国规模以上工业企业利润下降4.0%"), "2022-12")
        self.assertIsNone(fs._nbs_period_of_title("别的文章"))


class TestGuards(unittest.TestCase):
    def test_check_akshare_version_and_columns(self):
        df = __import__("pandas").DataFrame({"a": [1], "b": [2]})
        fs.check_akshare()  # 本机已安装锁定版本
        fs.check_akshare(["a", "b"], df)
        with self.assertRaisesRegex(RuntimeError, "缺少"):
            fs.check_akshare(["a", "c"], df)
        # 版本与锁定值不一致：直接报错，不让变动后的上游接口静默入库
        with mock.patch.object(fs.importlib.metadata, "version", return_value="1.99.0"):
            with self.assertRaisesRegex(RuntimeError, "akshare 版本为 1.99.0"):
                fs.check_akshare()

    def test_pbc_attachment_host_allowlist(self):
        self.assertTrue(fs._pbc_allowed("https://www.pbc.gov.cn/diaochatongjisi/x/attachDir/2026/a.xlsx"))
        self.assertTrue(fs._pbc_allowed("https://pbc.gov.cn/a.xls"))
        self.assertFalse(fs._pbc_allowed("http://www.pbc.gov.cn/a.xls"))
        self.assertFalse(fs._pbc_allowed("https://evil.com/a.xls"))
        self.assertFalse(fs._pbc_allowed("https://evilpbc.gov.cn/a.xls"))
        self.assertFalse(fs._pbc_allowed("https://pbc.gov.cn.evil.com/a.xls"))

    def test_values_and_challenge_page(self):
        self.assertEqual(fs.to_float("1,234.5"), 1234.5)
        self.assertIsNone(fs.to_float("--"))
        self.assertIsNone(fs.to_float("nan"))
        self.assertTrue(fs.is_challenge_page("<html><noscript>Please enable JavaScript</noscript></html>"))
        self.assertFalse(fs.is_challenge_page("<html><title>ok</title>正文</html>"))
        self.assertTrue(fs.is_challenge_page(""))
        self.assertEqual(fs.compact("2026-01-15"), "20260115")


if __name__ == "__main__":
    unittest.main()
