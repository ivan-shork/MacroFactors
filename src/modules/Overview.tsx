import { useMemo } from 'react'
import type { MarketTempPayload, OverviewPayload, V2CriterionView, V2StatusPayload } from '../../shared/panel-types'
import {
  ADVICE_DISCLAIMER,
  executableLayerLabel,
  fmtScore,
  fmtSigned,
  v2CriterionBrief,
  v2ReferencePositionCheng,
} from '../../shared/panel-logic'
import EChart from '../charts/EChart'
import { readChartTokens, v2ReferenceCurveOption, v2TrackingCurveOption } from '../charts/chartTheme'
import { ErrorBanner, Panel, Skeleton, StatusDot } from '../components/ui'

function toneDot(tone: string): 'cold' | 'warm' | 'neutral' {
  return tone === 'cold' ? 'cold' : tone === 'warm' ? 'warm' : 'neutral'
}

function BatteryList({ criteria, showValues }: { criteria: V2CriterionView[]; showValues: boolean }) {
  return (
    <ul className="judge">
      {criteria.map((c) => (
        <li key={c.criterion} className={c.passed === null ? '' : c.passed ? '' : 'no'}>
          <span className="mk">{c.passed === null ? '○' : c.passed ? '✓' : '✗'}</span>
          <span className="jn">{c.label}</span>
          <span className="jd num" title={c.detail}>
            {c.passed === null ? '—' : showValues ? v2CriterionBrief(c.criterion, c.passed, c.detail) : ''}
          </span>
        </li>
      ))}
    </ul>
  )
}

function SimpleGauge({ positionCheng, candidate }: { positionCheng: number; candidate: boolean }) {
  const pct = Math.max(0, Math.min(100, positionCheng * 10))
  return (
    <div className="gauge">
      <div className="gauge-track" role="img" aria-label={`仓位仪表：0 到 10 成；常态 5 成${candidate ? '，叠加触发 4 成' : ''}；当前 ${positionCheng} 成`}>
        <i className="gauge-line" />
        {candidate && <i className="gauge-tick" style={{ left: '40%' }} />}
        <i className="gauge-tick" style={{ left: '50%' }} />
        <i className="gauge-dot" style={{ left: `${pct}%` }} />
      </div>
      <div className="gauge-legend">
        <span>
          <i className="gauge-sw" />
          5 成 · 常态
        </span>
        {candidate && (
          <span>
            <i className="gauge-sw" />
            4 成 · 叠加触发
          </span>
        )}
        <span className="gauge-range">0 — 10 成</span>
      </div>
    </div>
  )
}

export default function Overview({
  payload,
  v2,
  market,
  loading,
  error,
  onRetry,
  onOpenMarket,
}: {
  payload: OverviewPayload | null
  v2: V2StatusPayload | null
  market: MarketTempPayload | null
  loading: boolean
  error: string | null
  onRetry: () => void
  onOpenMarket: () => void
}) {
  const tokens = useMemo(() => readChartTokens(), [payload?.generatedAt])
  // 三种形态只读后端 panel_state.position_mode（前端不自行判断、不提供开关；缺省 research）
  const stateMode = v2?.panelState.position_mode ?? 'research'

  const refCurveOption = useMemo(
    () => (v2 && v2.reference.monthly.length ? v2ReferenceCurveOption(tokens, v2.reference.monthly) : null),
    [v2, tokens],
  )
  const trackingCurveOption = useMemo(
    () => (v2 && v2.forward.curve.length ? v2TrackingCurveOption(tokens, v2.forward.curve) : null),
    [v2, tokens],
  )

  if (error && !payload) {
    return <ErrorBanner message={error} onRetry={onRetry} />
  }
  if (!payload) {
    return (
      <div className="grid">
        <div className="panel c12" style={{ padding: 24 }}>
          <Skeleton height={16} width={160} />
          <div style={{ height: 16 }} />
          <Skeleton height={90} width="38%" />
          <div style={{ height: 24 }} />
          <Skeleton height={12} width="70%" />
        </div>
        <div className="panel c7" style={{ padding: 24 }}>
          <Skeleton height={12} width="30%" />
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} style={{ marginTop: 14 }}>
              <Skeleton height={10} />
            </div>
          ))}
        </div>
        <div className="panel c5" style={{ padding: 24 }}>
          <Skeleton height={12} width="40%" />
          <div style={{ height: 14 }} />
          <Skeleton height={180} />
        </div>
      </div>
    )
  }

  const { signal, factors, contributions, consistency, freshnessDetail, reasons, quickTiles } = payload
  const battery = v2?.battery
  const forward = v2?.forward
  const execLayer = v2?.panelState.executable_layer ?? 'candidate'
  const overlayTriggered = signal.overlayState
  const refCheng = v2ReferencePositionCheng(execLayer, overlayTriggered)
  const monthsDone = v2?.forward.monthsDone ?? 0
  const batteryPassed = battery?.status === 'passed'
  const temperature = signal.temperature
  const tempTone = signal.temperatureTone
  const pctPos = signal.score !== null ? Math.max(0, Math.min(100, signal.score)) : 50
  const medianPos = signal.scoreMedian5y !== null ? Math.max(0, Math.min(100, signal.scoreMedian5y)) : 50
  const v1 = payload.verdict

  const rightKind: 'candidate-research' | 'tracking' | 'static' =
    stateMode === 'research' ? 'candidate-research' : forward && forward.curve.length > 0 ? 'tracking' : 'static'

  const failedLabels = (battery?.criteria ?? []).filter((c) => c.passed === false).map((c) => c.label)
  const trackingNotes = (forward?.trackingJudgements ?? []).map((j) => j.detail)
  const trackingSummary =
    trackingNotes.find((t) => t.includes('覆盖')) ?? trackingNotes[0] ?? '跟踪期未达标'

  const scoreHero = (
    <>
      <div className="label">综合分</div>
      <div className="hero-main">
        <span className="hero-num num">{fmtScore(signal.score)}</span>
        <span className="hero-unit num">/ 100</span>
      </div>
      <div className="status-row">
        <span className="state">
          <StatusDot tone={toneDot(tempTone)} />
          {temperature ?? '—'}
        </span>
        <span className="why">
          {signal.scorePercentile5y !== null && (
            <>
              近 5 年第 <b className="num">{Math.round(signal.scorePercentile5y)}</b> 百分位
            </>
          )}
          {signal.scorePercentile5y !== null && signal.z !== null ? ' · ' : ''}
          {signal.z !== null && (
            <>
              Z <b className="num">{fmtSigned(signal.z, 2)}σ</b>
            </>
          )}
        </span>
      </div>
      <div className="track-row track-lg num">
        <span>0</span>
        <div
          className="track"
          role="img"
          aria-label={`综合分 ${fmtScore(signal.score)}，近 5 年中位数 ${signal.scoreMedian5y !== null ? Math.round(signal.scoreMedian5y) : '—'}`}
        >
          <i className="track-line" />
          <i className="track-tick" style={{ left: `${medianPos}%` }} />
          <i className="track-dot" style={{ left: `${pctPos}%` }} />
        </div>
        <span>100</span>
      </div>
      <div className="track-cap">
        竖线为近 5 年中位数 {signal.scoreMedian5y !== null ? Math.round(signal.scoreMedian5y) : '—'}
        {signal.scoreHistoryCount5y ? `（${signal.scoreHistoryCount5y} 个决策日）` : ''}
      </div>
      <div className="note-line">「{temperature ?? '—'}」是综合分在近 5 年分布中的位置描述，不映射仓位。</div>
    </>
  )

  const whyCard = (
    <>
      <div className="label">为什么</div>
      <p className="lead">{reasons.lead}</p>
      <ul className="reasons">
        {reasons.items.map((it) => (
          <li key={it.factorName}>
            <StatusDot tone={toneDot(it.tone)} />
            <span className="name">{it.nameZh}</span>
            <span className="val num" title={`${it.valueText} · ${it.percentileText}`}>
              {it.valueText}
            </span>
            <span className="pct num">{it.percentileText}</span>
            <span className={`eff ${it.tone}`}>{it.effect}</span>
          </li>
        ))}
      </ul>
      <div className="divider" />
      <dl className="meta">
        <dt>信号一致性</dt>
        <dd>
          <span className="num">{consistency.long}</span> 多 / <span className="num">{consistency.short}</span> 空 /{' '}
          <span className="num">{consistency.neutral}</span> 中性
        </dd>
        <dt>数据新鲜度</dt>
        <dd>
          <span className="num">
            {freshnessDetail.available}/{freshnessDetail.total}
          </span>{' '}
          因子可用
          {freshnessDetail.note && <span className="muted"> · {freshnessDetail.note}</span>}
        </dd>
      </dl>
    </>
  )

  return (
    <div className="module-enter">
      {error && <ErrorBanner message={error} onRetry={onRetry} />}
      <div className="grid">
        <div className="panel c12 hero">
          {/* 列 1–4：主角 */}
          <div className="zone c4">
            {stateMode === 'advice' ? (
              <>
                <div className="label">建议仓位</div>
                <div className="hero-main">
                  <span className="hero-num num">{refCheng}</span>
                  <span className="hero-unit">成</span>
                </div>
                <div className="status-row">
                  <span className="state">
                    <StatusDot tone={overlayTriggered ? 'warm' : 'ok'} />
                    {overlayTriggered ? '叠加触发 ×0.8' : '叠加未触发'}
                  </span>
                  <span className="why">固定五成 + MA200 叠加</span>
                </div>
                <SimpleGauge positionCheng={refCheng} candidate={execLayer === 'candidate'} />
                <div className="note-line">{v2?.adviceDisclaimer || ADVICE_DISCLAIMER}</div>
              </>
            ) : (
              scoreHero
            )}
          </div>

          {/* 列 5–8：验证状态 / 基线参考卡 */}
          <div className="zone c4">
            {stateMode === 'research' && (
              <>
                <div className="v-head">
                  <span className="label">验证状态</span>
                  <span className="v-state">
                    <StatusDot tone="ok" />
                    <span className="muted">电池未运行</span>
                  </span>
                </div>
                <p className="lead">候选「固定五成 + MA200 叠加」尚未验证，面板不给仓位建议。</p>
                <BatteryList
                  criteria={
                    battery?.criteria ?? [
                      { criterion: 'v2_1_mdd_lt_B2_and_B1', label: '主段回撤 < B2 且 < B1', passed: null, detail: '' },
                      { criterion: 'v2_2_calmar_gt_B2', label: '主段 Calmar > B2', passed: null, detail: '' },
                      { criterion: 'v2_3_sensitivity_robust', label: '敏感性稳健（10 项）', passed: null, detail: '' },
                      { criterion: 'v2_4_bootstrap', label: 'bootstrap', passed: null, detail: '' },
                      { criterion: 'v2_5_ticker_switch', label: '换标的复核', passed: null, detail: '' },
                    ]
                  }
                  showValues={false}
                />
                <div className="divider" />
                <dl className="meta">
                  <dt>跟踪期</dt>
                  <dd>未开始 · 需先通过电池</dd>
                  <dt>解锁条件</dt>
                  <dd>电池五条全过 + 24 个月纸面跟踪达标</dd>
                  <dt>历史</dt>
                  <dd>
                    v1 判定 {v1.passedCount}/{v1.total} 未通过，综合分不进入仓位路径
                  </dd>
                </dl>
              </>
            )}

            {stateMode === 'baseline_reference' && (
              <>
                <div className="v-head">
                  <span className="label">基线参考</span>
                  <span className="v-state" style={{ color: 'var(--warm-3)' }}>
                    <StatusDot tone="warm" />
                    参考，非建议
                  </span>
                </div>
                <div className="ref-position">
                  <span className="ref-num num">{refCheng}</span>
                  <span className="ref-unit">成</span>
                  <span className="ref-def">{executableLayerLabel(execLayer)}</span>
                </div>
                <p className="note-line" style={{ marginTop: 4 }}>
                  可执行层不含宏观因子，与综合分无关。
                </p>
                <div className="divider" />
                {batteryPassed ? (
                  <>
                    <p className="lead">电池：①–⑤ 全部通过</p>
                    {execLayer === 'candidate' && (
                      <>
                        <div className="progress-row">
                          <span>跟踪进度</span>
                          <span className="num">{monthsDone} / 24 个月</span>
                        </div>
                        <div className="progress-bar" role="img" aria-label={`跟踪进度 ${monthsDone}/24 个月`}>
                          <i style={{ width: `${(monthsDone / 24) * 100}%` }} />
                        </div>
                      </>
                    )}
                    <dl className="meta" style={{ marginTop: 8 }}>
                      <dt>解锁条件</dt>
                      <dd>24 个月末回撤 &lt; B2、Calmar ≥ B2、覆盖率达标</dd>
                    </dl>
                    {forward?.campaign && (forward.campaign.status === 'failed' || forward.campaign.status === 'invalid') && (
                      <>
                        <div className="divider" />
                        <p className="lead">
                          {forward.campaign.status === 'invalid' ? '跟踪无效（覆盖率未达标）' : '跟踪未达标'}
                        </p>
                        <p className="note-line" title={trackingSummary}>
                          {trackingSummary.length > 120 ? `${trackingSummary.slice(0, 120)}…` : trackingSummary}
                        </p>
                        <p className="note-line">基线参考，非最优策略声明。</p>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <p className="lead">电池未通过：{failedLabels.join('、') || '—'}</p>
                    <p className="note-line" style={{ marginTop: 4 }}>
                      基线参考，非最优策略声明。
                    </p>
                  </>
                )}
              </>
            )}

            {stateMode === 'advice' && (
              <>
                <div className="v-head">
                  <span className="label">验证状态</span>
                  <span className="v-state">
                    <i className="dot cold" aria-hidden="true" />
                    已解锁
                  </span>
                </div>
                <p className="lead">电池五条全部通过；24 个月跟踪达标。</p>
                <ul className="judge">
                  {(battery?.criteria ?? []).map((c) => (
                    <li key={c.criterion} className={c.passed ? '' : 'no'}>
                      <span className="mk">{c.passed ? '✓' : '✗'}</span>
                      <span className="jn">{c.label}</span>
                      <span className="jd num" />
                    </li>
                  ))}
                  <li>
                    <span className="mk">✓</span>
                    <span className="jn">跟踪期</span>
                    <span className="jd num">24 / 24</span>
                  </li>
                </ul>
                <div className="divider" />
                <dl className="meta">
                  <dt>证据</dt>
                  <dd>电池报告 · 跟踪报告 · 年度进度报告</dd>
                  <dt>候选</dt>
                  <dd>固定五成 + MA200 叠加（月末恢复 50%；收盘 &lt; 0.98×MA 时 ×0.8）</dd>
                </dl>
              </>
            )}
          </div>

          {/* 列 9–12：为什么 / 研究仪表盘 */}
          <div className="zone c4">
            {stateMode === 'advice' ? (
              <>
                <div className="label">
                  研究仪表盘 · 综合分 <span className="log-badge" style={{ marginLeft: 6 }}>研究展示</span>
                </div>
                <div className="score">
                  <span className="score-num num">{fmtScore(signal.score)}</span>
                  <span className="score-max num">/ 100</span>
                </div>
                <div className="status-row">
                  <span className="state">
                    <StatusDot tone={toneDot(tempTone)} />
                    {temperature ?? '—'}
                  </span>
                  <span className="why">
                    {signal.scorePercentile5y !== null && (
                      <>
                        近 5 年第 <b className="num">{Math.round(signal.scorePercentile5y)}</b> 百分位
                      </>
                    )}
                  </span>
                </div>
                <div className="track-row num">
                  <span>0</span>
                  <div className="track" role="img" aria-label={`综合分 ${fmtScore(signal.score)}，近 5 年中位数 ${signal.scoreMedian5y !== null ? Math.round(signal.scoreMedian5y) : '—'}`}>
                    <i className="track-line" />
                    <i className="track-tick" style={{ left: `${medianPos}%` }} />
                    <i className="track-dot" style={{ left: `${pctPos}%` }} />
                  </div>
                  <span>100</span>
                </div>
                <div className="note-line" style={{ marginTop: 8 }}>
                  综合分不进入仓位建议。
                </div>
                <div className="divider" />
                <dl className="meta">
                  <dt>信号一致性</dt>
                  <dd>
                    <span className="num">{consistency.long}</span> 多 / <span className="num">{consistency.short}</span> 空 /{' '}
                    <span className="num">{consistency.neutral}</span> 中性
                  </dd>
                  <dt>数据新鲜度</dt>
                  <dd>
                    <span className="num">
                      {freshnessDetail.available}/{freshnessDetail.total}
                    </span>{' '}
                    因子可用
                    {freshnessDetail.note && <span className="muted"> · {freshnessDetail.note}</span>}
                  </dd>
                </dl>
              </>
            ) : (
              whyCard
            )}
          </div>
        </div>
      </div>

      {/* 市场温度摘要条（三态均显示；状态描述，非仓位建议） */}
      <div className="grid">
        <div className="panel c12 mstrip" role="region" aria-label="市场温度摘要">
          <span className="ms-label">市场温度</span>
          {market ? (
            market.summary.map((item) => (
              <span className="ms-item" key={item.key}>
                <i
                  className={`dot ${item.tone === 'cold' ? 'cold' : item.tone === 'warm' ? 'warm' : ''}`.trim()}
                  aria-hidden="true"
                />
                {item.label} <b>{item.region}</b>
              </span>
            ))
          ) : (
            <span className="ms-item muted">加载中…</span>
          )}
          <button type="button" className="ms-more" onClick={onOpenMarket}>
            详情 →
          </button>
        </div>
      </div>

      <div className="grid">
        <Panel className="c7" title="因子贡献" hint="相对中性（50 分位）的偏离，按绝对值排序 · 蓝＝利多 · 琥珀＝利空 · 方向按分位五档">
          <div className="factors">
            <div className="f-row f-head">
              <span>因子 · 当前值</span>
              <span />
              <span>分位</span>
              <span>偏离</span>
              <span>方向</span>
            </div>
            {contributions.map((f) => {
              const dev = f.contribution
              const width = dev === null ? 0 : Math.min(50, Math.abs(dev))
              return (
                <div className="f-row" key={f.factorName}>
                  <span className="f-name">
                    {f.nameZh}
                    <small className="num">
                      {f.valueText}
                      {f.valueUnit}
                    </small>
                  </span>
                  <span className="f-bar">
                    {dev !== null && dev > 0 && <i className="cold" style={{ width: `${width}%` }} />}
                    {dev !== null && dev < 0 && <i className="warm" style={{ width: `${width}%` }} />}
                  </span>
                  <span className="f-pct num">{f.percentileText}</span>
                  <span className="f-dev num">{dev === null ? '—' : fmtSigned(Math.round(dev), 0)}</span>
                  <span
                    className={`f-dir ${
                      f.percentileTone === 'cold' ? 'cold' : f.percentileTone === 'warm' ? 'warm' : 'neutral'
                    }`}
                  >
                    {f.bandLabel ?? '—'}
                  </span>
                </div>
              )
            })}
          </div>
        </Panel>

        {rightKind === 'candidate-research' && (
          <Panel
            className="c5"
            title="研究候选 · 固定五成 + MA200 叠加"
            hint={<span className="log-badge">研究候选，未验证</span>}
          >
            <div className="def-card">
              <dl className="def-list">
                <dt>基线</dt>
                <dd>50%，每月最后一个交易日收盘恢复</dd>
                <dt>叠加</dt>
                <dd>沪深300 收盘 &lt; 0.98 × MA200 时 ×0.8；收盘 ≥ MA200 解除</dd>
                <dt>不含</dt>
                <dd>任何宏观因子（可执行层与综合分无关）</dd>
              </dl>
            </div>
            <div className="traj" style={{ paddingTop: 0 }}>
              <div className="mini-sub" style={{ padding: 0, marginBottom: 4 }}>
                B2 静态参考曲线（样本内）· 静态参考，非建议
              </div>
              {refCurveOption ? (
                <EChart option={refCurveOption} className="v2-chart" ariaLabel="B2 静态参考曲线（样本内）" />
              ) : (
                <div className="empty-state">尚无电池运行记录</div>
              )}
            </div>
          </Panel>
        )}

        {rightKind === 'tracking' && (
          <Panel className="c5" title="纸面跟踪 · 候选 vs B2" hint="纸面记录，非真实持仓">
            {trackingCurveOption ? (
              <div className="traj">
                <EChart option={trackingCurveOption} className="v2-chart" ariaLabel="纸面跟踪净值：候选 vs B2" />
              </div>
            ) : (
              <div className="empty-state">
                跟踪期未开始（24 个月）
                <div className="sub">签核激活后逐日追加纸面记录，缺日不插值 · 纸面记录，非真实持仓</div>
              </div>
            )}
          </Panel>
        )}

        {rightKind === 'static' && (
          <Panel className="c5" title="B2 静态参考曲线（样本内）" hint={<span className="log-badge">静态参考，非建议</span>}>
            {stateMode === 'baseline_reference' && batteryPassed && (
              <div className="mini-sub" style={{ padding: '8px 20px 0' }}>
                跟踪期未开始（24 个月）· 签核激活后逐日追加纸面记录；以下为 B2 静态参考
              </div>
            )}
            {refCurveOption ? (
              <div className="traj">
                <EChart option={refCurveOption} className="v2-chart" ariaLabel="B2 静态参考曲线（样本内）" />
              </div>
            ) : (
              <div className="empty-state">尚无电池运行记录</div>
            )}
          </Panel>
        )}
      </div>

      <div className="grid">
        {quickTiles.map((t) => (
          <div className="panel c2 tile" key={t.key}>
            <div className="label">{t.label}</div>
            <div className="v num">
              {t.value}
              {t.unit && <small>{t.unit}</small>}
            </div>
            <div className="s" title={t.sub}>
              {t.sub}
            </div>
          </div>
        ))}
      </div>

      {loading && !error && (
        <div className="page-meta" style={{ marginTop: 8 }}>
          刷新中…
        </div>
      )}
    </div>
  )
}
