/** 市场温度备料入库（phase2/market-ingest）：批内去重 + 重跑幂等 + 同步锁拒绝 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { openDb } from '../../electron/database'
import { ingestMarketStaging, dedupeRowsByKey } from '../market-ingest'
import { SyncLock } from '../../scripts/lock'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function dayStr(startMs: number, i: number): string {
  const d = new Date(startMs + i * 86400000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function monthStr(startY: number, startM: number, i: number): string {
  const total = startY * 12 + (startM - 1) + i
  return `${Math.floor(total / 12)}-${pad2((total % 12) + 1)}`
}

function csvText(header: string[], rows: string[][]): string {
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n') + '\n'
}

interface StagedFile {
  group: string
  file: string
  text: string
  rows: number
}

function buildStaging(root: string): StagedFile[] {
  const files: StagedFile[] = []
  const write = (group: string, file: string, header: string[], rows: string[][]): void => {
    const dir = path.join(root, group)
    fs.mkdirSync(dir, { recursive: true })
    const text = csvText(header, rows)
    fs.writeFileSync(path.join(dir, file), text, 'utf8')
    files.push({ group, file, text, rows: rows.length })
  }
  const d2010 = Date.UTC(2010, 0, 4)
  const d2005 = Date.UTC(2005, 0, 5)

  // market-factors: 换手 4000 行、指数长历史 34000 行
  write(
    'market-factors',
    'all_a_turnover_daily_2010_2026.csv',
    [
      'trade_date', 'sh_a_amount_yi', 'sh_star_amount_yi', 'sz_market_amount_yi', 'total_amount_yi',
      'sh_a_float_mv_yi', 'sh_star_float_mv_yi', 'sz_market_float_mv_yi', 'total_float_mv_yi', 'total_mv_yi',
      'com_count_total', 'turnover_float_pct', 'turnover_total_mv_pct', 'star_included',
    ],
    Array.from({ length: 4000 }, (_, i) => [
      dayStr(d2010, i), '1000', '', '800', '1800', '100000', '', '90000', '190000', '240000', '4000', String(1 + (i % 50) / 100), '0.8', '0',
    ]),
  )
  write(
    'market-factors',
    'index_daily_long_history.csv',
    ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
    Array.from({ length: 34000 }, (_, i) => [
      i % 2 === 0 ? '000300.SH' : '000985.CSI', dayStr(d2005, Math.floor(i / 2)), '100', '101', '99', String(100 + (i % 7)), '100', '0', '0', '1000', '1000',
    ]),
  )

  // authoritative-indicators: 破净率 5001 个唯一日 + 1 条同键冲突行（文件靠后行应胜出）
  const belowRows: string[][] = []
  for (let i = 0; i < 5001; i++) {
    const pct = i === 100 ? '10.0' : String(5 + (i % 50) / 10)
    belowRows.push([dayStr(d2005, i), '500', '5000', pct, '3000', '', ''])
  }
  // 与第 100 日同键、值冲突，放在文件末尾（靠后一行保留）
  belowRows.push([dayStr(d2005, 100), '480', '5000', '10.5', '3000', '', ''])
  write(
    'authoritative-indicators',
    'a_share_below_net_asset_daily_2005_2026.csv',
    ['trade_date', 'below_net_asset', 'total_company', 'below_net_asset_pct', 'close', 'quantile_all_history', 'quantile_recent_10y'],
    belowRows,
  )
  write(
    'authoritative-indicators',
    'csi300_dividend_yield_erp_monthly_2010_2026.csv',
    ['month', 'trade_date', 'weight_date', 'dv_w', 'dv_w_skipnull', 'dv_mv', 'w_nonnull', 'y_gov_10y', 'erp_dv_w_pct', 'erp_dv_mv_pct'],
    Array.from({ length: 190 }, (_, i) => {
      const m = monthStr(2010, 1, i)
      return [m, `${m}-28`, `${m}-28`, '2.0', '2.1', '2.0', '90', '1.8', '0.2', '0.1']
    }),
  )
  write(
    'authoritative-indicators',
    'new_fund_monthly_tushare_1998_2026.csv',
    ['month', 'n_equity_shareclasses', 'n_stock', 'n_mixed', 'n_with_issue_amount', 'shares_stock_yi', 'shares_mixed_yi', 'shares_equity_yi'],
    Array.from({ length: 300 }, (_, i) => {
      const m = monthStr(2001, 1, i)
      return [m, '10', '5', '5', '8', '100', '50', '150']
    }),
  )
  write(
    'authoritative-indicators',
    'new_equity_fund_monthly_em_2023_2026.csv',
    ['month', 'n_equity_funds', 'n_active', 'n_index', 'shares_equity_yi', 'shares_active_yi', 'shares_index_yi', 'n_1day_funds', 'shares_1day_yi', 'max_fund_shares_yi', 'n_missing_shares'],
    Array.from({ length: 40 }, (_, i) => {
      const m = monthStr(2023, 1, i)
      return [m, '10', '8', '2', '100', '80', '20', '1', '10', '10', '0']
    }),
  )
  write(
    'authoritative-indicators',
    'new_equity_fund_top40_by_shares_em_2023_2026.csv',
    ['fund_code', 'fund_base_name', 'fund_type', 'company', 'sub_start', 'sub_end', 'sub_days', 'is_1day', 'shares_yi', 'establish_date'],
    Array.from({ length: 30 }, (_, i) => [
      String(i + 1).padStart(6, '0'), `测试基金${i}`, '混合型-偏股', '测试基金公司',
      dayStr(Date.UTC(2023, 0, 1), i), dayStr(Date.UTC(2023, 0, 1), i + 1), '1', '1', '2.5', dayStr(Date.UTC(2023, 0, 1), i + 2),
    ]),
  )

  // 每组 manifest：与真实 manifest 同结构（files[] 的 file/rows/sha256），rows 为文件原始行数（含重复键）
  for (const group of ['market-factors', 'authoritative-indicators']) {
    const entries = files
      .filter((f) => f.group === group)
      .map((f) => ({ file: f.file, rows: f.rows, sha256: crypto.createHash('sha256').update(f.text, 'utf8').digest('hex') }))
    fs.writeFileSync(path.join(root, group, 'manifest.json'), JSON.stringify({ files: entries }, null, 2), 'utf8')
  }
  return files
}

test('批内去重：同业务键保留文件靠后一行并计数', () => {
  const out = dedupeRowsByKey(
    [
      { a: '1', b: 'x', v: 10 },
      { a: '2', b: 'y', v: 20 },
      { a: '1', b: 'x', v: 11 },
    ],
    ['a', 'b'],
  )
  assert.equal(out.dropped, 1)
  assert.equal(out.rows.length, 2)
  assert.equal(out.rows.find((r) => r.a === '1')?.v, 11)
})

test('ingest-market 重跑幂等：文件内重复键去重，第二次 0 新增 0 修订，表行数/修订/日志增量不变', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mktingest-'))
  try {
    buildStaging(root)
    const db = openDb(':memory:')
    const t1 = new Date('2026-12-26T10:00:00')
    const r1 = ingestMarketStaging(db, root, t1)
    assert.equal(r1.files.length, 7)
    const below1 = r1.files.find((f) => f.table === 'raw_market_below_net_asset')!
    assert.equal(below1.rows, 5001)
    assert.equal(below1.inserted, 5001)
    assert.equal(below1.revised, 0)
    assert.equal(below1.duplicatesDropped, 1)
    assert.equal(below1.duplicateKeys, 0)
    assert.equal(r1.warnings.filter((w) => /重复业务键行/.test(w)).length, 1)
    assert.ok(r1.files.every((f) => f.duplicateKeys === 0))

    // 同键保留靠后一行（10.5 而非 10.0）
    const kept = db
      .prepare(`SELECT below_net_asset_pct FROM raw_market_below_net_asset WHERE trade_date = ? AND revision = 1`)
      .get(dayStr(Date.UTC(2005, 0, 5), 100).replace(/-/g, '')) as { below_net_asset_pct: number }
    assert.equal(Number(kept.below_net_asset_pct), 10.5)
    const countRows = (): number => (db.prepare(`SELECT COUNT(*) AS n FROM raw_market_below_net_asset`).get() as { n: number }).n
    const maxRev = (): number => (db.prepare(`SELECT MAX(revision) AS n FROM raw_market_below_net_asset`).get() as { n: number }).n
    const logRows = (): Array<{ rows: number; inserted: number; unchanged: number; revised: number; notes: string }> =>
      db.prepare(`SELECT rows, inserted, unchanged, revised, notes FROM market_import_log ORDER BY id`).all() as Array<{
        rows: number; inserted: number; unchanged: number; revised: number; notes: string
      }>
    const countBefore = countRows()
    const revBefore = maxRev()
    assert.equal(countBefore, 5001)
    assert.equal(revBefore, 1)
    const logsAfter1 = logRows().length
    assert.equal(logsAfter1, 7)
    const notes1 = JSON.parse(logRows().find((r) => JSON.parse(r.notes).rows_in_file === 5002)!.notes) as Record<string, unknown>
    assert.equal(notes1.rows_in_file, 5002)
    assert.equal(notes1.duplicate_keys_in_file, 1)

    // 第二次重跑（时间更晚）：0 新增、0 修订、所有行未变
    const t2 = new Date('2026-12-26T11:00:00')
    const r2 = ingestMarketStaging(db, root, t2)
    for (const f of r2.files) {
      assert.equal(f.inserted, 0, `${f.table} 第二次不应新增`)
      assert.equal(f.revised, 0, `${f.table} 第二次不应修订`)
      assert.equal(f.unchanged, f.rows, `${f.table} 第二次应全部未变`)
      assert.equal(f.duplicateKeys, 0)
    }
    const below2 = r2.files.find((f) => f.table === 'raw_market_below_net_asset')!
    assert.equal(below2.duplicatesDropped, 1)
    assert.equal(r2.warnings.filter((w) => /重复业务键行/.test(w)).length, 1)
    assert.equal(countRows(), countBefore)
    assert.equal(maxRev(), revBefore)
    const logsAfter2 = logRows()
    assert.equal(logsAfter2.length, logsAfter1 + 7)
    for (const l of logsAfter2.slice(logsAfter1)) {
      assert.equal(l.inserted, 0)
      assert.equal(l.revised, 0)
      assert.equal(l.unchanged, l.rows)
    }
    db.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ingest-market 纳入同步锁：锁被占用时拒绝启动', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-mktlock-'))
  try {
    const dbPath = path.join(root, 'test.db')
    const db = openDb(dbPath)
    const lock = SyncLock.acquire(db, 'run-other', new Date())
    db.close()
    const cli = path.join(__dirname, '..', 'cli.js')
    const r = spawnSync(process.execPath, [cli, 'ingest-market', `--db=${dbPath}`, `--staging=${root}`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
    })
    assert.notEqual(r.status, 0)
    assert.match(`${r.stdout}\n${r.stderr}`, /已有同步在运行（run_id=run-other/)
    assert.match(`${r.stdout}\n${r.stderr}`, /ingest-market 命令失败|phase2 命令失败/)
    // 锁未被破坏，释放后可再获取
    const db2 = openDb(dbPath)
    lock.release(db2)
    assert.equal(SyncLock.read(db2), null)
    db2.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
