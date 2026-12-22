import { useMemo, useState } from 'react'
import { v2CriterionBrief } from '../../shared/panel-logic'
import type {
  BacktestCriterionView,
  BacktestViewPayload,
  MetricSet,
  V1BacktestView,
  V2BacktestView,
  V2StatusPayload,
} from '../../shared/panel-types'
import EChart from '../charts/EChart'
import { backtestCurveOption, readChartTokens, v2TrackingCurveOption, type ChartTokens } from '../charts/chartTheme'
import { ErrorBanner, Panel, Skeleton, StatusDot } from '../components/ui'

const CIRCLED = ['①', '②', '③', '④', '⑤']

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${(v * 100).toFixed(digits)}%`
}

function fmtPctNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return (v * 100).toFixed(digits)
}

function fmtNum(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return v.toFixed(digits)
}

function fmtSignedNum(v: number | null | undefined, digits: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const s = Math.abs(v).toFixed(digits)
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}`
}

function fmtSignedPp(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const s = Math.abs(v * 100).toFixed(digits)
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${s}pp`
}

function fmtPpPlain(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(digits)}`
}

function fmtMonth(d: string | null | undefined): string {
  if (!d) return '—'
  const s = String(d).replace(/-/g, '')
  return s.length >= 6 ? `${s.slice(0, 4)}-${s.slice(4, 6)}` : String(d)
}

function fmtDay(d: string | null | undefined): string {
  if (!d) return '—'
  const s = String(d).replace(/-/g, '')
  return s.length >= 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : String(d)
}

const V1_LOO_NAMES: Record<string, string> = {
  erp: '股债利差 ERP',
  bond_yield_10y_trend: '10Y 国债收益率趋势',
  pmi: 'PMI',
  ppi_yoy: 'PPI 同比',
  margin_sentiment: '两融情绪（反向）',
}

/** v1 正式回测判定行的关键数值摘要（完整 detail 放 title 悬停） */
function v1CriterionBrief(criterion: string, passed: boolean | null, detail: string): string {
  if (passed === null) return '—'
  const d = detail ?? ''
  switch (criterion) {
    case '1_mdd_lt_B2_and_B1': {
      const m = /最大回撤 ([\d.]+%)；B2 ([\d.]+%)；B1 ([\d.]+%)/.exec(d)
      return m ? `${m[1]} < ${m[2]} / ${m[3]}` : passed ? '满足' : '未满足'
    }
    case '2_calmar_gt_B2': {
      const m = /Calmar ([\d.]+)；B2 ([\d.]+)/.exec(d)
      return m ? `${m[1]} ${passed ? '>' : '<'} ${m[2]}` : passed ? '满足' : '未满足'
    }
    case '3_sensitivity_robust': {
      const m = /敏感性 (\d+) 项中未同时满足第 1、2 条的有 (\d+) 项/.exec(d)
      return m ? `${m[1]} 项中 ${m[2]} 项未满足（允许 1 项）` : passed ? '满足' : '未满足'
    }
    case '4_leave_one_out_mdd_lt_B2': {
      const fails: string[] = []
      const re = /去掉 ([^:：]+): MDD ([\d.]+%) ([≥≤<>]) B2/g
      let mm: RegExpExecArray | null
      while ((mm = re.exec(d))) {
        if (mm[3] === '≥' || mm[3] === '>') fails.push(`${V1_LOO_NAMES[mm[1]] ?? mm[1]} ${mm[2]}`)
      }
      return fails.length ? `未满足 ${fails.length} 项：${fails.join('、')}` : passed ? '全部通过' : '未满足'
    }
    case '5_out_of_sample': {
      const m = /最大回撤 ([\d.]+%) vs B2 ([\d.]+%)；Calmar ([\d.]+) vs B2 ([\d.]+)/.exec(d)
      return m ? `Calmar ${m[3]} < ${m[4]}` : passed ? '满足' : '未满足'
    }
    default:
      return d
  }
}

function diffOf(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return a - b
}

function MetricTiles({ primary, label, b2, tokens }: { primary: MetricSet; label: string; b2: MetricSet; tokens: ChartTokens | null }) {
  void tokens
  const dAnn = diffOf(primary.annReturn, b2.annReturn)
  const dMdd = diffOf(primary.mdd, b2.mdd)
  const dCalmar = diffOf(primary.calmar, b2.calmar)
  const dSharpe = diffOf(primary.sharpe, b2.sharpe)
  return (
    <div className="tiles">
      <div className="panel tile">
        <div className="label">年化收益</div>
        <div className="v num">
          {fmtPctNum(primary.annReturn)}
          <small>%</small>
        </div>
        <div className="s">
          {label} <span className="num">{fmtPct(b2.annReturn)}</span> · <span className="num">{fmtSignedPp(dAnn)}</span>
        </div>
      </div>
      <div className="panel tile">
        <div className="label">最大回撤</div>
        <div className="v num">
          {fmtPctNum(primary.mdd)}
          <small>%</small>
        </div>
        <div className="s">
          {label} <span className="num">{fmtPct(b2.mdd)}</span> · <span className="num">{fmtSignedPp(dMdd)}</span>
        </div>
      </div>
      <div className="panel tile">
        <div className="label">Calmar</div>
        <div className="v num">{fmtNum(primary.calmar, 3)}</div>
        <div className="s">
          {label} <span className="num">{fmtNum(b2.calmar, 3)}</span> · <span className="num">{fmtSignedNum(dCalmar, 3)}</span>
        </div>
      </div>
      <div className="panel tile">
        <div className="label">Sharpe</div>
        <div className="v num">{fmtNum(primary.sharpe, 2)}</div>
        <div className="s">
          {label} <span className="num">{fmtNum(b2.sharpe, 2)}</span> · <span className="num">{fmtSignedNum(dSharpe, 2)}</span>
        </div>
      </div>
      <div className="panel tile">
        <div className="label">年换手</div>
        <div className="v num">{fmtNum(primary.annualTurnover, 2)}</div>
        <div className="s">
          {label} <span className="num">{fmtNum(b2.annualTurnover, 2)}</span> · 平均仓位 <span className="num">{fmtPct(primary.avgPosition, 1)}</span>
        </div>
      </div>
      <div className="panel tile">
        <div className="label">成本拖累</div>
        <div className="v num">
          {fmtPctNum(primary.costDrag)}
          <small>%</small>
        </div>
        <div className="s">
          {label} <span className="num">{fmtPct(b2.costDrag)}</span> · 月胜率 <span className="num">{fmtPct(primary.monthlyWinRate, 1)}</span>
        </div>
      </div>
    </div>
  )
}

function JudgeList({ criteria }: { criteria: BacktestCriterionView[] }) {
  return (
    <ul className="judge bt-judge">
      {criteria.map((c, i) => (
        <li key={c.criterion} className={c.passed === null ? '' : c.passed ? '' : 'no'}>
          <span className="mk">{c.passed === null ? '○' : c.passed ? '✓' : '✗'}</span>
          <span className="jn">
            {CIRCLED[i] ?? ''}
            {CIRCLED[i] ? ' ' : ''}
            {c.label}
          </span>
          <span className="jd num" title={c.detail}>
            {c.passed === null ? '—' : v2CriterionBrief(c.criterion, c.passed, c.detail)}
          </span>
        </li>
      ))}
    </ul>
  )
}

function CiStrip({
  title,
  low,
  high,
  point,
  threshold,
  thresholdLabel,
  pointLabel,
}: {
  title: string
  low: number | null
  high: number | null
  point: number | null
  threshold: number
  thresholdLabel: string
  pointLabel: string
}) {
  const values = [low, high, point, threshold].filter((v): v is number => v !== null && Number.isFinite(v))
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = Math.max(max - min, 1e-6)
  const lo = min - span * 0.15
  const hi = max + span * 0.15
  const X = (v: number) => ((v - lo) / (hi - lo)) * 440
  const hasInterval = low !== null && high !== null
  const fmt = (v: number) => (v === 0 ? '0' : fmtPpPlain(v, 2))
  return (
    <div className="ci-wrap">
      <div className="ci-title">{title}</div>
      <svg className="ci" viewBox="0 0 440 86" role="img" aria-label={`${title}：区间 ${fmt(low ?? 0)} 到 ${fmt(high ?? 0)}，点估计 ${fmt(point ?? 0)}`}>
        <line x1="0" y1="46" x2="440" y2="46" stroke="rgba(255,255,255,.10)" strokeWidth="1" />
        <line x1={X(threshold)} y1="36" x2={X(threshold)} y2="56" stroke="var(--warm-3)" strokeWidth="1" />
        <text x={X(threshold)} y="68" textAnchor="middle">
          {thresholdLabel}
        </text>
        {hasInterval && <line x1={X(low as number)} y1="46" x2={X(high as number)} y2="46" stroke="var(--text-2)" strokeWidth="2" />}
        {hasInterval && (
          <>
            <text x={X(low as number)} y="36" textAnchor="middle">
              {fmt(low as number)}
            </text>
            <text x={X(high as number)} y="36" textAnchor="middle">
              {fmt(high as number)}
            </text>
          </>
        )}
        {point !== null && <circle cx={X(point)} cy="46" r="4" fill="var(--bg-1)" stroke="var(--text-1)" strokeWidth="1.5" />}
        {point !== null && (
          <text x={X(point)} y="68" textAnchor="middle">
            {pointLabel}
          </text>
        )}
      </svg>
    </div>
  )
}

function ForwardPanel({
  forward,
  mode,
  trackCurve,
}: {
  forward: V2StatusPayload['forward'] | undefined
  mode: 'research' | 'baseline_reference' | 'advice'
  trackCurve: ReturnType<typeof v2TrackingCurveOption> | null
}) {
  const monthsDone = forward?.monthsDone ?? 0
  const campaign = forward?.campaign ?? null
  const startMonth = campaign?.startMonth ?? '2027-01'
  const endMonth = campaign?.endMonth ?? '2028-12'
  const progressPct = Math.max(0, Math.min(100, (monthsDone / 24) * 100))
  const failedNotes = (forward?.trackingJudgements ?? []).map((j) => j.detail)
  const failed = campaign && (campaign.status === 'failed' || campaign.status === 'invalid')

  return (
    <Panel
      title="向前跟踪 · 纸面记录"
      hint={
        mode === 'research' ? (
          <span className="trk-state">
            <StatusDot tone="ok" />
            未开始
          </span>
        ) : mode === 'advice' ? (
          <span className="trk-state">
            <StatusDot tone="ok" />
            已达标
          </span>
        ) : (
          <span className="trk-state">
            <StatusDot tone={failed ? 'warn' : 'ok'} />
            {failed ? '未达标' : '进行中'}
          </span>
        )
      }
    >
      <div className="panel-body">
        {mode === 'research' ? (
          <dl className="meta">
            <dt>起点</dt>
            <dd>需先通过电池</dd>
            <dt>解锁</dt>
            <dd>电池五条全过 + 24 个月跟踪达标</dd>
          </dl>
        ) : (
          <>
            <dl className="meta">
              <dt>进度</dt>
              <dd>
                <span className="progress">
                  <span className="bar">
                    <i style={{ width: `${progressPct}%` }} />
                  </span>
                  <span className="n num">
                    {monthsDone} / 24 个月
                  </span>
                </span>
              </dd>
              <dt>窗口</dt>
              <dd className="num">
                {fmtMonth(startMonth)} ~ {fmtMonth(endMonth)}
              </dd>
              <dt>解锁</dt>
              <dd>24 个月末：回撤 &lt; B2、Calmar ≥ B2、覆盖率 ≥ 95% 且无 &gt; 5 个连续交易日缺口</dd>
            </dl>
            {failed && (
              <div className="trk-empty">
                跟踪{campaign?.status === 'invalid' ? '无效（覆盖率未达标）' : '未达标'}：{failedNotes.join(' ') || '未达标'}
              </div>
            )}
            {trackCurve ? (
              <div className="trk-chart">
                <div className="mini-sub">跟踪净值 · 候选 vs B2 · 纸面记录，非真实持仓</div>
                <EChart option={trackCurve} className="bt-track-chart" ariaLabel="纸面跟踪净值：候选 vs B2" />
              </div>
            ) : (
              <div className="trk-empty">
                {mode === 'advice'
                  ? '跟踪达标，建议仓位已解锁；本建议基于纸面跟踪，统计效力弱，通过是必要非充分条件。'
                  : `首个决策月 ${fmtMonth(startMonth)}，届时逐日追加纸面记录；非真实持仓。`}
              </div>
            )}
          </>
        )}
      </div>
    </Panel>
  )
}

function V2Section({
  v2,
  v2Status,
  mode,
  tokens,
}: {
  v2: V2BacktestView
  v2Status: V2StatusPayload | null
  mode: 'research' | 'baseline_reference' | 'advice'
  tokens: ChartTokens
}) {
  const showData = v2.found && mode !== 'research'
  const curveOption = useMemo(
    () => (showData && v2.curve ? backtestCurveOption(tokens, v2.curve) : null),
    [showData, v2.curve, tokens],
  )
  const trackCurve = useMemo(
    () => (v2Status && v2Status.forward.curve.length ? v2TrackingCurveOption(tokens, v2Status.forward.curve) : null),
    [v2Status, tokens],
  )
  const bootstrap = v2.bootstrap
  const freezeDate = v2.createdAt ? v2.createdAt.slice(0, 10) : '2026-12-21'
  const meta = v2.metrics

  return (
    <section>
      <div className="grid">
        <Panel
          className="c7"
          title="判定 · v2 电池"
          hint={
            v2.found ? (
              <span>
                样本内 {fmtDay(v2.windowStart)} ~ {fmtDay(v2.windowEnd)} · 运行组 {v2.groupId}
              </span>
            ) : (
              <span>尚未运行</span>
            )
          }
        >
          <div className="panel-body">
            {!showData ? (
              <>
                <ul className="judge bt-judge">
                  {v2.criteria.map((c, i) => (
                    <li key={c.criterion}>
                      <span className="mk">○</span>
                      <span className="jn">
                        {CIRCLED[i]} {c.label}
                      </span>
                      <span className="jd">—</span>
                    </li>
                  ))}
                </ul>
                <div className="judge-sum">
                  <span className="mk">○</span>
                  <span>
                    <b>电池未运行</b> · 候选尚未验证，面板不给仓位建议
                  </span>
                </div>
              </>
            ) : (
              <>
                <JudgeList criteria={v2.criteria} />
                <div className={`judge-sum${v2.passed ? '' : ' no'}`}>
                  <span className="mk">{v2.passed ? '✓' : '✗'}</span>
                  <span>
                    <b>
                      汇总 v2_battery_passed：{v2.passedCount} / {v2.total} {v2.passed ? '通过' : '未通过'}
                    </b>{' '}
                    ·{' '}
                    {v2.passed
                      ? '可执行层 = 候选，进入 24 个月纸面跟踪'
                      : '按 factor-spec-v2 退回纯固定五成（B2），禁止调参重测'}
                  </span>
                </div>
                {bootstrap && (
                  <p className="judge-note">
                    备注 ④：补块口径按澄清件 01 固定为引擎口径（逐块抽到填满 N、末块截断）。年化差下界 {fmtPpPlain(bootstrap.annLow, 2)}pp，距阈值 −1.00pp 余量{' '}
                    {bootstrap.annMargin !== null ? (bootstrap.annMargin * 100).toFixed(2) : '—'}pp；优势薄、对口径敏感，由 24 个月跟踪作真正验证。
                    <span className="src">来源：factor-spec-v2-clarification-01.md</span>
                  </p>
                )}
              </>
            )}
            <dl className="meta" style={{ marginTop: 10 }}>
              <dt>候选</dt>
              <dd>
                固定五成 + MA200 叠加（收盘 &lt; 0.98 × MA200 时 ×0.8，次日生效）
                <span className="muted"> · 不含任何宏观因子</span>
              </dd>
              <dt>参数</dt>
              <dd>factor-spec-v2 冻结参数 · {freezeDate}</dd>
            </dl>
          </div>
        </Panel>
        <div className="c5 stack">
          <Panel className="notice">
            <div className="panel-body">
              <h3>样本外纪律</h3>
              <p>2024-01-02 ~ 2026-11-30 已被 v1 正式回测消耗，对 v2 不是干净样本外。v2 禁止在这段数据上重跑可执行层验证、用其结果选参，或把它宣称为 v2 的样本外证据。</p>
              <p>v2 的干净验证只有两条：样本内电池 + 2027 年起的 24 个月向前跟踪。</p>
            </div>
          </Panel>
          <ForwardPanel forward={v2Status?.forward} mode={mode} trackCurve={showData ? trackCurve : null} />
        </div>
      </div>

      {showData && meta && curveOption ? (
        <>
          <div className="grid">
            <Panel className="c8" title="净值与回撤 · 候选 vs B1 / B2 / B3" hint="主段 510300 全收益 · 月末口径 · 悬停看当月数值">
              <div className="traj">
                <EChart option={curveOption} className="bt-chart" ariaLabel="净值与回撤曲线（月末口径）" />
              </div>
            </Panel>
            <div className="c4">
              <MetricTiles primary={meta.candidate} label="B2" b2={meta.B2} tokens={tokens} />
            </div>
          </div>

          <div className="grid">
            <Panel className="c7" title="敏感性汇总" hint="10 项，每次只改一项；各与同窗 B2 比：回撤更小且 Calmar 更高">
              <div className="panel-body">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>改动</th>
                      <th className="num">候选回撤</th>
                      <th className="num">候选 Calmar</th>
                      <th className="num">B2 回撤</th>
                      <th className="num">B2 Calmar</th>
                      <th className="num">满足</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v2.sensitivity.map((s) => (
                      <tr key={s.id}>
                        <td className="num dim">{s.rank}</td>
                        <td>{s.label}</td>
                        <td className="num">{fmtPct(s.candidateMdd)}</td>
                        <td className="num">{fmtNum(s.candidateCalmar, 3)}</td>
                        <td className="num dim">{fmtPct(s.b2Mdd)}</td>
                        <td className="num dim">{fmtNum(s.b2Calmar, 3)}</td>
                        <td className={`num ${s.passed ? 'ok' : 'no'}`}>{s.passed ? '✓' : '✗'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
            <div className="c5 stack">
              <Panel title="bootstrap 90% 置信区间" hint="候选 − B2 · 季度块 32 块 · 1000 次 · 种子 20261221">
                <div className="panel-body">
                  {bootstrap ? (
                    <>
                      <CiStrip
                        title="年化差（要求下界 ≥ −1.00pp）"
                        low={bootstrap.annLow}
                        high={bootstrap.annHigh}
                        point={bootstrap.pointAnnDiff}
                        threshold={bootstrap.annThreshold}
                        thresholdLabel={fmtPpPlain(bootstrap.annThreshold, 2)}
                        pointLabel={`点估计 ${fmtPpPlain(bootstrap.pointAnnDiff, 2)}pp`}
                      />
                      <CiStrip
                        title="回撤差（要求上界 < 0）"
                        low={bootstrap.mddLow}
                        high={bootstrap.mddHigh}
                        point={bootstrap.pointMddDiff}
                        threshold={bootstrap.mddThreshold}
                        thresholdLabel="0"
                        pointLabel={`点估计 ${fmtPpPlain(bootstrap.pointMddDiff, 2)}pp`}
                      />
                    </>
                  ) : (
                    <div className="empty-state">尚无 bootstrap 统计记录</div>
                  )}
                </div>
              </Panel>
              <Panel title="换标的复核" hint="主段同窗口 · 回撤 < B2 且 < B1、Calmar > B2">
                <div className="panel-body">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>标的</th>
                        <th className="num">候选回撤</th>
                        <th className="num">B2 回撤</th>
                        <th className="num">候选 Calmar</th>
                        <th className="num">B2 Calmar</th>
                        <th className="num">满足</th>
                      </tr>
                    </thead>
                    <tbody>
                      {v2.tickerSwitch.map((t) => (
                        <tr key={t.tsCode}>
                          <td>{t.label}</td>
                          <td className="num">{fmtPct(t.candidateMdd)}</td>
                          <td className="num dim">{fmtPct(t.b2Mdd)}</td>
                          <td className="num">{fmtNum(t.candidateCalmar, 3)}</td>
                          <td className="num dim">{fmtNum(t.b2Calmar, 3)}</td>
                          <td className={`num ${t.passed ? 'ok' : 'no'}`}>{t.passed ? '✓' : '✗'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {v2.extended && (
                    <p className="judge-note">
                      扩展段 {v2.extendedWindow ?? ''}（只报告，不进判定）：候选年化 {fmtPct(v2.extended.candidate.annReturn)}、回撤{' '}
                      {fmtPct(v2.extended.candidate.mdd)}、Calmar {fmtNum(v2.extended.candidate.calmar, 3)}；B2 {fmtPct(v2.extended.B2.annReturn)}、
                      {fmtPct(v2.extended.B2.mdd)}、{fmtNum(v2.extended.B2.calmar, 3)}。
                    </p>
                  )}
                </div>
              </Panel>
            </div>
          </div>
        </>
      ) : (
        <div className="grid">
          <div className="panel c12 empty-state">
            <b>v2 电池尚未运行</b>
            运行后在此展示净值与回撤、指标卡、敏感性汇总、bootstrap 与换标的复核。
          </div>
        </div>
      )}
    </section>
  )
}

function V1Section({ v1, tokens }: { v1: V1BacktestView; tokens: ChartTokens }) {
  const curveOption = useMemo(
    () =>
      v1.curve
        ? backtestCurveOption(tokens, v1.curve, {
            oosStartMonth: v1.oosStartMonth,
            oosLabel: `样本外 ${fmtMonth(v1.oosStart)} ~ ${fmtMonth(v1.oosEnd)}（已被 v1 消耗）`,
          })
        : null,
    [v1, tokens],
  )
  if (!v1.found) {
    return (
      <div className="grid">
        <div className="panel c12 empty-state">
          <b>尚无 v1 正式回测记录</b>
          正式回测运行后在此展示判定、净值与敏感性汇总。
        </div>
      </div>
    )
  }
  const meta = v1.metrics
  const oos = v1.oosMetrics
  const oosMddLt = oos ? oos.main.mdd !== null && oos.B2.mdd !== null && oos.main.mdd < oos.B2.mdd : false
  const oosCalmarGt = oos ? oos.main.calmar !== null && oos.B2.calmar !== null && oos.main.calmar > oos.B2.calmar : false
  const b2BaseMdd = meta?.B2.mdd ?? null

  return (
    <section>
      <div className="banner bt-banner">
        <b>历史记录 · v1 方案已停用</b>
        <span>
          v1（综合分 → 档位 → 仓位）正式回测五条判定 {v1.passedCount} 通过 {v1.total - v1.passedCount} 未通过。此页只用于解释 v1 失败原因，不作为任何现行建议的依据。
        </span>
      </div>

      <div className="grid">
        <Panel className="c7" title="判定 · v1 正式回测" hint={`五因子主回测段 · 运行组 ${v1.groupId}`}>
          <div className="panel-body">
            <ul className="judge bt-judge">
              {v1.criteria.map((c) => (
                <li key={c.criterion} className={c.passed === null ? '' : c.passed ? '' : 'no'}>
                  <span className="mk">{c.passed === null ? '○' : c.passed ? '✓' : '✗'}</span>
                  <span className="jn">{c.label}</span>
                  <span className="jd num" title={c.detail}>
                    {v1CriterionBrief(c.criterion, c.passed, c.detail)}
                  </span>
                </li>
              ))}
            </ul>
            <div className={`judge-sum${v1.verdictPassed ? '' : ' no'}`}>
              <span className="mk">{v1.verdictPassed ? '✓' : '✗'}</span>
              <span>
                <b>
                  汇总 verdict_main_passed：{v1.verdictPassed ? '通过' : '未通过'}（{v1.passedCount} / {v1.total}）
                </b>{' '}
                · 面板不得按 v1 综合分给仓位建议
              </span>
            </div>
            <p className="judge-note">
              {v1.weightPerturb
                ? `权重扰动：${v1.weightPerturb.runs} 次中 ${v1.weightPerturb.passed} 次满足（要求 ≥ ${v1.weightPerturb.required}）。`
                : ''}
              口径与局限：历史数据为修订终值；两年样本外只测一次，不用于改参数。<span className="src">来源：17-正式回测报告.md</span>
            </p>
          </div>
        </Panel>
        <div className="c5 stack">
          <Panel title={`样本外 ${fmtMonth(v1.oosStart)} ~ ${fmtMonth(v1.oosEnd)}`} hint="已被 v1 消耗">
            <div className="panel-body">
              {oos ? (
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th className="num">v1 主策略</th>
                      <th className="num">B2 固定五成</th>
                      <th className="num">判定</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>最大回撤</td>
                      <td className="num">{fmtPct(oos.main.mdd)}</td>
                      <td className="num dim">{fmtPct(oos.B2.mdd)}</td>
                      <td className={`num ${oosMddLt ? 'ok' : 'no'}`}>{oosMddLt ? '✓ 更小' : '✗ 更大'}</td>
                    </tr>
                    <tr>
                      <td>Calmar</td>
                      <td className="num">{fmtNum(oos.main.calmar, 3)}</td>
                      <td className="num dim">{fmtNum(oos.B2.calmar, 3)}</td>
                      <td className={`num ${oosCalmarGt ? 'ok' : 'no'}`}>{oosCalmarGt ? '✓ 更高' : '✗ 更低'}</td>
                    </tr>
                    <tr>
                      <td>年化收益</td>
                      <td className="num">{fmtPct(oos.main.annReturn)}</td>
                      <td className="num dim">{fmtPct(oos.B2.annReturn)}</td>
                      <td className="num dim">—</td>
                    </tr>
                  </tbody>
                </table>
              ) : (
                <div className="empty-state">尚无样本外记录</div>
              )}
            </div>
          </Panel>
          <Panel className="notice">
            <div className="panel-body">
              <h3>为什么 v1 停用</h3>
              <p>
                v1 宏观档位择时相对固定五成无可检出优势；唯一边际显著成分是 MA200 叠加。v2 据此把可执行层简化为「固定五成 + MA200 叠加」候选，宏观综合分退出仓位路径，保留为研究仪表盘。
              </p>
            </div>
          </Panel>
        </div>
      </div>

      <div className="grid">
        <Panel className="c8" title="净值与回撤 · v1 主策略 vs B1 / B2 / B3" hint="样本内 + 样本外（已消耗）· 月末口径 · 悬停看当月数值">
          {curveOption ? (
            <div className="traj">
              <EChart option={curveOption} className="bt-chart" ariaLabel="v1 净值与回撤曲线（月末口径）" />
            </div>
          ) : (
            <div className="empty-state">尚无 v1 月度收益记录</div>
          )}
        </Panel>
        <div className="c4">
          {meta ? (
            <MetricTiles primary={meta.main} label="B2" b2={meta.B2} tokens={tokens} />
          ) : (
            <div className="panel empty-state">尚无指标记录</div>
          )}
        </div>
      </div>

      <div className="grid">
        <Panel className="c7" title="敏感性汇总" hint="11 项，每次只改一项；各与同窗 B2 比">
          <div className="panel-body">
            <table className="tbl">
              <thead>
                <tr>
                  <th>改动</th>
                  <th className="num">回撤</th>
                  <th className="num">Calmar</th>
                  <th className="num">B2 回撤</th>
                  <th className="num">B2 Calmar</th>
                  <th className="num">满足</th>
                </tr>
              </thead>
              <tbody>
                {v1.sensitivity.map((s) => (
                  <tr key={s.id}>
                    <td>{s.label}</td>
                    <td className="num">{fmtPct(s.mainMdd)}</td>
                    <td className="num">{fmtNum(s.mainCalmar, 3)}</td>
                    <td className="num dim">{fmtPct(s.b2Mdd)}</td>
                    <td className="num dim">{fmtNum(s.b2Calmar, 3)}</td>
                    <td className={`num ${s.passed ? 'ok' : 'no'}`}>{s.passed ? '✓' : '✗'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <div className="c5 stack">
          <Panel title="逐因子删除" hint={`去掉一个因子后重跑；与 B2 回撤 ${fmtPct(b2BaseMdd)} 比`}>
            <div className="panel-body">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>去掉</th>
                    <th className="num">回撤</th>
                    <th className="num">Calmar</th>
                    <th className="num">年化</th>
                    <th className="num">回撤 &lt; B2</th>
                  </tr>
                </thead>
                <tbody>
                  {v1.leaveOneOut.map((l) => (
                    <tr key={l.removed}>
                      <td>{l.removedNameZh}</td>
                      <td className="num">{fmtPct(l.mdd)}</td>
                      <td className="num">{fmtNum(l.calmar, 3)}</td>
                      <td className="num">{fmtPct(l.annReturn)}</td>
                      <td className={`num ${l.passed ? 'ok' : 'no'}`}>{l.passed ? '✓' : '✗'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      </div>
    </section>
  )
}

export default function Backtest({
  payload,
  v2Status,
  loading,
  error,
  onRetry,
}: {
  payload: BacktestViewPayload | null
  v2Status: V2StatusPayload | null
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  const [group, setGroup] = useState<'v2' | 'v1'>('v2')
  const tokens = useMemo(() => readChartTokens(), [payload?.generatedAt])
  const mode = v2Status?.panelState.position_mode ?? 'research'

  if (error && !payload) return <ErrorBanner message={error} onRetry={onRetry} />
  if (!payload) {
    return (
      <div className="grid">
        <div className="panel c7" style={{ padding: 24 }}>
          <Skeleton height={16} width={180} />
          <div style={{ height: 14 }} />
          <Skeleton height={12} />
          <div style={{ height: 8 }} />
          <Skeleton height={12} />
          <div style={{ height: 8 }} />
          <Skeleton height={12} />
        </div>
        <div className="panel c5" style={{ padding: 24 }}>
          <Skeleton height={14} width={120} />
          <div style={{ height: 14 }} />
          <Skeleton height={90} />
        </div>
      </div>
    )
  }

  const forwardRecorded = (v2Status?.forward.monthsDone ?? 0) > 0

  return (
    <div className="module-enter">
      <div className="bt-toolbar">
        <span className="tag">真实回测数据 · {payload.generatedAt.slice(0, 10)}</span>
        <div className="segmented" role="group" aria-label="结果分组">
          <button type="button" aria-pressed={group === 'v2'} onClick={() => setGroup('v2')}>
            v2 电池
          </button>
          <button type="button" aria-pressed={group === 'v1'} onClick={() => setGroup('v1')}>
            v1 正式回测
          </button>
        </div>
      </div>

      {group === 'v2' ? (
        <V2Section v2={payload.v2} v2Status={v2Status} mode={mode} tokens={tokens} />
      ) : (
        <V1Section v1={payload.v1} tokens={tokens} />
      )}

      <div className="bt-foot">
        <span>验证记录，不构成投资建议；历史回测不保证未来表现。</span>
        <span>
          本页数值为真实回测结果（{payload.generatedAt.slice(0, 10)}）；
          {forwardRecorded ? `向前跟踪已记录 ${v2Status?.forward.monthsDone ?? 0} 个月。` : '向前跟踪尚无记录。'}
        </span>
      </div>
      {loading && <div className="sr-only">加载中</div>}
    </div>
  )
}
