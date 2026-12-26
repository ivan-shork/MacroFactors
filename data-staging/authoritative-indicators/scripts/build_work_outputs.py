# -*- coding: utf-8 -*-
"""Build item 2/4/5/6/7/8 output CSVs from raw work files fetched by fetch_tushare.py / fetch_akshare.py.
Usage: python build_work_outputs.py <work_dir> <out_dir>
"""
import os, sys, csv, json, re, datetime as dt
import pandas as pd, numpy as np

WORK, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)


def wcsv(name, df):
    df.to_csv(os.path.join(OUT, name), index=False, encoding='utf-8', lineterminator='\n')
    print(name, len(df))


# ---------------- 2. PB<1 / below net asset
# 2a. Legulegu / akshare stock_a_below_net_asset_statistics: full daily 2005-01-05..2026-12-25
legu = json.load(open(os.path.join(WORK, 'legu_below_net_asset.json'), encoding='utf-8'))
lg = pd.DataFrame(legu)
lg['date'] = pd.to_datetime(lg['date']).dt.strftime('%Y-%m-%d')
lg = lg.sort_values('date')
lg['below_net_asset_pct'] = (lg['belowNetAsset'] / lg['totalCompany'] * 100).round(4)
lgout = pd.DataFrame({
    'trade_date': lg['date'], 'below_net_asset': lg['belowNetAsset'].astype(int),
    'total_company': lg['totalCompany'].astype(int), 'below_net_asset_pct': lg['below_net_asset_pct'],
    'close': lg.get('close'), 'quantile_all_history': lg.get('quantileInAllHistory'),
    'quantile_recent_10y': lg.get('quantileInRecent10Years')})
wcsv('a_share_below_net_asset_daily_2005_2026.csv', lgout)

# 2b. Tushare daily_basic PB<1 cross-check (monthly + episode daily)
p = os.path.join(WORK, 'pb_below_1_monthly_2005_2026.csv')
if os.path.exists(p):
    m = pd.read_csv(p, dtype=str)
    for c in ['n_rows', 'n_valid_pb', 'pb_valid_pct', 'pb_below_1', 'pb_below_1_pct']:
        m[c] = pd.to_numeric(m[c], errors='coerce')
    m['trade_date'] = pd.to_datetime(m['trade_date']).dt.strftime('%Y-%m-%d')
    wcsv('pb_below_1_tushare_monthly_2005_2026.csv', m)
    ep = pd.read_csv(os.path.join(WORK, 'pb_below_1_episode_daily.csv'), dtype=str)
    ep['trade_date'] = pd.to_datetime(ep['trade_date']).dt.strftime('%Y-%m-%d')
    ep.to_csv(os.path.join(OUT, 'pb_below_1_tushare_episode_daily.csv'), index=False, encoding='utf-8', lineterminator='\n')
    print('pb_below_1_tushare_episode_daily', len(ep))
    # compare vs legulegu on overlapping dates
    j = ep[['window', 'trade_date', 'n_valid_pb', 'pb_below_1', 'pb_below_1_pct', 'pb_below_1_ex_fin_pct', 'pb_median']].merge(
        lgout[['trade_date', 'below_net_asset', 'total_company', 'below_net_asset_pct']], on='trade_date', how='inner')
    for c in ['pb_below_1_pct', 'pb_below_1_ex_fin_pct', 'below_net_asset_pct']:
        j[c] = pd.to_numeric(j[c], errors='coerce')
    j['diff_legu_minus_tushare_pp'] = (j['below_net_asset_pct'] - j['pb_below_1_pct']).round(2)
    wcsv('pb_below_1_legu_vs_tushare_episode_dates.csv', j)
# other legulegu context files (aggregate PB monthly; market-wide dividend yield daily)
if os.path.exists(os.path.join(WORK, 'ak_all_pb.csv')):
    ap = pd.read_csv(os.path.join(WORK, 'ak_all_pb.csv'), dtype=str)
    wcsv('stock_a_all_pb_monthly_legu_2005_2026.csv', ap)
if os.path.exists(os.path.join(WORK, 'ak_gxl_sh.csv')):
    gx = pd.read_csv(os.path.join(WORK, 'ak_gxl_sh.csv'), dtype=str).rename(columns={'日期': 'trade_date', '股息率': 'dividend_yield_pct'})
    wcsv('stock_a_dividend_yield_legu_daily_2005_2026.csv', gx)

# ---------------- 4. new equity fund issuance (EastMoney akshare fund_new_found_em)
p = os.path.join(WORK, 'new_fund_em_raw.csv')
if os.path.exists(p):
    nf = pd.read_csv(p, dtype=str, keep_default_na=False)
    nf['成立日期'] = pd.to_datetime(nf['成立日期'], errors='coerce')
    nf = nf[nf['成立日期'].notna()].copy()
    nf = nf[nf['成立日期'] >= '2023-01-01'].copy()
    m = re.findall(r'(\d{2})/(\d{2})/(\d{2})～(\d{2})/(\d{2})/(\d{2})', '', )
    def parse_period(s):
        mm = re.findall(r'(\d{2})/(\d{2})/(\d{2})', str(s))
        if len(mm) < 2: return pd.Series([None, None])
        return pd.Series(['20' + '-'.join(mm[0]), '20' + '-'.join(mm[1])])
    nf[['sub_start', 'sub_end']] = nf['集中认购期'].apply(parse_period)
    nf['sub_days'] = (pd.to_datetime(nf['sub_end']) - pd.to_datetime(nf['sub_start'])).dt.days + 1
    nf['shares_yi'] = pd.to_numeric(nf['募集份额'], errors='coerce')
    nf['month'] = nf['成立日期'].dt.strftime('%Y-%m')
    nf['base_name'] = nf['基金简称'].str.replace(r'(?:[ABCDEHIOYR])$', '', regex=True)
    # EastMoney repeats the whole-fund issuance amount on A/C share-class rows: dedupe to one row per fund
    before = len(nf)
    nf = nf.sort_values(['成立日期', '基金代码']).drop_duplicates(subset=['发行公司', 'base_name', '成立日期'], keep='first')
    print('new fund rows', before, '-> deduped', len(nf))
    eq_types = ['股票型', '混合型-偏股', '指数型-股票']
    act_types = ['股票型', '混合型-偏股']
    eq = nf[nf['基金类型'].isin(eq_types)].copy()
    eq['month'] = eq['成立日期'].dt.strftime('%Y-%m')
    rows = []
    for mo, g in eq.groupby('month'):
        act = g[g['基金类型'].isin(act_types)]; idx = g[g['基金类型'] == '指数型-股票']
        d1 = g[g['sub_days'] == 1]
        rows.append(dict(month=mo, n_equity_funds=len(g), n_active=len(act), n_index=len(idx),
                         shares_equity_yi=round(g['shares_yi'].sum(), 2), shares_active_yi=round(act['shares_yi'].sum(), 2),
                         shares_index_yi=round(idx['shares_yi'].sum(), 2),
                         n_1day_funds=len(d1), shares_1day_yi=round(d1['shares_yi'].sum(), 2),
                         max_fund_shares_yi=round(g['shares_yi'].max(), 2) if g['shares_yi'].notna().any() else None,
                         n_missing_shares=int(g['shares_yi'].isna().sum())))
    wcsv('new_equity_fund_monthly_em_2023_2026.csv', pd.DataFrame(rows).sort_values('month').reset_index(drop=True))
    top = eq.sort_values('shares_yi', ascending=False).head(40).copy()
    top['is_1day'] = (top['sub_days'] == 1).astype(int)
    topout = pd.DataFrame({'fund_code': top['基金代码'], 'fund_base_name': top['base_name'], 'fund_type': top['基金类型'],
                           'company': top['发行公司'], 'sub_start': top['sub_start'], 'sub_end': top['sub_end'],
                           'sub_days': top['sub_days'], 'is_1day': top['is_1day'],
                           'shares_yi': top['shares_yi'].round(2), 'establish_date': top['成立日期'].dt.strftime('%Y-%m-%d')})
    wcsv('new_equity_fund_top40_by_shares_em_2023_2026.csv', topout)

# ---------------- 4b. long-history new fund issuance (Tushare fund_basic, 1998-2026)
p = os.path.join(WORK, 'ts_fund_basic_all.json')
if os.path.exists(p):
    fb = pd.DataFrame(json.load(open(p, encoding='utf-8'))['rows'])
    fb['found'] = fb['found_date'].fillna('').astype(str)
    fb = fb[fb['found'].str.match(r'^\d{8}$')].copy()
    fb['amt'] = pd.to_numeric(fb['issue_amount'], errors='coerce')
    fb['month'] = fb['found'].str[:6].str.replace(r'^(\d{4})(\d\d)$', r'\1-\2', regex=True)
    eq = fb[fb['fund_type'].isin(['股票型', '混合型'])].copy()
    rows = []
    for mo in sorted(eq['month'].unique()):
        if mo < '1998-01' or mo > '2026-12': continue
        g = eq[eq['month'] == mo]; gs = g[g['fund_type'] == '股票型']; gm = g[g['fund_type'] == '混合型']
        rows.append(dict(month=mo, n_equity_shareclasses=len(g), n_stock=len(gs), n_mixed=len(gm),
                         n_with_issue_amount=int(g['amt'].notna().sum()),
                         shares_stock_yi=round(gs['amt'].sum(), 2) if gs['amt'].notna().any() else None,
                         shares_mixed_yi=round(gm['amt'].sum(), 2) if gm['amt'].notna().any() else None,
                         shares_equity_yi=round(g['amt'].sum(), 2) if g['amt'].notna().any() else None))
    wcsv('new_fund_monthly_tushare_1998_2026.csv', pd.DataFrame(rows))
    top = eq[eq['amt'].notna()].sort_values('amt', ascending=False).head(25).copy()
    topout = pd.DataFrame({'ts_code': top['ts_code'], 'fund_name': top['name'], 'fund_type': top['fund_type'],
                           'issue_date': top['issue_date'], 'found_date': top['found_date'],
                           'issue_amount_yi': top['amt'].round(2)})
    wcsv('new_fund_top25_by_issue_amount_tushare.csv', topout)

# ---------------- 5a. repurchase (EastMoney stock_repurchase_em full history)
p = os.path.join(WORK, 'repurchase_em_raw.csv')
if os.path.exists(p):
    rep = pd.read_csv(p, dtype=str, keep_default_na=False)
    for c in ['计划回购金额区间-下限', '计划回购金额区间-上限', '已回购股份数量', '已回购金额']:
        rep[c] = pd.to_numeric(rep[c].replace('', np.nan), errors='coerce')
    rep['ann_date'] = pd.to_datetime(rep['最新公告日期'], errors='coerce')
    rep['month'] = rep['ann_date'].dt.strftime('%Y-%m')
    rep = rep[rep['month'].notna() & (rep['month'] >= '2005-01') & (rep['month'] <= '2026-12')].copy()
    out = []
    for mo, g in rep.groupby('month'):
        out.append(dict(month=mo, n_plans_or_updates=len(g), n_completed=int((g['实施进度'] == '完成实施').sum()),
                        plan_lower_yi=round(g['计划回购金额区间-下限'].sum() / 1e8, 2),
                        plan_upper_yi=round(g['计划回购金额区间-上限'].sum() / 1e8, 2),
                        n_with_actual=int(g['已回购金额'].notna().sum()),
                        actual_repurchased_yi=round(g['已回购金额'].sum() / 1e8, 2),
                        n_actual_positive=int((g['已回购金额'] > 0).sum())))
    wcsv('repurchase_monthly_em_2005_2026.csv', pd.DataFrame(out).sort_values('month').reset_index(drop=True))
    # snapshot rows for key months
    key = rep[rep['month'].isin(['2018-10', '2024-02', '2015-06', '2015-07', '2024-09'])].copy()
    keyout = pd.DataFrame({'stock_code': key['股票代码'], 'stock_name': key['股票简称'], 'ann_date': key['ann_date'].dt.strftime('%Y-%m-%d'),
                           'proc': key['实施进度'], 'plan_lower_yi': (key['计划回购金额区间-下限'] / 1e8).round(4),
                           'plan_upper_yi': (key['计划回购金额区间-上限'] / 1e8).round(4),
                           'repo_start': key['回购起始时间'], 'actual_repurchased_yi': (key['已回购金额'] / 1e8).round(4)})
    wcsv('repurchase_key_months_sample_em.csv', keyout)

# 5a-2. Tushare repurchase monthly cross-check (2018 & 2024)
p = os.path.join(WORK, 'repurchase_ts_raw_2018_2024.csv')
if os.path.exists(p):
    rp = pd.read_csv(p, dtype=str, keep_default_na=False).drop_duplicates()
    rp['amount'] = pd.to_numeric(rp['amount'].replace('', np.nan), errors='coerce')
    rp['month'] = rp['ann_date'].str[:6].str.replace(r'^(\d{4})(\d\d)$', r'\1-\2', regex=True)
    rows = []
    for mo, g in rp.groupby('month'):
        plan = g[g['proc'] == '预案']; comp = g[g['proc'] == '完成']
        rows.append(dict(month=mo, n_ann_rows=len(g), n_board_plan=int((g['proc'] == '预案').sum()),
                         plan_amount_yi=round(plan['amount'].sum() / 1e8, 2),
                         n_completed=int((g['proc'] == '完成').sum()),
                         completed_amount_yi=round(comp['amount'].sum() / 1e8, 2),
                         n_shareholder_approved=int((g['proc'] == '股东大会通过').sum()),
                         n_other=int(len(g) - len(plan) - len(comp) - (g['proc'] == '股东大会通过').sum())))
    wcsv('repurchase_tushare_monthly_2018_2024.csv', pd.DataFrame(rows).sort_values('month').reset_index(drop=True))

# ---------------- 5b. important-shareholder net increase/decrease (Tushare stk_holdertrade, 2018 & 2024 monthly)
p = os.path.join(WORK, 'holdertrade_ts_raw_2018_2024.csv')
if os.path.exists(p):
    ht = pd.read_csv(p, dtype=str, keep_default_na=False)
    ht = ht.drop_duplicates()
    ht['change_vol'] = pd.to_numeric(ht['change_vol'].replace('', np.nan), errors='coerce')
    ht['avg_price'] = pd.to_numeric(ht['avg_price'].replace('', np.nan), errors='coerce')
    ht['month'] = ht['ann_date'].str[:6].str.replace(r'^(\d{4})(\d\d)$', r'\1-\2', regex=True)
    ht['sign'] = np.where(ht['in_de'] == 'IN', 1, np.where(ht['in_de'] == 'DE', -1, 0))
    # Tushare stk_holdertrade change_vol unit is shares (股); amount estimate = shares * avg_price (元) -> 亿元
    ht['amt_yi'] = ht['sign'] * ht['change_vol'] * ht['avg_price'] / 1e8
    rows = []
    for mo, g in ht.groupby('month'):
        net_vol = g['change_vol'] * g['sign'] / 1e8
        rows.append(dict(month=mo, n_records=len(g), n_in=int((g['in_de'] == 'IN').sum()), n_de=int((g['in_de'] == 'DE').sum()),
                         in_vol_yi_gu=round(g.loc[g['in_de'] == 'IN', 'change_vol'].sum() / 1e8, 4),
                         de_vol_yi_gu=round(g.loc[g['in_de'] == 'DE', 'change_vol'].sum() / 1e8, 4),
                         net_vol_yi_gu=round(net_vol.sum(), 4),
                         net_vol_yi_gu_corp=round(net_vol[g['holder_type'] == 'C'].sum(), 4),
                         net_vol_yi_gu_person=round(net_vol[g['holder_type'] == 'P'].sum(), 4),
                         net_vol_yi_gu_mgmt=round(net_vol[g['holder_type'] == 'G'].sum(), 4),
                         n_with_avg_price=int(g['avg_price'].notna().sum()),
                         net_amount_est_yi=round(g['amt_yi'].sum(), 2),
                         amount_coverage_pct=round(100 * g['amt_yi'].notna().sum() / len(g), 1)))
    wcsv('holdertrade_net_monthly_2018_2024_sample.csv', pd.DataFrame(rows).sort_values('month').reset_index(drop=True))

# ---------------- 6. options: QVIX daily, SSE PCR sample, SSE ATM IV sample
p = os.path.join(WORK, 'option_qvix_daily.csv')
if os.path.exists(p):
    q = pd.read_csv(p)
    for c in q.columns[1:]:
        q.loc[q[c] <= 0, c] = np.nan
    q = q.dropna(subset=list(q.columns[1:]), how='all')
    wcsv('option_qvix_daily.csv', q)
p = os.path.join(WORK, 'sse_option_daily_stats_sample.csv')
if os.path.exists(p):
    op = pd.read_csv(p, dtype=str, keep_default_na=False)
    for c in ['合约数量', '总成交额', '总成交量', '认购成交量', '认沽成交量', '未平仓合约总数', '未平仓认购合约数', '未平仓认沽合约数']:
        op[c] = pd.to_numeric(op[c].replace('', np.nan), errors='coerce')
    op['pcr_oi_pct'] = (op['未平仓认沽合约数'] / op['未平仓认购合约数'] * 100).round(2)
    opout = pd.DataFrame({'trade_date': op['trade_date'], 'underlying_code': op['合约标的代码'],
                          'underlying_name_raw': op['合约标的名称'], 'n_contracts': op['合约数量'],
                          'total_volume': op['总成交量'], 'call_volume': op['认购成交量'], 'put_volume': op['认沽成交量'],
                          'pcr_vol_pct': pd.to_numeric(op['认沽/认购'].replace('', np.nan), errors='coerce'),
                          'pcr_oi_pct': op['pcr_oi_pct'], 'total_oi': op['未平仓合约总数'],
                          'call_oi': op['未平仓认购合约数'], 'put_oi': op['未平仓认沽合约数']})
    wcsv('sse_option_pcr_sample.csv', opout.sort_values(['trade_date', 'underlying_code']).reset_index(drop=True))
p = os.path.join(WORK, 'sse_option_risk_indicator_sample.csv')
if os.path.exists(p):
    rk = pd.read_csv(p, dtype=str)
    rk['iv'] = pd.to_numeric(rk['IMPLC_VOLATLTY'], errors='coerce') * 100.0
    rk['delta'] = pd.to_numeric(rk['DELTA_VALUE'], errors='coerce')
    rk['underlying_code'] = rk['CONTRACT_ID'].str[:6]
    nm = {'510050': '50ETF', '510300': '300ETF', '510500': '500ETF', '588000': '科创50ETF', '588080': '科创板50ETF'}
    rk['underlying'] = rk['underlying_code'].map(lambda x: nm.get(x, x))
    rows = []
    for (qd, u), g in rk.groupby(['query_date', 'underlying']):
        atm = g[(g['delta'].abs() >= 0.4) & (g['delta'].abs() <= 0.6)]
        rows.append(dict(query_date=qd, underlying=u, n_contracts=len(g), n_atm=len(atm),
                         median_iv_pct=round(g['iv'].median(), 2),
                         atm_median_iv_pct=round(atm['iv'].median(), 2) if len(atm) else None))
    wcsv('sse_option_iv_sample.csv', pd.DataFrame(rows).sort_values(['query_date', 'underlying']).reset_index(drop=True))

# ---------------- 7. index futures annualized basis sample
p = os.path.join(WORK, 'index_futures_basis_sample.csv')
if os.path.exists(p):
    fb = pd.read_csv(p, dtype=str)
    keydates = {'2015-07-08', '2015-08-26', '2016-01-27', '2018-10-18', '2020-02-03', '2022-04-26',
                '2024-02-05', '2024-09-23', '2025-04-07', '2026-12-21', '2015-06-15', '2015-06-12', '2015-06-26', '2015-07-09', '2015-07-17'}
    fb['sample_type'] = np.where(fb['trade_date'].isin(keydates), 'key_episode', 'month_end')
    wcsv('index_futures_annualized_basis_sample.csv', fb)

# ---------------- 8. breadth DB copy is produced by build_db_series.py
print('DONE')
