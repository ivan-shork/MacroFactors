#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
免费数据源抓取辅助脚本（阶段一 + A 组加固）
由 `npm run sync` 通过 Electron-as-Node 调用：Python 只负责 HTTP/解析并输出 JSON，
入库、入库闸门、校验、日志、发布日解析全部由 TypeScript 侧统一完成（SQLite append-only）。

用法:
  python scripts/python/free_sources.py <source> [选项]

source:
  bond_china_yield       中债等收益率曲线（akshare bond_china_yield，按年分段）
                         [--since=YYYYMMDD] [--years=2010,2015] [--archive-dir=DIR]
  gy_zjz                 工业增加值同比（akshare macro_china_gyzjz）
  pbc_afre               社会融资规模存量/增量（中国人民银行官网年度统计表，2019 年至今）
  nbs_industrial_profit  工业企业利润（国家统计局官网「最新发布」文章表格）
                         [--since=YYYYMMDD] [--include-url=URL ...]
  pbc_release_calendar   央行发布列表：金融统计数据报告 / 社融报告的真实发布日
                         [--since=YYYYMMDD] [--floor=YYYYMMDD] [--max-pages=N]
  lpr                    LPR（akshare macro_china_lpr；Tushare shibor_lpr 的回退源）

约定:
  - stdout 最后一行输出单个 JSON 对象：{ok: true, ...} 或 {ok: false, error, traceback}；
  - 进度/告警日志写 stderr；
  - 日期一律 YYYYMMDD，月度期别 YYYY-MM；
  - 不读取、不打印任何 TUSHARE_TOKEN（子进程环境已剔除）；
  - 抓不到就诚实报错或记 warnings，绝不伪造数据。
"""
import hashlib
import importlib.metadata
import io
import json
import os
import re
import sys
import time
import traceback
from datetime import date, timedelta
from html import unescape

import pandas as pd
import requests
from bs4 import BeautifulSoup

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# requirements.txt 锁定的 akshare 版本：不一致时直接报错，避免上游接口变动造成静默错位
AKSHARE_PINNED = "1.18.56"


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def emit(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False), flush=True)


class NonRetryable(Exception):
    pass


# --------------------------------------------------------------------------- #
# 通用工具
# --------------------------------------------------------------------------- #
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def new_session() -> requests.Session:
    s = requests.Session()
    s.headers.update(
        {
            "User-Agent": UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
        }
    )
    return s


def http_get(session: requests.Session, url: str, timeout: int = 25, retries: int = 3, as_bytes: bool = True):
    last = None
    for attempt in range(1, retries + 1):
        try:
            r = session.get(url, timeout=timeout)
            if r.status_code == 200:
                return r.content if as_bytes else r.text
            err = RuntimeError(f"HTTP {r.status_code}")
            if 400 <= r.status_code < 500 and r.status_code != 429:
                raise NonRetryable(err)
            raise err
        except NonRetryable:
            raise
        except Exception as e:  # noqa: BLE001
            last = e
            if attempt < retries:
                time.sleep(1.0 * attempt)
    raise RuntimeError(f"GET {url} 失败（重试 {retries} 次）: {last}")


def decode_html(content: bytes) -> str:
    """央行与统计局页面均为 UTF-8；万一出现 GBK 字节再回退。"""
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return content.decode("gb18030", errors="ignore")


def http_get_text(session: requests.Session, url: str, timeout: int = 25, retries: int = 3) -> str:
    return decode_html(http_get(session, url, timeout, retries, True))


def to_float(v):
    if v is None:
        return None
    try:
        if isinstance(v, float) and pd.isna(v):
            return None
    except Exception:
        pass
    if isinstance(v, (int, float)):
        f = float(v)
        return f if pd.notna(f) else None
    s = str(v).strip().replace(",", "").replace("，", "")
    if s in ("", "-", "--", "—", "nan", "NaN", "None", "null"):
        return None
    try:
        f = float(s)
        return f if pd.notna(f) else None
    except ValueError:
        return None


def clean_label(v) -> str:
    if v is None:
        return ""
    try:
        if isinstance(v, float) and pd.isna(v):
            return ""
    except Exception:
        pass
    s = str(v)
    s = s.replace("\u00a0", " ").replace("\u3000", " ")
    s = re.sub(r"\s+", "", s)
    return s.strip()


def clean_text(v) -> str:
    return re.sub(r"\s+", " ", unescape(str(v or ""))).strip()


def is_challenge_page(html: str) -> bool:
    """识别国家统计局站点在请求过频时返回的 JS 反爬验证页（无标题/无正文，仅 <noscript> Please enable JavaScript）"""
    if not html:
        return True
    head = html[:2000]
    return ("Please enable JavaScript" in head) or ("enable JavaScript and refresh" in head)


def check_akshare(required_columns=None, df: pd.DataFrame = None):
    """锁定版本 + 每源结构校验：版本不符或返回列变化时立即报错（源站改版不能再静默入库）。"""
    try:
        ver = importlib.metadata.version("akshare")
    except Exception:  # noqa: BLE001
        ver = None
    if ver != AKSHARE_PINNED:
        raise RuntimeError(f"akshare 版本为 {ver}，与 requirements.txt 锁定的 {AKSHARE_PINNED} 不一致；请执行 pip install -r requirements.txt")
    if required_columns is not None and df is not None:
        missing = [c for c in required_columns if c not in df.columns]
        if missing:
            raise RuntimeError(f"akshare 返回的列与预期不符，缺少 {missing}（实际列：{list(df.columns)}）；源站可能已改版")


def sha256_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def compact(iso_date: str) -> str:
    return iso_date.replace("-", "")


# --------------------------------------------------------------------------- #
# 1) bond_china_yield —— 中债/中短期票据/商业银行债收益率曲线（akshare）
#    akshare 文档要求 start_date 与 end_date 跨度小于 1 年 → 按自然年分段抓取。
#    每个分块把源站返回的原始页面与解析后的表格存档并计算 SHA-256（源站改版时可对照）。
# --------------------------------------------------------------------------- #
BOND_START_YEAR = 2006  # 实测 2005 年无数据，2006-03-01 起有中债国债收益率曲线
BOND_COLUMNS = ["日期", "曲线名称", "3月", "6月", "1年", "3年", "5年", "7年", "10年", "30年"]


def fetch_bond_china_yield(since=None, years=None, archive_dir=None):
    import akshare as ak

    check_akshare()
    today = date.today()
    start_year = BOND_START_YEAR
    if since:
        try:
            y = int(since[:4])
            if y > start_year:
                start_year = y
        except Exception:
            pass
    # 上次失败的年份不在增量游标里：由补抓队列点名带回
    extra_years = set()
    for y in years or []:
        try:
            extra_years.add(int(y))
        except Exception:
            continue
    since_date = None
    if since:
        try:
            since_date = date(int(since[:4]), int(since[4:6]), int(since[6:8]))
        except Exception:
            since_date = None
    all_years = sorted(set(range(start_year, today.year + 1)) | {y for y in extra_years if y >= BOND_START_YEAR and y <= today.year})
    rows = []
    chunks = []
    failed_chunks = []
    warnings = []
    if archive_dir:
        os.makedirs(os.path.join(archive_dir, "bond_china_yield"), exist_ok=True)
    # akshare 内部用 requests.get 取源站页面：包一层把原始响应留档
    captured = {}
    orig_get = requests.get

    def _capture_get(*a, **kw):
        r = orig_get(*a, **kw)
        captured["content"] = r.content
        captured["url"] = r.url
        return r

    for y in all_years:
        cs = date(y, 1, 1)
        ce = date(y, 12, 31) if y < today.year else today
        if since_date and cs < since_date and y not in extra_years:
            cs = since_date
        if cs > ce:
            continue
        df = None
        last_err = None
        for attempt in range(1, 4):
            captured.clear()
            requests.get = _capture_get
            try:
                df = ak.bond_china_yield(start_date=cs.strftime("%Y%m%d"), end_date=ce.strftime("%Y%m%d"))
                check_akshare(BOND_COLUMNS, df)
                last_err = None
                break
            except Exception as e:  # noqa: BLE001
                last_err = e
                log(f"[bond_china_yield] {y} 第 {attempt} 次失败: {e}")
                time.sleep(1.5 * attempt)
            finally:
                requests.get = orig_get
        key = f"{y}_{cs.strftime('%Y%m%d')}_{ce.strftime('%Y%m%d')}"
        if df is None:
            failed_chunks.append({"year": y, "chunk_key": key, "start": cs.isoformat(), "end": ce.isoformat(), "error": str(last_err)})
            chunks.append({"year": y, "chunk_key": key, "rows": 0, "error": True})
            continue
        mapped = []
        for rec in df.to_dict("records"):
            d = str(rec.get("日期", ""))[:10]
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
                continue
            d8 = compact(d)
            if since_date and date.fromisoformat(d) < since_date and y not in extra_years:
                continue
            curve = str(rec.get("曲线名称", "")).strip()
            if not curve:
                continue
            mapped.append(
                {
                    "date": d8,
                    "curve_name": curve,
                    "y_3m": to_float(rec.get("3月")),
                    "y_6m": to_float(rec.get("6月")),
                    "y_1y": to_float(rec.get("1年")),
                    "y_3y": to_float(rec.get("3年")),
                    "y_5y": to_float(rec.get("5年")),
                    "y_7y": to_float(rec.get("7年")),
                    "y_10y": to_float(rec.get("10年")),
                    "y_30y": to_float(rec.get("30年")),
                }
            )
        chunk = {"year": y, "chunk_key": key, "rows": len(mapped), "error": False}
        if archive_dir:
            try:
                base = os.path.join(archive_dir, "bond_china_yield", key)
                raw = captured.get("content")
                if raw:
                    with open(base + ".raw", "wb") as f:
                        f.write(raw)
                    chunk["archive"] = {"file": base + ".raw", "sha256": sha256_bytes(raw), "bytes": len(raw), "url": captured.get("url")}
                pd.DataFrame(mapped).to_csv(base + ".csv", index=False, encoding="utf-8-sig")
            except Exception as e:  # noqa: BLE001
                warnings.append(f"{y} 年分块留档失败: {e}")
        rows.extend(mapped)
        chunks.append(chunk)
        log(f"[bond_china_yield] {y}: {len(mapped)} 行")
        time.sleep(0.5)

    if not rows and failed_chunks and len(failed_chunks) == len(chunks):
        raise RuntimeError("所有年度区间均未获取到中债收益率数据: " + "; ".join(str(c["error"]) for c in failed_chunks[:5]))
    for c in failed_chunks:
        warnings.append(f"{c['year']} 年区间 {c['start']}~{c['end']} 抓取失败: {c['error']}")
    return {
        "ok": True,
        "source": "bond_china_yield",
        "rows": rows,
        "meta": {
            "since": since,
            "start_year": start_year,
            "end_year": today.year,
            "akshare": AKSHARE_PINNED,
            "chunks": chunks,
            "failed_chunks": failed_chunks,
            "warnings": warnings,
        },
    }


# --------------------------------------------------------------------------- #
# 2) gy_zjz —— 工业增加值同比（akshare macro_china_gyzjz，月度）
# --------------------------------------------------------------------------- #
def fetch_gyzjz():
    import akshare as ak

    check_akshare()
    df = None
    last_err = None
    for attempt in range(1, 4):
        try:
            df = ak.macro_china_gyzjz()
            check_akshare(["月份", "同比增长", "累计增长"], df)
            last_err = None
            break
        except Exception as e:  # noqa: BLE001
            last_err = e
            log(f"[gy_zjz] 第 {attempt} 次失败: {e}")
            time.sleep(1.5 * attempt)
    if df is None:
        raise RuntimeError(f"macro_china_gyzjz 抓取失败: {last_err}")
    rows = []
    for rec in df.to_dict("records"):
        raw_month = str(rec.get("月份", ""))
        m = re.search(r"(\d{4})年\s*(\d{1,2})月", raw_month)
        if not m:
            continue
        mm = int(m.group(2))
        if not (1 <= mm <= 12):
            continue
        hint = rec.get("发布时间")
        rows.append(
            {
                "month": f"{m.group(1)}-{mm:02d}",
                "yoy": to_float(rec.get("同比增长")),
                "accu": to_float(rec.get("累计增长")),
                "publish_hint": None if hint is None or str(hint) in ("nan", "NaT") else str(hint)[:10],
            }
        )
    if not rows:
        raise RuntimeError("macro_china_gyzjz 返回 0 行（上游结构可能改版）")
    months = sorted(r["month"] for r in rows)
    return {
        "ok": True,
        "source": "gy_zjz",
        "rows": rows,
        "meta": {"rows": len(rows), "min_month": months[0], "latest_month": months[-1], "akshare": AKSHARE_PINNED, "warnings": []},
    }


# --------------------------------------------------------------------------- #
# 3) pbc_afre —— 中国人民银行官网「社会融资规模存量/增量统计表」
#    实测：2026 年页面为 /2026ntjsj/shrzgm/index.html，2019—2025 年页面为历史栏目 ID；
#    2019—2026 年页面均提供 xls/xlsx 附件；2013—2018 年页面改版后无附件链接。
#    附件时间戳只留档（attachment_date），不当发布日：发布日由 TS 侧的发布日历解析。
# --------------------------------------------------------------------------- #
PBC_BASE = "https://www.pbc.gov.cn"


def _pbc_allowed(url: str) -> bool:
    """只接受 https 的央行域名（含子域名），防止页面里的外链被当成附件下载。"""
    m = re.match(r"^https://([^/:]+)", url)
    if not m:
        return False
    host = m.group(1).lower()
    return host == "pbc.gov.cn" or host.endswith(".pbc.gov.cn")


PBC_YEAR_PAGES = [
    (2026, "/diaochatongjisi/116219/116319/2026ntjsj/shrzgm/index.html"),
    (2025, "/diaochatongjisi/116219/116319/5570903/5570885/index.html"),
    (2024, "/diaochatongjisi/116219/116319/5225358/5225359/index.html"),
    (2023, "/diaochatongjisi/116219/116319/4780803/4780804/index.html"),
    (2022, "/diaochatongjisi/116219/116319/4458449/4458450/index.html"),
    (2021, "/diaochatongjisi/116219/116319/4184109/4184110/index.html"),
    (2020, "/diaochatongjisi/116219/116319/3959050/3959051/index.html"),
    (2019, "/diaochatongjisi/116219/116319/3750274/3750282/index.html"),
]


def pbc_find_attachments(html: str):
    def after(label: str):
        i = html.find(label)
        if i < 0:
            return None
        seg = html[i : i + 6000]
        m = re.search(r"""href=["']([^"']*attachDir[^"']+\.(?:xlsx|xls))["']""", seg, re.I)
        return m.group(1) if m else None

    return after("社会融资规模增量统计表"), after("社会融资规模存量统计表")


def read_excel_bytes(content: bytes, filename: str) -> pd.DataFrame:
    bio = io.BytesIO(content)
    if filename.lower().endswith(".xlsx"):
        return pd.read_excel(bio, header=None, engine="openpyxl")
    return pd.read_excel(bio, header=None, engine="xlrd")


def _month_labels(parsed_months):
    """把按列/行顺序出现的月份数字映射为 01..12。

    央行 Excel 中 10 月常被写成 'YYYY.1'（如 2019.1 / 2025.1），与 1 月重复，
    因此：解析出的月份严格递增时直接采用；否则按出现顺序视为 1..N 月。
    """
    ms = list(parsed_months)
    if ms and all(1 <= m <= 12 for m in ms) and all(ms[i] < ms[i + 1] for i in range(len(ms) - 1)):
        return [f"{m:02d}" for m in ms]
    return [f"{i + 1:02d}" for i in range(len(ms))]


def _is_nan(v) -> bool:
    try:
        return v is None or (isinstance(v, float) and pd.isna(v))
    except Exception:
        return False


def parse_pbc_stock_table(df: pd.DataFrame, year: int):
    """存量表：列为 [item, 2026.1存量, 2026.1增速, 2026.2存量, 2026.2增速, ...]"""
    hdr_idx = None
    month_cols = []
    for i in range(min(len(df), 12)):
        row = df.iloc[i]
        found = []
        for j, v in enumerate(row):
            if _is_nan(v):
                continue
            s = str(v).strip()
            m = re.match(r"^(\d{4})\.(\d{1,2})$", s)
            if m and int(m.group(1)) == year:
                found.append((j, int(m.group(2))))
        if found:
            hdr_idx = i
            labels = _month_labels([m for _, m in found])
            month_cols = [(col, f"{year}-{lab}") for (col, _), lab in zip(found, labels)]
            break
    if hdr_idx is None:
        raise ValueError(f"{year} 存量表未找到月份表头")
    items = {}
    order = []
    for i in range(hdr_idx + 2, len(df)):
        row = df.iloc[i]
        label = clean_label(row.iloc[0]) if len(row) > 0 else ""
        if not label:
            continue
        if label.startswith("项目") or label.startswith("Items"):
            continue
        if re.match(r"^[A-Za-z0-9\(\)/%\.,&'\-\s]+$", label):
            continue  # 英文行
        vals = []
        has_num = False
        for c, period in month_cols:
            stock = to_float(row.iloc[c]) if c < len(row) else None
            rate = to_float(row.iloc[c + 1]) if c + 1 < len(row) else None
            if stock is not None:
                has_num = True
            vals.append((period, stock, rate))
        if not has_num:
            continue
        if label not in items:
            order.append(label)
        items[label] = vals
    return order, items


def parse_pbc_flow_table(df: pd.DataFrame, year: int):
    """增量表：行为月份（2026.01 / 2019.1），列为项目（社会融资规模增量/人民币贷款/...）。

    2019 年 xls 没有「月份」表头（首列为空），2020+ 首列为 '月份\nMonth' / '\xa0月份'；
    统一以含「社会融资规模增量」的行为表头行。
    """
    unit = "亿元"
    for i in range(min(len(df), 8)):
        for v in df.iloc[i]:
            s = str(v) if not _is_nan(v) else ""
            if "单位" in s and ("亿元" in s or "万亿" in s):
                unit = "万亿元" if "万亿" in s else "亿元"
    hdr_idx = None
    headers = {}
    for i in range(min(len(df), 15)):
        row = df.iloc[i]
        cells = [clean_label(v) for v in row]
        if any(c == "社会融资规模增量" for c in cells):
            hdr_idx = i
            for j, c in enumerate(cells):
                if j == 0 or not c:
                    continue
                if c.startswith("AFRE") or re.match(r"^[A-Za-z0-9\(\)/%\.,&'\-]+$", c):
                    continue
                headers[j] = c
            break
    if hdr_idx is None:
        raise ValueError(f"{year} 增量表未找到表头（未发现『社会融资规模增量』列）")
    candidates = []
    for i in range(hdr_idx + 1, len(df)):
        row = df.iloc[i]
        v0 = "" if len(row) == 0 or _is_nan(row.iloc[0]) else str(row.iloc[0]).strip()
        m = re.match(r"^(\d{4})\.(\d{1,2})$", v0)
        if m and int(m.group(1)) == year:
            candidates.append((i, int(m.group(2))))
            continue
        if candidates:
            # 主表结束：后续为注释行或其他附表（如 2019 年 xls 同页附有 2017 年以来调整后数据表、占比表）
            break
        # 表头与首行数据之间的空行 / 英文说明行：继续向下查找
    if not candidates:
        return []
    labels = _month_labels([m for _, m in candidates])
    rows = []
    for (i, _), lab in zip(candidates, labels):
        row = df.iloc[i]
        period = f"{year}-{lab}"
        for j in range(1, len(row)):
            if j not in headers:
                continue
            val = to_float(row.iloc[j])
            if val is None:
                continue
            rows.append({"period": period, "item": headers[j], "value": val, "unit": unit})
    return rows


def pbc_att_date(filename: str):
    """附件文件名前缀的时间戳（YYYYMMDD…）：只作留档，不是发布日"""
    m = re.match(r"^(\d{4})(\d{2})(\d{2})", filename)
    if not m:
        return None
    try:
        return date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
    except Exception:
        return None


def fetch_pbc_afre():
    session = new_session()
    stock_out = []
    flow_out = []
    meta_files = []
    warnings = []
    for year, path in PBC_YEAR_PAGES:
        url = PBC_BASE + path
        try:
            html = http_get_text(session, url)
        except Exception as e:  # noqa: BLE001
            warnings.append(f"{year} 年统计数据页抓取失败: {e}")
            log(f"[pbc_afre] {year} page ERR: {e}")
            continue
        inc_href, stock_href = pbc_find_attachments(html)
        for kind, href in (("stock", stock_href), ("flow", inc_href)):
            if not href:
                warnings.append(f"{year} 年页面缺少{'存量' if kind == 'stock' else '增量'}统计表附件链接")
                continue
            if href.startswith("http"):
                furl = href
            elif href.startswith("/"):
                furl = PBC_BASE + href
            else:
                furl = PBC_BASE + "/" + href.lstrip("./")
            if not _pbc_allowed(furl):
                warnings.append(f"{year} 年{'存量' if kind == 'stock' else '增量'}附件链接不在央行域名下，已忽略：{furl[:120]}")
                continue
            fname = furl.split("/")[-1]
            try:
                content = http_get(session, furl, timeout=40, retries=3, as_bytes=True)
                df = read_excel_bytes(content, fname)
                ad = pbc_att_date(fname)
                if kind == "stock":
                    _order, items = parse_pbc_stock_table(df, year)
                    periods = sorted({p for vals in items.values() for (p, s, r) in vals if s is not None or r is not None})
                    periods = [p for p in periods if p.startswith(str(year))]
                    if not periods:
                        warnings.append(f"{year} 年存量统计表未解析到 {year} 年月份数据")
                        continue
                    latest = periods[-1]
                    cnt = 0
                    for label, vals in items.items():
                        for period, s, r in vals:
                            if not period.startswith(str(year)):
                                continue
                            if s is None and r is None:
                                continue
                            stock_out.append(
                                {
                                    "period": period,
                                    "item": label,
                                    "stock": s,
                                    "growth_rate": r,
                                    "unit": "万亿元",
                                    "attachment_date": ad,
                                    "source_url": furl,
                                }
                            )
                            cnt += 1
                    meta_files.append({"year": year, "kind": "stock", "file": fname, "periods": len(periods), "latest": latest, "rows": cnt})
                    log(f"[pbc_afre] {year} stock {fname}: {cnt} 行, {periods[0]}~{latest}")
                else:
                    frows = parse_pbc_flow_table(df, year)
                    if not frows:
                        warnings.append(f"{year} 年增量统计表未解析到 {year} 年月份数据")
                        continue
                    periods = sorted({r["period"] for r in frows})
                    latest = periods[-1]
                    for r in frows:
                        item = dict(r)
                        item["attachment_date"] = ad
                        item["source_url"] = furl
                        flow_out.append(item)
                    meta_files.append({"year": year, "kind": "flow", "file": fname, "periods": len(periods), "latest": latest, "rows": len(frows)})
                    log(f"[pbc_afre] {year} flow {fname}: {len(frows)} 行, {periods[0]}~{latest}")
            except Exception as e:  # noqa: BLE001
                warnings.append(f"{year} 年{kind}附件处理失败（{fname}）: {e}")
                log(f"[pbc_afre] {year} {kind} ERR: {e}")
            time.sleep(0.4)
        time.sleep(0.3)
    if not stock_out and not flow_out:
        raise RuntimeError("央行官网社融统计表全部抓取失败: " + "; ".join(warnings[:5]))
    return {
        "ok": True,
        "source": "pbc_afre",
        "stock": stock_out,
        "flow": flow_out,
        "meta": {"years": [y for y, _ in PBC_YEAR_PAGES], "files": meta_files, "warnings": warnings},
    }


# --------------------------------------------------------------------------- #
# 4) nbs_industrial_profit —— 国家统计局官网「全国规模以上工业企业利润」文章表格
#    发布日取文章页内显示的发布时间（<div class="detail-title-des"> 下的 YYYY/MM/DD HH:MM）。
#    URL 里的日期不能用：站点 2023-02-03 改版时把旧文章批量迁移，URL 日期全是迁移日。
#    列表：https://www.stats.gov.cn/sj/zxfb/（index.html + index_1..index_66，共 67 页）
# --------------------------------------------------------------------------- #
NBS_LIST_BASE = "https://www.stats.gov.cn/sj/zxfb/"
NBS_MAX_LIST_PAGES = 67
NBS_LINK_RE = re.compile(r"""href="(\./(20\d{4})/t(20\d{6})_\d+\.html)"[^>]*>(.*?)</a>""", re.S | re.I)
NBS_TITLE_RE = re.compile(r"(\d{4})年\s*1\s*[—\-–~至]\s*(\d{1,2})\s*月份全国规模以上工业企业利润")
NBS_TITLE_RE_YEAR = re.compile(r"^(\d{4})年全国规模以上工业企业利润")
NBS_RATE_RE = re.compile(r"(增长|下降)\s*(\d+(?:\.\d+)?)\s*%")
# 文章页内发布时间：<div class="detail-title-des"> <h2> <p> 2023/01/31 09:30 </p>
NBS_PAGE_DATE_RE = re.compile(r"""detail-title-des.*?<p>\s*(\d{4})/(\d{2})/(\d{2})(?:\s+(\d{1,2}):(\d{2}))?""", re.S)
NBS_PAGE_TITLE_RE = re.compile(r"""<div class="detail-title">\s*<h1>\s*(.*?)\s*</h1>""", re.S)


def nbs_list_url(i: int) -> str:
    return NBS_LIST_BASE if i == 0 else f"{NBS_LIST_BASE}index_{i}.html"


def parse_nbs_page_date(html: str):
    """文章页内显示的发布时间 → (YYYYMMDD, 'YYYY-MM-DD HH:MM' or None)；找不到返回 (None, None)"""
    m = NBS_PAGE_DATE_RE.search(html[:200000])
    if not m:
        return None, None
    y, mo, d = m.group(1), m.group(2), m.group(3)
    try:
        date(int(y), int(mo), int(d))
    except Exception:
        return None, None
    hm = f"{m.group(4)}:{m.group(5)}" if m.group(4) and m.group(5) else None
    return f"{y}{mo}{d}", hm


def parse_profit_article(html: str, item: dict):
    soup = BeautifulSoup(html, "lxml")
    page_title = clean_text(soup.title.get_text()) if soup.title else item["title"]
    best = None
    best_cols = 0
    for table in soup.find_all("table"):
        rows = table.find_all("tr")
        if not rows:
            continue
        header_txt = clean_text(rows[0].get_text(" "))
        if "营业收入" not in header_txt or "利润总额" not in header_txt:
            continue
        has_cost = "营业成本" in header_txt
        for tr in rows[1:]:
            cells = [clean_text(td.get_text(" ")) for td in tr.find_all(["td", "th"])]
            if len(cells) < 5:
                continue
            label = cells[0]
            if not (label == "总计" or label.startswith("总计") or label in ("合计", "全国总计")):
                continue
            nums = [to_float(c) for c in cells[1:]]
            if has_cost and len(nums) >= 6 and all(n is not None for n in nums[:6]):
                cand = {
                    "revenue_ytd": nums[0],
                    "revenue_yoy": nums[1],
                    "cost_ytd": nums[2],
                    "cost_yoy": nums[3],
                    "profit_ytd": nums[4],
                    "profit_yoy": nums[5],
                }
                if best_cols < 6:
                    best = cand
                    best_cols = 6
            elif len(nums) >= 4 and all(n is not None for n in nums[:4]) and best_cols < 4:
                best = {
                    "revenue_ytd": nums[0],
                    "revenue_yoy": nums[1],
                    "cost_ytd": None,
                    "cost_yoy": None,
                    "profit_ytd": nums[2],
                    "profit_yoy": nums[3],
                }
                best_cols = 4
        if best:
            break
    if not best:
        return None
    page_date, page_time = parse_nbs_page_date(html)
    return {
        "period": item["period"],
        "url": item["url"],
        "url_date": item["publish_date"],
        "publish_date": page_date,
        "publish_time": page_time,
        "revenue_ytd": best["revenue_ytd"],
        "revenue_yoy": best["revenue_yoy"],
        "cost_ytd": best["cost_ytd"],
        "cost_yoy": best["cost_yoy"],
        "profit_ytd": best["profit_ytd"],
        "profit_yoy": best["profit_yoy"],
        "title": page_title or item["title"],
    }


def _nbs_period_of_title(title: str):
    m = NBS_TITLE_RE.search(title)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}"
    m2 = NBS_TITLE_RE_YEAR.search(title)
    if not m2:
        return None
    return f"{m2.group(1)}-12"


def fetch_nbs_profit(since=None, include_urls=None):
    session = new_session()
    since_date = None
    if since:
        try:
            since_date = date(int(since[:4]), int(since[4:6]), int(since[6:8]))
        except Exception:
            since_date = None
    found = []
    seen = set()
    pages_scanned = 0
    warnings = []
    # 补抓队列点名的文章：不依赖列表页（它们可能早于增量游标，翻不到）
    for url in include_urls or []:
        if not re.match(r"^https?://www\.stats\.gov\.cn/", url):
            warnings.append(f"补抓链接不在统计局域名下，已忽略：{url[:100]}")
            continue
        seen.add(url)
        m = re.search(r"t(20\d{6})_", url)
        dm = re.search(r"t(20\d{6})_\d+\.html", url)
        ymd = dm.group(1) if dm else (m.group(1) if m else "")
        pub = date(int(ymd[0:4]), int(ymd[4:6]), int(ymd[6:8])) if ymd else None
        found.append({"url": url, "title": "", "publish_date": pub.isoformat() if pub else None, "period": None})
    for i in range(NBS_MAX_LIST_PAGES):
        url = nbs_list_url(i)
        try:
            html = http_get_text(session, url)
        except Exception as e:  # noqa: BLE001
            log(f"[nbs] 列表页 {i} 抓取失败: {e}")
            if i == 0:
                raise RuntimeError(f"统计局最新发布页无法访问: {e}")
            break
        if is_challenge_page(html):
            if i == 0:
                raise RuntimeError("统计局站点返回反爬验证页（请启用 JS 的验证页），暂时无法抓取，请稍后重试")
            warnings.append(f"列表页 {i} 触发统计局反爬验证页，已停止翻页（已扫描 {pages_scanned} 页）")
            break
        pages_scanned += 1
        raw_links = NBS_LINK_RE.findall(html)
        page_seen = {}
        page_dates = set()
        for href, _yyyy, yyyymmdd, inner in raw_links:
            page_dates.add(yyyymmdd)
            full_url = "https://www.stats.gov.cn/sj/zxfb/" + href[2:] if href.startswith("./") else href
            title = clean_text(BeautifulSoup(inner, "lxml").get_text(" "))
            if full_url in page_seen:
                if len(title) > len(page_seen[full_url]):
                    page_seen[full_url] = title
            else:
                page_seen[full_url] = title
        for full_url, title in page_seen.items():
            if full_url in seen:
                continue
            if "全国规模以上工业企业利润" not in title:
                continue
            period = _nbs_period_of_title(title)
            if not period:
                continue
            dm = re.search(r"t(20\d{6})_", full_url)
            if not dm:
                continue
            ymd = dm.group(1)
            pub = date(int(ymd[0:4]), int(ymd[4:6]), int(ymd[6:8]))
            seen.add(full_url)
            found.append({"url": full_url, "title": title, "publish_date": pub.isoformat(), "period": period})
        if since_date is not None and page_dates:
            oldest = min(page_dates)
            od = date(int(oldest[0:4]), int(oldest[4:6]), int(oldest[6:8]))
            if od < since_date:
                break
        time.sleep(0.5)

    if since_date is not None:
        found = [it for it in found if it["title"] == "" or date.fromisoformat(it["publish_date"]) >= since_date]
    found.sort(key=lambda it: (it["publish_date"] or "", it["period"] or ""))

    rows = []
    rejected = []
    failed_articles = []
    challenge_hits = 0
    blocked = False
    for it in found:
        try:
            html = None
            for attempt in range(1, 4):
                try:
                    h = http_get_text(session, it["url"], timeout=30)
                except Exception as e:  # noqa: BLE001
                    log(f"[nbs] 文章抓取失败（{it['period'] or it['url'][-30:]} 第 {attempt} 次）: {e}")
                    time.sleep(2.0 * attempt)
                    continue
                if is_challenge_page(h):
                    challenge_hits += 1
                    wait = 5.0 * attempt
                    log(f"[nbs] 触发反爬验证页（{it['period'] or it['url'][-30:]} 第 {attempt} 次），等待 {wait:.0f}s")
                    time.sleep(wait)
                    continue
                html = h
                break
            if html is None:
                blocked = True
                warnings.append(
                    f"触发统计局反爬验证/连续失败，已中止后续文章抓取（已解析 {len(rows)}/{len(found)} 篇；已成功抓取的记录保留，其余进补抓队列）"
                )
                for rest in found[found.index(it) :]:
                    failed_articles.append({"url": rest["url"], "period": rest["period"], "error": "反爬验证页或连续失败，本次未抓取"})
                break
            if not it["period"] or not it["title"]:
                # 补抓的文章：期别从文章页标题里取
                mt = NBS_PAGE_TITLE_RE.search(html)
                title = clean_text(re.sub(r"<[^>]+>", "", mt.group(1))) if mt else ""
                it["title"] = title
                it["period"] = _nbs_period_of_title(title)
                if not it["period"]:
                    warnings.append(f"文章标题无法识别期别，未入库: {title[:60]} ({it['url']})")
                    rejected.append({"url": it["url"], "period": None, "reason": "标题无法识别期别"})
                    continue
            parsed = parse_profit_article(html, it)
            if parsed is None:
                if is_challenge_page(html):
                    blocked = True
                    warnings.append(f"触发统计局反爬验证页，已中止后续文章抓取（已解析 {len(rows)}/{len(found)} 篇）")
                    for rest in found[found.index(it) :]:
                        failed_articles.append({"url": rest["url"], "period": rest["period"], "error": "反爬验证页"})
                    break
                warnings.append(f"文章未解析到利润表格: {it['title']} ({it['url']})")
                rejected.append({"url": it["url"], "period": it["period"], "reason": "未解析到利润表格"})
                continue
            # 与标题中的同比方向/数值交叉校验（表格列错位时两者不一致）：不一致的文章不入库，进补抓队列
            tm = NBS_RATE_RE.search(it["title"])
            if tm and parsed["profit_yoy"] is not None:
                expected = float(tm.group(2)) * (1 if tm.group(1) == "增长" else -1)
                if abs(expected - parsed["profit_yoy"]) > 0.35:
                    reason = f"表格同比 {parsed['profit_yoy']} 与标题 {expected} 不一致（疑似列错位）"
                    warnings.append(f"{it['period']} 利润同比与标题不一致，未入库: {reason}")
                    rejected.append({"url": it["url"], "period": it["period"], "reason": reason})
                    continue
            if parsed["publish_date"] is None:
                warnings.append(f"{it['period']} 文章页内没有发布时间，改用官方日程或规则日: {it['url']}")
            rows.append(parsed)
            log(f"[nbs] {it['period']} 页内发布 {parsed['publish_date'] or '-'} 解析成功")
        except Exception as e:  # noqa: BLE001
            failed_articles.append({"url": it["url"], "period": it["period"], "error": str(e)})
            warnings.append(f"文章抓取/解析失败: {it['title'] or it['url']}: {e}")
        time.sleep(1.0)

    if since_date is None and not found:
        raise RuntimeError("未在统计局「最新发布」中找到任何工业企业利润文章（页面结构可能改版）")
    if found and not rows:
        raise RuntimeError("找到利润文章但全部解析失败/被反爬拦截: " + "; ".join(warnings[:3]))
    return {
        "ok": True,
        "source": "nbs_industrial_profit",
        "rows": rows,
        "meta": {
            "pagesScanned": pages_scanned,
            "articles": len(found),
            "parsed": len(rows),
            "pageDateFound": sum(1 for r in rows if r["publish_date"]),
            "since": since,
            "blockedByAntiBot": blocked,
            "challengeHits": challenge_hits,
            "rejected": rejected,
            "failed_articles": failed_articles,
            "warnings": warnings,
        },
    }


# --------------------------------------------------------------------------- #
# 5) pbc_release_calendar —— 央行官网新闻栏目里的统计报告真实发布日
#    https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html（第 n 页为 11040-n.html，每页 15 条）
#    列表日期与文章页 PubDate 实测 488 篇全部一致，直接用列表日期。
#    日常维护只需从第 1 页翻到早于 --since 的那一页。
# --------------------------------------------------------------------------- #
PBC_NEWS_BASE = "https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/"
# 文章条目：<a href=".../113469/<id>/index.html" ... title="..." istitle="true">标题</a></font><span class="hui12">日期</span>
# 导航菜单的链接没有 istitle="true"，href 也不是文章路径，不会被误当成条目。
PBC_NEWS_ITEM_RE = re.compile(
    r"""<a\s+[^>]*href=["']([^"']*113469/[0-9a-z]+/index\.html)["'][^>]*istitle=["']true["'][^>]*>(.*?)</a>\s*</font>\s*<span class="hui12">([\d-]+)</span>""",
    re.S,
)
PBC_NEWS_LAST_RE = re.compile(r"""tagname="[^"]*11040-(\d+)\.html"[^>]*>\s*尾页""")
PBC_Q = {"一季度": ("03", "q1"), "第一季度": ("03", "q1"), "上半年": ("06", "h1"), "前三季度": ("09", "9m")}
# 社融自 2025 年三季度报告（2025-09 期）起并入金融统计数据报告，同日发布
AFRE_MERGED_FROM = "2025-09"


def pbc_period_of(title: str):
    """标题 → (series, period)；不是统计报告返回 None。

    series: pbc_money / pbc_afre_stock / pbc_afre_flow / pbc_afre_generic
    """
    t = (title or "").strip()
    m = re.match(r"^(20\d\d)年(\d{1,2})月份?金融统计数据报告$", t)
    if m:
        return "pbc_money", f"{m.group(1)}-{int(m.group(2)):02d}"
    m = re.match(r"^(20\d\d)年(一季度|第一季度|上半年|前三季度)金融统计数据报告$", t)
    if m:
        return "pbc_money", f"{m.group(1)}-{PBC_Q[m.group(2)][0]}"
    if re.match(r"^20\d\d年金融统计数据报告$", t):
        return "pbc_money", t[:4] + "-12"
    m = re.match(r"^(20\d\d)年(\d{1,2})月份?末?社会融资规模存量统计数据报告$", t)
    if m:
        return "pbc_afre_stock", f"{m.group(1)}-{int(m.group(2)):02d}"
    m = re.match(r"^(20\d\d)年(一季度|第一季度|上半年|前三季度)社会融资规模存量统计数据报告$", t)
    if m:
        return "pbc_afre_stock", f"{m.group(1)}-{PBC_Q[m.group(2)][0]}"
    if re.match(r"^20\d\d年社会融资规模存量统计数据报告$", t):
        return "pbc_afre_stock", t[:4] + "-12"
    m = re.match(r"^(20\d\d)年(\d{1,2})月份?社会融资规模增量统计数据报告$", t)
    if m:
        return "pbc_afre_flow", f"{m.group(1)}-{int(m.group(2)):02d}"
    m = re.match(r"^(20\d\d)年(一季度|第一季度|上半年|前三季度)社会融资规模增量统计数据报告$", t)
    if m:
        return "pbc_afre_flow", f"{m.group(1)}-{PBC_Q[m.group(2)][0]}"
    if re.match(r"^20\d\d年社会融资规模增量统计数据报告$", t):
        return "pbc_afre_flow", t[:4] + "-12"
    # 2011–2015 旧式报告（只有增量；2014-12 与 2015 年季末含存量）
    m = re.match(r"^(20\d\d)年社会融资规模统计数据报告$", t)
    if m:
        return "pbc_afre_generic", m.group(1) + "-12"
    m = re.match(r"^(20\d\d)年(\d{1,2})月份?社会融资规模统计数据报告$", t)
    if m:
        return "pbc_afre_generic", f"{m.group(1)}-{int(m.group(2)):02d}"
    m = re.match(r"^(20\d\d)年(一季度|上半年|前三季度)社会融资规模统计数据报告$", t)
    if m:
        return "pbc_afre_generic", f"{m.group(1)}-{PBC_Q[m.group(2)][0]}"
    return None


def calendar_rows_for(title: str, url: str, publish_date: str):
    """一篇报告 → 它能确定发布日的那些 (series, period) 行"""
    info = pbc_period_of(title)
    if not info:
        return []
    series, period = info
    out = []
    if series == "pbc_afre_generic":
        out.append(("pbc_afre_flow", period))
        y = int(period[:4])
        if y >= 2014 and period[5:] in ("03", "06", "09", "12"):
            out.append(("pbc_afre_stock", period))
    else:
        out.append((series, period))
        if series == "pbc_money" and period >= AFRE_MERGED_FROM:
            out.append(("pbc_afre_stock", period))
            out.append(("pbc_afre_flow", period))
    return [
        {"series": s, "period": p, "publish_date": compact(publish_date), "title": title, "url": url}
        for s, p in out
    ]


def parse_pbc_news_page(html: str):
    rows = []
    for href, inner, d in PBC_NEWS_ITEM_RE.findall(html):
        title = clean_text(re.sub(r"<[^>]+>", "", inner))
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
            continue
        url = href if href.startswith("http") else PBC_BASE + href
        rows.append((d, title, url))
    return rows


def fetch_pbc_release_calendar(since=None, floor=None, max_pages=None):
    session = new_session()
    stop_date = None
    if since:
        stop_date = date.fromisoformat(f"{since[:4]}-{since[4:6]}-{since[6:8]}")
    floor_date = date.fromisoformat(f"{floor[:4]}-{floor[4:6]}-{floor[6:8]}") if floor else date(2009, 1, 1)
    rows = []
    warnings = []
    pages = 0
    html = http_get_text(session, PBC_NEWS_BASE + "index.html")
    last_page = int(PBC_NEWS_LAST_RE.search(html).group(1)) if PBC_NEWS_LAST_RE.search(html) else 300
    limit = min(last_page, int(max_pages)) if max_pages else last_page
    for p in range(1, limit + 1):
        if p > 1:
            time.sleep(0.3)
            try:
                html = http_get_text(session, PBC_NEWS_BASE + f"11040-{p}.html")
            except Exception as e:  # noqa: BLE001
                warnings.append(f"央行新闻列表第 {p} 页抓取失败，已停止翻页: {e}")
                break
        items = parse_pbc_news_page(html)
        pages += 1
        if not items:
            warnings.append(f"央行新闻列表第 {p} 页没有解析到条目（页面结构可能已变）")
            break
        for d, title, url in items:
            rows.extend(calendar_rows_for(title, url, d))
        oldest = date.fromisoformat(min(x[0] for x in items))
        if stop_date and oldest < stop_date:
            break
        if oldest < floor_date:
            break
    return {
        "ok": True,
        "source": "pbc_release_calendar",
        "rows": rows,
        "meta": {
            "pages": pages,
            "last_page": last_page,
            "rows": len(rows),
            "since": since,
            "floor": floor,
            "warnings": warnings,
        },
    }


# --------------------------------------------------------------------------- #
# 6) lpr —— akshare macro_china_lpr（Tushare shibor_lpr 被小时级频控时的回退源）
# --------------------------------------------------------------------------- #
def fetch_lpr():
    import akshare as ak

    check_akshare()
    df = None
    last_err = None
    for attempt in range(1, 4):
        try:
            df = ak.macro_china_lpr()
            check_akshare(["TRADE_DATE", "LPR1Y", "LPR5Y"], df)
            last_err = None
            break
        except Exception as e:  # noqa: BLE001
            last_err = e
            log(f"[lpr] 第 {attempt} 次失败: {e}")
            time.sleep(1.5 * attempt)
    if df is None:
        raise RuntimeError(f"macro_china_lpr 抓取失败: {last_err}")
    rows = []
    for rec in df.to_dict("records"):
        d = str(rec.get("TRADE_DATE", ""))[:10]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
            continue
        rows.append({"date": compact(d), "lpr_1y": to_float(rec.get("LPR1Y")), "lpr_5y": to_float(rec.get("LPR5Y"))})
    if not rows:
        raise RuntimeError("macro_china_lpr 返回 0 行（上游结构可能改版）")
    dates = sorted(r["date"] for r in rows)
    return {
        "ok": True,
        "source": "lpr",
        "rows": rows,
        "meta": {"rows": len(rows), "min_date": dates[0], "latest_date": dates[-1], "akshare": AKSHARE_PINNED, "warnings": []},
    }


# --------------------------------------------------------------------------- #
def _parse_args(args):
    out = {"since": None, "years": None, "archive_dir": None, "include_urls": [], "floor": None, "max_pages": None}
    for a in args:
        if a.startswith("--since="):
            out["since"] = a.split("=", 1)[1].strip() or None
        elif a.startswith("--years="):
            out["years"] = [x.strip() for x in a.split("=", 1)[1].split(",") if x.strip()]
        elif a.startswith("--archive-dir="):
            out["archive_dir"] = a.split("=", 1)[1].strip() or None
        elif a.startswith("--include-url="):
            out["include_urls"].append(a.split("=", 1)[1].strip())
        elif a.startswith("--floor="):
            out["floor"] = a.split("=", 1)[1].strip() or None
        elif a.startswith("--max-pages="):
            out["max_pages"] = a.split("=", 1)[1].strip() or None
    return out


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        emit({"ok": False, "error": "usage: free_sources.py <source> [options]"})
        sys.exit(2)
    source = args[0]
    opt = _parse_args(args[1:])
    try:
        if source == "bond_china_yield":
            out = fetch_bond_china_yield(opt["since"], opt["years"], opt["archive_dir"])
        elif source == "gy_zjz":
            out = fetch_gyzjz()
        elif source == "pbc_afre":
            out = fetch_pbc_afre()
        elif source == "nbs_industrial_profit":
            out = fetch_nbs_profit(opt["since"], opt["include_urls"])
        elif source == "pbc_release_calendar":
            out = fetch_pbc_release_calendar(opt["since"], opt["floor"], opt["max_pages"])
        elif source == "lpr":
            out = fetch_lpr()
        else:
            raise RuntimeError(f"未知数据源: {source}")
        emit(out)
    except Exception as e:  # noqa: BLE001
        tb = traceback.format_exc()
        log(tb)
        emit({"ok": False, "error": f"{type(e).__name__}: {e}", "traceback": tb[-1500:]})
        sys.exit(1)


if __name__ == "__main__":
    main()
