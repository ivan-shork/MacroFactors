# -*- coding: utf-8 -*-
"""Write manifest.json for data-staging/authoritative-indicators (rows/bytes/SHA-256 + sources & methods).
Usage: python build_manifest.py <out_dir>
"""
import os, sys, json, hashlib, datetime as dt

OUT = sys.argv[1]
SKIP = {'manifest.json'}


def sha(p):
    return hashlib.sha256(open(p, 'rb').read()).hexdigest()


files = []
for root, dirs, names in os.walk(OUT):
    dirs[:] = [d for d in sorted(dirs) if d != '__pycache__']
    for name in sorted(names):
        p = os.path.join(root, name)
        rel = os.path.relpath(p, OUT).replace(os.sep, '/')
        if rel in SKIP or name.endswith('.pyc'):
            continue
        raw = open(p, 'rb').read()
        rows = ''
        if name.endswith('.csv'):
            rows = max(0, len([l for l in raw.decode('utf-8').split('\n') if l != '']) - 1)
        files.append(dict(file=rel, rows=rows, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest()))

man = dict(
    title='MacroFactors data-staging/authoritative-indicators: free-source feasibility and samples for authoritative market top/bottom auxiliary indicators',
    generated_at=dt.datetime.now().isoformat(timespec='seconds'),
    builder='数据分析师 (Orca bot); scripts in scripts/',
    purpose='主管 item 26 追加（主人追问更权威辅助指标）；对应 docs/research-authoritative-indicators-survey.md 的 10 候选，实测免费可得性并交付小样备料',
    conventions=dict(encoding='UTF-8 without BOM; LF', date='YYYY-MM-DD', month='YYYY-MM', units='yields/spreads/ratios in percent (spreads and ERP in percentage points); market cap and GDP in 亿元; fund issue shares in 亿份; futures basis/annualized basis in percent; holdertrade volume in 亿股; amounts in 亿元'),
    db=dict(path='D:/workspace/avensProject/MacroFactors/data/macro.db', access='read-only mode=ro&immutable=1', tables_used=['raw_bond_china_yield', 'raw_daily_info', 'raw_cn_gdp', 'raw_index_daily', 'raw_trade_cal', 'limit_stats']),
    sources=dict(
        bond_spreads=dict(item='① 期限/信用利差', provider='中债估值中心 via macro.db raw_bond_china_yield', coverage='2006-03-01..2026-12-21 (5204 dates); AAA MTN 1Y 4997 dates from 2006-12-25; 3Y/5Y 4741 from 2008-01-02', fields=['term_spread_10y_1y', 'term_spread_10y_3m', 'term_spread_5y_1y', 'credit_spread_1y/3y/5y', 'credit_spread_bank_aaa_1y'], reliability='high availability (observed official curves); medium as equity signal'),
        pb_below_1=dict(item='② 破净率', provider='Legulegu via akshare stock_a_below_net_asset_statistics (same public endpoint); cross-check Tushare daily_basic pb (2000 pts)', coverage='Legulegu daily 2005-01-05..2026-12-25 (5327 rows); Tushare month-end 2005-01..2026-12 (264 rows) + 7 episode windows 143 trading days', reliability='high availability (full daily history free); description/breadth indicator'),
        dividend_yield_erp=dict(item='③ 指数股息率长历史 / 股息率 ERP', provider='v3-candidates CSI300 reconstruction (Tushare daily_basic dv_ttm + index_weight, 2000 pts each) + macro.db 10Y govt yield; alternative Legulegu stock_a_gxl_lg (all-A, not CSI300)', coverage='monthly 2010-01..2026-11 (203 rows); Legulegu all-A dividend yield 5339 daily rows 2005-01-04..2026-12-25', reliability='medium (monthly usable; 2010-2018 dv_ttm weight coverage 84-91%, 2019+ 92-95%; no official long history)'),
        new_fund=dict(item='④ 新发偏股基金', provider='Tushare fund_basic (2000 pts; market O+E paginated offset 15000; 34497 funds); EastMoney fund_new_found_em via akshare (only ~last 3 years); THS fund_new_found_ths current only', coverage='Tushare monthly 1998-03..2026-12 (315 months; issue_amount reliable through 2026-10, Nov-Dec 2026 not yet populated); EM refined 2023-01..2026-12 (48 months, 3976 deduped funds)', caveats='Tushare 股票型+混合型 is broad and includes bond-heavy mixed; EM refined classifies 偏股 but only 2023+; EM repeats whole-fund issuance on A/C rows so must dedupe; no free subscription-days history before 2023 (one-day sellout not verifiable for 2015/2021 except Tushare top issuance amounts)', reliability='medium-high (Tushare long history, 4 calls; refined classification short)'),
        repurchase_holder=dict(item='⑤ 回购金额+重要股东净增持', provider='EastMoney stock_repurchase_em via akshare (6100 rows 2006-03..2026-12); Tushare repurchase (2000 pts, ann_date+proc); Tushare stk_holdertrade (2000 pts, tested 2008+)', coverage='EM monthly 2005-01..2026-12 (158 months, latest-announcement-date view); Tushare repurchase & holdertrade 2018 and 2024 full years monthly (24 each); holdertrade 5-day segments avoid 3000-row/call cap', caveats='EM latest-announcement-date is not first announcement: 2018-10 only 13 updates vs Tushare 203 预案; holdertrade change_vol is shares (股), avg_price missing 30-70%, bottom months 2018-10/2024-02 still net selling', reliability='medium-high availability; event-level/sparse signal'),
        options=dict(item='⑥ 期权 IV/PCR', provider='Legulegu QVIX via akshare index_option_*_qvix; SSE option_daily_stats_sse(date=) and option_risk_indicator_sse(date=) via akshare', coverage='QVIX daily 50ETF 2015-02-09..2026-11-18 (2852), 300ETF 2019-12-23.., 500ETF 2022-09-19.., 1000index 2022-07-22..2026-03-13; SSE PCR sample 160 dates 2015-02-09..2026-12-21 (409 rows); SSE contract IV sample 4 dates (12 rows)', caveats='options launched 2015-02; QVIX upstream stale after 2026-11-18; 1000 QVIX zeros after 2026-03-13 cleaned to blank; PCR influenced by institutional hedging; IV sample validates QVIX', reliability='medium (free but short history)'),
        index_futures=dict(item='⑦ 股指期货年化基差', provider='Tushare fut_basic + fut_daily (2000 pts, CFFEX); spot from macro.db raw_index_daily (000300.SH/000905.SH/000852.SH)', coverage='427 rows: IF 2010-04-30..2026-12-21 (215), IC 2015-04-30.. (155), IM 2022-07-29.. (57); month-ends + 15 key episode dates', method='main contract = max open interest among active IF/IC/IM on trade_date; basis_pct=(fut_close/spot_close-1)*100; annualized_basis_pct=basis_pct*365/days_to_expiry', caveats='annualized basis explodes near expiry (2015-07-08 IC -396.7% with 9 days); includes dividend expectations/hedging cost/position limits; not pure directional signal', reliability='medium'),
        breadth=dict(item='⑧ 广度极值', provider='macro.db raw_daily/raw_stk_limit/limit_stats (only 61 days 2026-09-18..2026-12-21); long history would require Tushare daily (2000 pts) + stk_limit (2000 pts) daily calls; Tushare limit_list_d 40203 no permission (needs 5000 pts)', coverage='delivered limit_stats_db_61d.csv (61 rows); full-history estimate 5343 SSE days 2005-2026 / 4128 days 2010-2026; ~45-60 min + ~20M rows; 52-week low needs 250-day lookback', reliability='low availability (not available from DB beyond 3 months)'),
        buffett=dict(item='⑨ 巴菲特指标/证券化率', provider='macro.db raw_daily_info total_mv + raw_cn_gdp quarterly nominal GDP', coverage='monthly 2010-01..2026-12 (204 rows) + 6 key dates; total_mv = (SH_MARKET-SH_B)+SZ_MARKET for 2019-01-02+ else SH_A+SH_STAR+SZ_MARKET (no Beijing exchange); GDP TTM = rolling 4 single quarters derived from cumulative; annual variant = latest completed calendar year', caveats='DB starts 2010 (2007/2008 not covered); not PIT (quarter assigned by period end, e.g. 2015-06 uses 2015Q2 released mid-July); overlaps ERP/valuation; 2025-07-31 SH_A row absent in raw_daily_info patched via SH_MARKET-SH_B and flagged', reliability='medium-low (computable from 2010; high overlap, slow variable)'),
        tushare_probe=dict(accessible=['daily_basic', 'daily', 'repurchase', 'stk_holdertrade', 'fut_basic', 'fut_daily', 'fut_mapping', 'opt_basic', 'opt_daily', 'index_dailybasic', 'index_weight', 'fund_basic', 'stk_limit', 'stock_basic'], no_permission_40203=['limit_list_d', 'opt_mkt_d', 'opt_factor', 'csrc_fund_new'], notes='stk_holdertrade not holdertrade; fund_basic single call 15000 rows needs offset; daily_basic rate limit 200/min; stk_holdertrade cap ~3000 rows/call; repurchase cap ~2000 rows/call'),
        akshare_probe=dict(accessible=['stock_a_below_net_asset_statistics (legulegu full daily 2005+)', 'stock_a_all_pb (monthly 2005+)', 'stock_a_gxl_lg (daily 2005+)', 'index_option_50etf_qvix', 'index_option_300etf_qvix', 'index_option_500etf_qvix', 'index_option_1000index_qvix', 'stock_repurchase_em (6100 rows)', 'fund_new_found_em (only ~3 years)', 'fund_new_found_ths (current only 311)', 'option_daily_stats_sse (2015-02-09+)', 'option_risk_indicator_sse'], notes='EastMoney FundNewIssue year param ignored for old years; Legulegu endpoint token is public in akshare source'),
    ),
    scope_limits=[
        '数据可得性与小样材料；不含胜率/策略结论。',
        '所有外部源均限速抓取、未写数据库、未改代码/docs/规格、未 commit。',
        '2024+ 小样沿用 v3 纪律：不得用于候选选择/验证（由策略师/主人决定）。',
        'QVIX 上游停更于 2026-11-18；2026-12 最新 IV 用上交所风险指标4日抽样。',
        'Tushare fund_basic issue_amount 2026-11/12 未回填；东财新发基金仅 2023+。',
        '2025-07-31 SH_A 库内缺失，巴菲特指标该月用 SH_MARKET-SH_B 推导并标注。',
        '临时抓取目录在项目外，已清理。',
    ],
    files=files,
)
json.dump(man, open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(json.dumps(dict(files=len(files), rows={f['file']: f['rows'] for f in files}, generated_at=man['generated_at']), ensure_ascii=False))
