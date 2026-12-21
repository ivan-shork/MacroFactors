import { useMemo } from 'react'
import type { OverviewPayload, V2StatusPayload } from '../../shared/panel-types'
import {
  ADVICE_DISCLAIMER,
  executableLayerLabel,
  v2CriterionBrief,
  v2ReferencePositionCheng,
} from '../../shared/panel-logic'
import EChart from '../charts/EChart'
import { readChartTokens, v2ReferenceCurveOption, v2TrackingCurveOption } from '../charts/chartTheme'
import { Panel, Skeleton, StatusDot } from '../components/ui'

function DecisionTable({ decisions, label }: { decisions: V2StatusPayload['forward']['decisions']; label: string }) {
  if (!decisions.length) {
    return <div className="empty-state">尚无纸面跟踪调仓记录</div>
  }
  return (
    <div style={{ overflowX: 'auto' }}>
      <div className="mini-sub" style={{ padding: '0 20px 6px' }}>
        {label}
      </div>
      <table className="decision-table">
        <thead>
          <tr>
            <th>决策日</th>
            <th className="num">月末恢复前 sleeve</th>
            <th className="num">恢复后 sleeve</th>
            <th>叠加状态</th>
            <th className="num">次日生效权重</th>
            <th className="num">恢复成本</th>
            <th>备注</th>
          </tr>
        </thead>
        <tbody>
          {decisions.map((d) => (
            <tr key={d.asofDate} style={{ cursor: 'default' }}>
              <td className="num nowrap">
                {d.asofDate.slice(0, 4)}-{d.asofDate.slice(4, 6)}-{d.asofDate.slice(6, 8)}
              </td>
              <td className="num">{d.sleeveBefore !== null ? `${(d.sleeveBefore * 100).toFixed(1)}%` : '—'}</td>
              <td className="num">{d.sleeveAfter !== null ? `${(d.sleeveAfter * 100).toFixed(1)}%` : '—'}</td>
              <td>{d.overlayState ? `触发 ×${d.overlayFactor ?? 0.8}` : '未触发'}</td>
              <td className="num">{d.heldPosition !== null ? `${(d.heldPosition * 100).toFixed(0)}%` : '—'}</td>
              <td className="num">{d.resetCost !== null ? `${(d.resetCost * 100).toFixed(3)}%` : '—'}</td>
              <td className="reason-cell" title={d.note ?? ''}>
                {d.note ?? '月末恢复'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ParamsSummary() {
  const rows: Array<[string, string]> = [
    ['基线', '50%，每月最后一个交易日收盘恢复 50%'],
    ['叠加', '沪深300 收盘 < 0.98 × MA200 触发（×0.8）；收盘 ≥ MA200 解除；之间保持'],
    ['执行', 'T+1 收盘（权重滞后 k−2）；成本按日 |ΔW| × 单边 0.10%（期初建仓收一次）'],
    ['资产 / 现金腿', '510300 全收益（上市前沪深300+2%/年）；1Y 国债收益率按自然日/365'],
    ['不含', '任何宏观因子（因子、综合分、档位、滞回都不进入可执行层）'],
  ]
  return (
    <dl className="kv-params">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export default function Position({ overview, v2 }: { overview: OverviewPayload | null; v2: V2StatusPayload | null }) {
  const tokens = useMemo(() => readChartTokens(), [v2?.generatedAt])
  const refCurve = useMemo(
    () => (v2 && v2.reference.monthly.length ? v2ReferenceCurveOption(tokens, v2.reference.monthly) : null),
    [v2, tokens],
  )
  const trackCurve = useMemo(
    () => (v2 && v2.forward.curve.length ? v2TrackingCurveOption(tokens, v2.forward.curve) : null),
    [v2, tokens],
  )
  if (!overview || !v2) {
    return (
      <div className="panel" style={{ padding: 24 }}>
        <Skeleton height={16} width={200} />
        <div style={{ height: 14 }} />
        <Skeleton height={80} />
      </div>
    )
  }
  const mode = v2.panelState.position_mode
  const execLayer = v2.panelState.executable_layer
  const battery = v2.battery
  const forward = v2.forward
  const overlayTriggered = overview.signal.overlayState
  const refCheng = v2ReferencePositionCheng(execLayer, overlayTriggered)
  const monthsDone = v2.forward.monthsDone
  const batteryPassed = battery.status === 'passed'
  const failedLabels = battery.criteria.filter((c) => c.passed === false).map((c) => c.label)
  const trackingFailed = forward.campaign && (forward.campaign.status === 'failed' || forward.campaign.status === 'invalid')

  return (
    <div className="module-enter">
      <div className="grid">
        <Panel
          className="c6"
          title={mode === 'advice' ? '建议仓位' : mode === 'baseline_reference' ? '基线参考' : '研究候选'}
          hint={
            mode === 'research' ? (
              <span className="log-badge">研究候选，未验证</span>
            ) : mode === 'baseline_reference' ? (
              <span className="log-badge">参考，非建议</span>
            ) : (
              <span className="log-badge">纸面跟踪达标 · 已解锁</span>
            )
          }
        >
          <div style={{ padding: '10px 20px 18px' }}>
            {mode === 'research' && (
              <>
                <p className="lead">候选「固定五成 + MA200 叠加」尚未验证：待电池五条判定与 24 个月纸面跟踪达标后才解锁建议形态。</p>
                <p className="note-line">可执行层不含宏观因子，与综合分无关；综合分永远是研究展示。</p>
              </>
            )}
            {mode === 'baseline_reference' && (
              <>
                <div className="ref-position">
                  <span className="ref-num num">{refCheng}</span>
                  <span className="ref-unit">成</span>
                  <span className="ref-def">{executableLayerLabel(execLayer)}</span>
                </div>
                <p className="note-line" style={{ marginTop: 4 }}>
                  可执行层不含宏观因子，与综合分无关。
                </p>
                {batteryPassed ? (
                  <>
                    <p className="lead" style={{ marginTop: 10 }}>
                      电池：①–⑤ 全部通过{execLayer === 'candidate' ? ` · 跟踪进度 ${monthsDone}/24 个月` : ''}
                    </p>
                    {execLayer === 'candidate' && (
                      <div className="progress-bar" role="img" aria-label={`跟踪进度 ${monthsDone}/24 个月`}>
                        <i style={{ width: `${(monthsDone / 24) * 100}%` }} />
                      </div>
                    )}
                    {trackingFailed && (
                      <p className="note-line">
                        {forward.campaign?.status === 'invalid' ? '跟踪无效（覆盖率未达标）' : '跟踪未达标'}：
                        {forward.trackingJudgements.map((j) => j.detail).join(' ')}
                      </p>
                    )}
                    <p className="note-line">解锁条件：24 个月末回撤 &lt; B2、Calmar ≥ B2、覆盖率达标。</p>
                  </>
                ) : (
                  <>
                    <p className="lead" style={{ marginTop: 10 }}>
                      电池未通过：{failedLabels.join('、') || '—'}
                    </p>
                    <p className="note-line">基线参考，非最优策略声明。</p>
                  </>
                )}
              </>
            )}
            {mode === 'advice' && (
              <>
                <div className="hero-main">
                  <span className="hero-num num" style={{ fontSize: 56 }}>
                    {refCheng}
                  </span>
                  <span className="hero-unit">成</span>
                </div>
                <div className="status-row">
                  <span className="state">
                    <StatusDot tone={overlayTriggered ? 'warm' : 'ok'} />
                    {overlayTriggered ? '叠加触发 ×0.8' : '叠加未触发'}
                  </span>
                  <span className="why">固定五成 + MA200 叠加</span>
                </div>
                <p className="note-line">{v2.adviceDisclaimer || ADVICE_DISCLAIMER}</p>
              </>
            )}
            <div className="divider" />
            <ParamsSummary />
          </div>
        </Panel>

        <Panel
          className="c6"
          title={mode === 'advice' ? '验证状态 · 已解锁' : mode === 'baseline_reference' ? '验证状态 · 基线参考' : '验证状态'}
          hint={battery.found ? `运行组 ${battery.groupId}` : '电池未运行'}
        >
          <div style={{ padding: '10px 20px 18px' }}>
            <ul className="judge">
              {battery.criteria.map((c) => (
                <li key={c.criterion} className={c.passed === null ? '' : c.passed ? '' : 'no'}>
                  <span className="mk">{c.passed === null ? '○' : c.passed ? '✓' : '✗'}</span>
                  <span className="jn">{c.label}</span>
                  <span className="jd num" title={c.detail}>
                    {c.passed === null ? '—' : v2CriterionBrief(c.criterion, c.passed, c.detail)}
                  </span>
                </li>
              ))}
              <li className={forward.campaign?.status === 'passed' ? '' : 'no'}>
                <span className="mk">
                  {forward.campaign?.status === 'passed' ? '✓' : forward.campaign ? '✗' : '○'}
                </span>
                <span className="jn">跟踪期（24 个月）</span>
                <span className="jd num">
                  {forward.campaign ? `${monthsDone}/24 · ${forward.campaign.status}` : '未开始'}
                </span>
              </li>
            </ul>
            <div className="divider" />
            <dl className="meta">
              <dt>v1 历史</dt>
              <dd>
                v1 判定 {overview.verdict.passedCount}/{overview.verdict.total} 未通过，综合分不进入仓位路径。
              </dd>
              <dt>解锁条件</dt>
              <dd>电池五条全过 + 24 个月纸面跟踪达标（回撤 &lt; B2、Calmar ≥ B2、覆盖率达标）。</dd>
              {mode === 'advice' && (
                <>
                  <dt>证据</dt>
                  <dd>电池报告 · 跟踪报告 · 年度进度报告</dd>
                </>
              )}
            </dl>
            <p className="page-meta" style={{ marginTop: 10, whiteSpace: 'normal', wordBreak: 'break-word' }}>
              panel_state：position_mode={mode} · executable_layer={execLayer} · battery={battery.status} · forward={v2.panelState.forward_status}
            </p>
          </div>
        </Panel>
      </div>

      <div className="grid">
        <Panel
          className="c5"
          title={
            mode === 'research'
              ? 'B2 静态参考曲线（样本内）'
              : trackCurve
                ? '纸面跟踪净值 · 候选 vs B2'
                : 'B2 静态参考曲线（样本内）'
          }
          hint={
            mode === 'research' || !trackCurve ? (
              <span className="log-badge">静态参考，非建议</span>
            ) : (
              <span className="log-badge">纸面记录，非真实持仓</span>
            )
          }
        >
          {trackCurve && mode !== 'research' ? (
            <div className="traj">
              <EChart option={trackCurve} className="v2-chart-wide" ariaLabel="纸面跟踪净值：候选 vs B2" />
            </div>
          ) : refCurve ? (
            <div className="traj">
              <EChart option={refCurve} className="v2-chart-wide" ariaLabel="B2 静态参考曲线（样本内）" />
            </div>
          ) : (
            <div className="empty-state">尚无电池运行记录</div>
          )}
        </Panel>

        <Panel
          className="c7"
          title="可执行层调仓记录"
          hint={mode === 'advice' ? '纸面跟踪/基线建议' : '纸面跟踪记录'}
        >
          <DecisionTable decisions={forward.decisions} label={mode === 'advice' ? '纸面跟踪/基线建议（非真实持仓）' : '纸面跟踪记录（非真实持仓）'} />
        </Panel>
      </div>

      {mode === 'advice' && (
        <div className="note-line" style={{ marginTop: 12 }}>
          {v2.adviceDisclaimer || ADVICE_DISCLAIMER}
        </div>
      )}
    </div>
  )
}
