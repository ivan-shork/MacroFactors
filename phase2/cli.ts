/**
 * 阶段二命令行入口（在 ELECTRON_RUN_AS_NODE 下运行，与 better-sqlite3 的 ABI 一致）：
 *   npm run phase2 -- compute [--end=YYYYMMDD]
 *   npm run phase2 -- backtest --sample=in|out|formal [--end=YYYYMMDD] [--ts=510300.SH]
 *   npm run phase2 -- fetch-etf
 *   npm run phase2 -- ingest-afre [--staging=<dir>]
 *   npm run phase2 -- drop-v0 --confirm
 */
import path from 'path'
import { openDb } from '../electron/database'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'
import { ensurePhase2Schema } from './ddl'
import { fetchEtfData, ensureFundTables, MAIN_ETF } from './etf'
import { loadInputs } from './panel'
import { computeLayer, SIGNAL_STRATEGIES } from './runner'
import { runBacktestSuite, defaultRunEndDate, pct, num, type SuiteJson } from './backtest-suite'
import { ingestAfreHistory } from './afre-ingest'
import { dropProfitV0 } from './ops'
import { renderBootstrapMarkdown, runBootstrap, upsertBootstrapSection } from './bootstrap'
import { runV2Backtest } from './v2-battery'
import { v2Guard } from './v2-spec'
import { activateForwardTrack, appendForwardTracking, evaluateForwardTrack, forwardTrackStatus } from './forward-track'
import { refreshPanelState } from './panel-state'
import { resolveCliDbPath } from '../scripts/db-location'
import { applyRawRetention, planRawRetention, renderRetentionPlan, DEFAULT_KEEP_DAYS, DEFAULT_DAILY_BASIC_KEEP_DAYS } from './retention'
import { ingestMarketStaging } from './market-ingest'
import { SyncLock } from '../scripts/lock'
import fs from 'fs'

const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

function argValue(argv: string[], name: string): string | null {
  const p = `--${name}=`
  const hit = argv.find((a) => a.startsWith(p))
  return hit ? hit.slice(p.length).trim() : null
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`)
}

function dbPathOf(argv: string[]): string {
  return resolveCliDbPath(PROJECT_ROOT, argValue(argv, 'db'))
}

function usage(): void {
  console.log(`阶段二命令（factor-spec-v1；factor-spec-v2 可执行层电池用 --v2）:
  compute [--end=YYYYMMDD]              计算层：factor_spec / factor_value / macro_daily_latest / signal_log（只追加）
  backtest --sample=in|out|formal        回测：in 样本内（到 2023-12）；out 样本外（2024-01 起只测一次）；formal 两者 + 五条判定
           [--end=YYYYMMDD] [--ts=510300.SH]
  backtest --sample=in --v2 [--ts=510300.SH] [--end=YYYYMMDD]  factor-spec-v2 预登记电池（只样本内；--v2 与 out/formal 同用硬报错）：
                                         主电池=主段+扩展段+10 项敏感性+bootstrap+换标的 510050/510880，写 backtest_judgement 与
                                         data/phase2/backtest-report-v2-in-sample[-<ts>].md|json，刷新 panel_state
  fetch-etf                              Tushare fund_daily / fund_adj / fund_basic → raw_fund_*（需要 TUSHARE_TOKEN）
  ingest-afre [--staging=<dir>]          data-staging 的 afre_*.csv → raw_pbc_afre_report / afre_history_monthly / afre_caliber_diff / macro_raw 回填
  ingest-market [--staging=<dir>]        data-staging 的市场温度备料 CSV（market-factors/ + authoritative-indicators/）→ raw_market_* / raw_index_daily 长历史；
                                         按 manifest sha256/行数校验，append-only + revision，审计写 market_import_log
  bootstrap [--ts=510300.SH] [--runs=1000] [--write]  只读重算主回测段 main5 样本内，做 3 个月块 bootstrap（1,000 次、90% CI）；
                                         --write 写入 data/phase2/backtest-bootstrap.{json,md} 并补进正式报告统计段（不改库）
  forward-track status                  查看 v2 向前跟踪 campaign 状态与 panel_state（--status 同义）
  forward-track activate --signoff=YYYY-MM-DD [--start-month=YYYY-MM]  签核后激活 24 个月跟踪 campaign（需电池已通过）
  forward-track append [--as-of=YYYYMMDD] [--dry-run]  追加跟踪账本（只追加；缺日 data_gap=1；不插值、不重写历史）
  forward-track evaluate [--as-of=YYYYMMDD]  24 个月期末评估：覆盖率、v2_6_forward_track、v2_unlock_advice、panel_state
  prune-raw [--confirm] [--keep-days=250] [--daily-basic-days=5]
                                         可选 raw 保留清理：默认仅预演；--confirm 才先 VACUUM INTO 备份到 <数据目录>/backup/，
                                         再在同步锁内删除 raw_daily/raw_stk_limit 超过保留窗口的原始行（默认 250 交易日）+ raw_daily_basic
                                         超过窗口的快照（默认 5 日），审计写 sync_log（api='prune:raw'）；受保护表（因子/回测/账本/发布日历/宏观）不触碰
  drop-v0 --confirm                      删除旧利润表 raw_nbs_industrial_profit_v0（事务内 + 审计）
公共选项：--db=<path>（默认权威路径 <appData>/MacroFactors/macro.db；也可用环境变量 MACRO_DB_PATH）`)
}

function printSignalSummary(suite: SuiteJson): void {
  const seg = suite.segments.main5
  if (seg) {
    console.log(`\n[主回测段] 有效起点决策日 ${seg.effectiveStartDecision ?? '-'}`)
    for (const r of seg.runs.filter((x) => x.variant === 'baseline')) {
      const m = r.metrics
      console.log(`  ${r.strategy.padEnd(4)} 年化 ${pct(m.annReturn).padStart(8)}  最大回撤 ${pct(m.mdd).padStart(8)}  Calmar ${num(m.calmar).padStart(6)}  Sharpe ${num(m.sharpe, 2).padStart(6)}  平均仓位 ${pct(m.avgPosition, 1)}`)
    }
    for (const s of seg.sensitivity) console.log(`  敏感性 ${s.id.padEnd(26)} 回撤 ${pct(s.mdd).padStart(8)} Calmar ${num(s.calmar)} ${s.passed ? '✔' : '✘'}`)
    for (const s of seg.leaveOneOut) console.log(`  删除 ${s.removed.padEnd(22)} 回撤 ${pct(s.mdd).padStart(8)} Calmar ${num(s.calmar)} ${s.passed ? '✔' : '✘'}`)
    if (seg.weightPerturb) console.log(`  权重扰动 ${seg.weightPerturb.passed}/${seg.weightPerturb.runs} 满足（要求 ≥ ${seg.weightPerturb.required}）`)
  }
  if (suite.oos) {
    console.log(`\n[样本外 ${suite.oos.windowStart}~${suite.oos.windowEnd}]`)
    for (const r of suite.oos.runs) {
      const m = r.metrics
      console.log(`  ${r.strategy.padEnd(4)} 年化 ${pct(m.annReturn).padStart(8)}  最大回撤 ${pct(m.mdd).padStart(8)}  Calmar ${num(m.calmar).padStart(6)}  Sharpe ${num(m.sharpe, 2).padStart(6)}  平均仓位 ${pct(m.avgPosition, 1)}`)
    }
  }
  console.log('\n判定：')
  for (const j of suite.judgement) console.log(`  ${j.passed ? '✔' : '✘'} ${j.criterion}（${j.segment}）：${j.detail}`)
  console.log(`\n结论：${suite.verdict.note}`)
}

function main(): void {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage()
    return
  }
  const dbPath = dbPathOf(argv)
  const now = new Date()

  if (cmd === 'compute') {
    const db = openDb(dbPath)
    try {
      ensurePhase2Schema(db)
      const full = loadInputs(db)
      const fullCal = full.days
      // 默认截止日与回测一致：运行日的前一个月末（该月最后一个交易日）；更早的月末决策才已实际发生
      const endDate = argValue(argv, 'end') ?? defaultRunEndDate(fullCal, now)
      const inputs = { ...full, days: full.days.filter((d) => d <= endDate) }
      const res = computeLayer(db, inputs, fullCal, endDate, now)
      console.log(`计算层完成（${fmtDateTimeLocal(now)}，数据截至 ${endDate}）`)
      console.log(`  factor_spec：${Object.keys(res.factorValues.byFactor).length} 个因子（${Object.entries(res.factorValues.byFactor).map(([k, v]) => `${k}:${v}`).join('，')}）`)
      console.log(`  macro_daily_latest：${res.macroDailyLatest.indicators} 个指标，${res.macroDailyLatest.rows} 行物化`)
      for (const s of res.signals) {
        console.log(`  signal_log[${s.strategy}]：决策日 ${s.decisions} 个（${s.effectiveStart ?? '-'} ~ ${s.lastDecision ?? '-'}），本次追加 ${s.inserted} 行，params_hash ${s.paramsHash}`)
      }
      // 最新决策信号摘要
      const row = db
        .prepare(
          `SELECT asof_date, n_available, score, z, grade, grade_position, overlay_state, final_position, carry_used, reason
             FROM signal_log WHERE strategy = 'main5' AND params_hash = ? ORDER BY asof_date DESC LIMIT 1`,
        )
        .get(res.signals.find((s) => s.strategy === 'main5')?.paramsHash ?? '') as Record<string, unknown> | undefined
      if (row) {
        console.log(`  最新五因子决策日 ${row.asof_date}：综合分 ${row.score === null ? '—' : num(Number(row.score), 1)}，Z ${row.z === null ? '—' : num(Number(row.z), 2)}，第 ${row.grade} 档，最终仓位 ${pct(Number(row.final_position), 1)}（叠加${row.overlay_state ? '触发' : '未触发'}${row.carry_used ? '，缺因子沿用' : ''}）`)
      }
    } finally {
      db.close()
    }
    return
  }

  if (cmd === 'backtest') {
    const sampleRaw = argValue(argv, 'sample') ?? 'in'
    if (!['in', 'out', 'formal'].includes(sampleRaw)) throw new Error(`--sample 只能是 in / out / formal，收到 ${sampleRaw}`)
    const mode = sampleRaw as 'in' | 'out' | 'formal'
    if (hasFlag(argv, 'v2')) {
      // 样本外纪律（factor-spec-v2 §6/§8.1）：--v2 仅允许与 --sample=in 同用，且截止日不晚于 2023-12-29
      v2Guard(mode, true, argValue(argv, 'end') ?? undefined)
      const out = runV2Backtest({
        dbPath, mode, endDate: argValue(argv, 'end') ?? undefined, tsCode: argValue(argv, 'ts') ?? MAIN_ETF, now,
        log: (m) => console.log(m),
      })
      console.log(`\n报告：${out.reportPath}\nJSON：${out.jsonPath}`)
      for (const t of out.tickerReports ?? []) console.log(`换标的报告：${t.reportPath}`)
      return
    }
    const out = runBacktestSuite({
      dbPath, mode, endDate: argValue(argv, 'end') ?? undefined, tsCode: argValue(argv, 'ts') ?? MAIN_ETF, now,
      log: (m) => console.log(m),
    })
    printSignalSummary(out.json)
    console.log(`\n报告：${out.reportPath}\nJSON：${out.jsonPath}`)
    return
  }

  if (cmd === 'forward-track') {
    const sub = (argv[1] && !argv[1].startsWith('--') ? argv[1] : hasFlag(argv, 'status') ? 'status' : 'status') as string
    const db = openDb(dbPath)
    try {
      ensurePhase2Schema(db)
      if (sub === 'status') {
        const st = forwardTrackStatus(db)
        console.log(st.meta ? `跟踪 campaign ${st.meta.campaign_id}（${st.meta.status}）` : '尚未激活跟踪 campaign（未激活；签核后填 implementation_signoff_at / start_month）')
        if (st.meta) {
          console.log(`  spec_version=${st.meta.spec_version} params_hash=${st.meta.params_hash} 区间=${st.meta.start_month ?? '—'}~${st.meta.end_month ?? '—'} 签核=${st.meta.implementation_signoff_at ?? '—'}`)
          console.log(`  已完成月度决策 ${st.monthsDone}/24；日度记录 ${st.dailyRows} 行（缺口日 ${st.gapDays}）；最新交易日 ${st.lastDailyDate ?? '—'}；最新决策日 ${st.lastDecisionDate ?? '—'}`)
        }
        console.log(`panel_state：position_mode=${st.panelState.position_mode} executable_layer=${st.panelState.executable_layer} battery_status=${st.panelState.battery_status} forward_status=${st.panelState.forward_status} forward_months_done=${st.panelState.forward_months_done}`)
        return
      }
      if (sub === 'activate') {
        const signoff = argValue(argv, 'signoff')
        if (!signoff) throw new Error('用法：forward-track activate --signoff=YYYY-MM-DD [--start-month=YYYY-MM]')
        const meta = activateForwardTrack(db, { signoffAt: signoff, startMonth: argValue(argv, 'start-month') ?? undefined, now })
        console.log(`已激活跟踪 campaign ${meta.campaign_id}（${meta.start_month}~${meta.end_month}，status=${meta.status}，签核 ${meta.implementation_signoff_at}，params_hash=${meta.params_hash}）`)
        return
      }
      if (sub === 'append') {
        const res = appendForwardTracking(db, { now, asOf: argValue(argv, 'as-of') ?? undefined, dryRun: hasFlag(argv, 'dry-run') })
        console.log(`跟踪账本：${res.message}${res.campaignId ? `（campaign ${res.campaignId}，已决策 ${res.monthsDone}/24）` : ''}`)
        return
      }
      if (sub === 'evaluate') {
        const res = evaluateForwardTrack(db, { now, asOf: argValue(argv, 'as-of') ?? undefined })
        console.log(`跟踪期末评估 ${res.campaignId}：${res.status}（${res.passed ? '通过/解锁' : '不通过'}; 评估至 ${res.window.evaluatedThrough ?? '—'}，计划 ${res.window.plannedDays} 个交易日）`)
        for (const j of res.judgements) console.log(`  ${j.passed ? '✔' : '✘'} ${j.criterion}：${j.detail}`)
        console.log(`panel_state 已刷新：${refreshPanelState(db, now).position_mode}`)
        return
      }
      throw new Error(`未知 forward-track 子命令 ${sub}（status / activate / append / evaluate）`)
    } finally {
      db.close()
    }
  }

  if (cmd === 'fetch-etf') {
    const token = (process.env.TUSHARE_TOKEN ?? '').trim()
    if (!token) throw new Error('未设置环境变量 TUSHARE_TOKEN，无法抓取 ETF 行情')
    const db = openDb(dbPath)
    try {
      ensurePhase2Schema(db)
      ensureFundTables(db)
      const t0 = Date.now()
      const runId = `etf-${compactDateTime(now)}`
      const startedAt = fmtDateTimeLocal(now)
      const log = (m: string) => console.log(m)
      // 同步执行（本 CLI 是同步脚本；fetchEtfData 是 async）。用顶层方式等待。
      ;(async () => {
        const summaries = await fetchEtfData(db, { token, log, now })
        const at = fmtDateTimeLocal(new Date())
        const ins = db.prepare(
          `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, total_rows, status, notes, duration_ms)
           VALUES (?, ?, ?, ?, ?, 'full', ?, ?, NULL, 'ok', ?, ?)`,
        )
        for (const s of summaries) {
          ins.run(runId, s.source.split(':')[0], `tushare:${s.source}`, startedAt, at, s.rows, s.inserted, JSON.stringify(s), Date.now() - t0)
          console.log(`  ✔ ${s.source}: ${s.rows} 行（新增 ${s.inserted}，修订 ${s.revised}）${s.minDate ? ` ${s.minDate}~${s.maxDate}` : ''}`)
        }
        console.log(`ETF 行情入库完成，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
        db.close()
      })().catch((e) => {
        console.error('fetch-etf 失败：', e instanceof Error ? e.message : String(e))
        try {
          db.close()
        } catch {
          /* ignore */
        }
        process.exitCode = 1
      })
    } catch (e) {
      db.close()
      throw e
    }
    return
  }

  if (cmd === 'ingest-afre') {
    const stagingDir = argValue(argv, 'staging') ?? path.join(PROJECT_ROOT, 'data-staging')
    const db = openDb(dbPath)
    try {
      const r = ingestAfreHistory(db, stagingDir, now)
      console.log(`社融历史入库完成（${stagingDir}）`)
      console.log(`  raw_pbc_afre_report：本次 ${r.reportRows.fetched} 篇（新增 ${r.reportRows.inserted}，未变 ${r.reportRows.unchanged}，修订 ${r.reportRows.revised}）`)
      console.log(`  afre_history_monthly：${r.historyRows} 个月；afre_caliber_diff：${r.caliberDiffRows} 个月`)
      console.log(`  macro_raw 回填：新增 ${r.macro.inserted}，未变 ${r.macro.unchanged}，修订 ${r.macro.revised}，跳空 ${r.macro.skippedNull}，无规则 ${r.macro.skippedNoRule}，无发布日 ${r.macro.skippedNoDate}；另给现有社融序列补口径标记 ${r.caliberTagged} 行`)
      for (const w of r.warnings) console.log(`  ⚠ ${w}`)
    } finally {
      db.close()
    }
    return
  }

  if (cmd === 'ingest-market') {
    const stagingRoot = argValue(argv, 'staging') ?? path.join(PROJECT_ROOT, 'data-staging')
    const db = openDb(dbPath)
    const lock = SyncLock.acquire(db, `ingest-market-${compactDateTime(now)}`, now)
    try {
      const res = ingestMarketStaging(db, stagingRoot, now)
      console.log(`市场温度备料入库完成（${stagingRoot}，${res.importedAt}）`)
      for (const f of res.files) {
        console.log(
          `  ${f.table.padEnd(32)} ${String(f.rows).padStart(6)} 行（新增 ${f.inserted}，未变 ${f.unchanged}，修订 ${f.revised}${f.duplicatesDropped ? `，文件内重复键去重 ${f.duplicatesDropped}` : ''}${f.duplicateKeys ? `，批内重复键 ${f.duplicateKeys}` : ''}）${f.verified ? ' · manifest 校验通过' : ''}  ← ${f.file}`,
        )
      }
      for (const w of res.warnings) console.log(`  ⚠ ${w}`)
    } finally {
      lock.release(db)
      db.close()
    }
    return
  }

  if (cmd === 'bootstrap') {
    const runsRaw = argValue(argv, 'runs')
    const runs = runsRaw ? Number(runsRaw) : 1000
    if (!Number.isFinite(runs) || runs < 1) throw new Error(`--runs 需要正整数，收到 ${runsRaw}`)
    const res = runBootstrap({ dbPath, tsCode: argValue(argv, 'ts') ?? undefined, runs, now })
    console.log('块 bootstrap 完成（只读；不写库）')
    console.log(renderBootstrapMarkdown(res))
    if (hasFlag(argv, 'write')) {
      const outDir = path.join(path.dirname(dbPath), 'phase2')
      fs.mkdirSync(outDir, { recursive: true })
      const jsonPath = path.join(outDir, 'backtest-bootstrap.json')
      const mdPath = path.join(outDir, 'backtest-bootstrap.md')
      fs.writeFileSync(jsonPath, JSON.stringify(res, null, 2), 'utf8')
      fs.writeFileSync(mdPath, `${renderBootstrapMarkdown(res)}\n`, 'utf8')
      console.log(`\n已写入：${jsonPath}\n已写入：${mdPath}`)
      const formalReport = path.join(outDir, 'backtest-report-formal.md')
      if (fs.existsSync(formalReport)) {
        upsertBootstrapSection(formalReport, res)
        console.log(`已补进正式报告统计段：${formalReport}`)
      }
    }
    return
  }

  if (cmd === 'prune-raw') {
    const keepRaw = argValue(argv, 'keep-days')
    const dailyRaw = argValue(argv, 'daily-basic-days')
    const keepDays = keepRaw ? Number(keepRaw) : DEFAULT_KEEP_DAYS
    const dailyBasicKeepDays = dailyRaw ? Number(dailyRaw) : DEFAULT_DAILY_BASIC_KEEP_DAYS
    if (!Number.isFinite(keepDays) || keepDays < 120) throw new Error(`--keep-days 必须 ≥ 120（默认 ${DEFAULT_KEEP_DAYS}），收到 ${keepRaw}`)
    if (!Number.isFinite(dailyBasicKeepDays) || dailyBasicKeepDays < 1) throw new Error(`--daily-basic-days 必须 ≥ 1（默认 ${DEFAULT_DAILY_BASIC_KEEP_DAYS}），收到 ${dailyRaw}`)
    const db = openDb(dbPath)
    try {
      const plan = planRawRetention(db, { keepDays, dailyBasicKeepDays })
      console.log(renderRetentionPlan(plan))
      const res = applyRawRetention(db, dbPath, {
        confirm: hasFlag(argv, 'confirm') && !hasFlag(argv, 'dry-run'),
        keepDays,
        dailyBasicKeepDays,
        now,
        log: (m) => console.log(m),
      })
      console.log(res.message)
      if (!res.applied && !hasFlag(argv, 'confirm')) {
        console.log('提示：未加 --confirm，本次未删除任何数据（保守默认）。')
      }
      if (res.applied) {
        console.log(`  删除明细：${Object.entries(res.deletedByTable).map(([k, n]) => `${k} ${n} 行`).join('，')}`)
        console.log('  回滚：停止应用后用备份文件覆盖权威库（或设置 MACRO_DB_PATH 指向备份），并重启应用/CLI。')
      }
    } finally {
      db.close()
    }
    return
  }

  if (cmd === 'drop-v0') {
    const res = dropProfitV0(dbPath, { confirm: hasFlag(argv, 'confirm'), now })
    console.log(res.message)
    return
  }

  throw new Error(`未知命令 ${cmd}；运行 --help 查看用法`)
}

try {
  main()
} catch (e) {
  console.error('phase2 命令失败：', e instanceof Error ? e.message : String(e))
  process.exitCode = 1
}
