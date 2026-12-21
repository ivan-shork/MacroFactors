import { useCallback, useEffect, useMemo, useState } from 'react'
import type { OverviewPayload, V2StatusPayload } from '../shared/panel-types'
import { ADVICE_DISCLAIMER } from '../shared/panel-logic'
import { RefreshIcon, Skeleton, StatusDot } from './components/ui'
import Overview from './modules/Overview'
import Factors from './modules/Factors'
import Percentiles from './modules/Percentiles'
import DataStatus from './modules/DataStatus'
import Position from './modules/Position'

type TabKey = 'overview' | 'position' | 'factors' | 'percentile' | 'backtest' | 'clock' | 'data'

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'position', label: '仓位' },
  { key: 'factors', label: '因子' },
  { key: 'percentile', label: '分位' },
  { key: 'backtest', label: '回测' },
  { key: 'clock', label: '时钟' },
  { key: 'data', label: '数据' },
]

export default function App() {
  const [tab, setTab] = useState<TabKey>('overview')
  const [overview, setOverview] = useState<OverviewPayload | null>(null)
  const [v2, setV2] = useState<V2StatusPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      if (!window.macroApi?.getOverview) throw new Error('未检测到 preload 桥接（window.macroApi），请通过 npm run dev 启动')
      const [p, s] = await Promise.all([
        window.macroApi.getOverview(),
        window.macroApi.getV2Status ? window.macroApi.getV2Status() : Promise.resolve(null),
      ])
      setOverview(p)
      setV2(s)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll, refreshKey])

  const refreshAll = useCallback(() => {
    setRefreshKey((k) => k + 1)
  }, [])

  const fresh = overview?.freshness
  const freshDot = fresh?.level === 'fresh' ? '' : fresh?.level === 'stale' ? 'warm' : fresh?.level === 'error' ? 'err' : ''
  // 三态只读后端 panel_state.position_mode（缺省 research）
  const stateMode = v2?.panelState.position_mode ?? 'research'
  const research = stateMode === 'research'
  const baseline = stateMode === 'baseline_reference'
  const advice = stateMode === 'advice'

  const head = useMemo(() => {
    switch (tab) {
      case 'overview':
        return {
          title: '总览',
          sub: advice ? '当前宏观状态与建议仓位' : baseline ? '当前宏观状态与基线参考' : '当前宏观状态与综合分',
          meta: overview
            ? `${overview.strategyLabel} · 6 因子等权 · ${overview.meta.windowSummary}`
            : '6 因子等权',
        }
      case 'position':
        return {
          title: '仓位',
          sub: advice ? '建议仓位与纸面跟踪证据' : baseline ? '基线参考与验证进度' : '研究候选定义与验证状态',
          meta: v2 ? 'factor-spec-v2' : (overview?.verdict.specVersion ?? ''),
        }
      case 'factors':
        return { title: '因子', sub: '六个因子的当前值、滚动分位与数据状态', meta: '点击行展开单因子历史图与口径' }
      case 'percentile':
        return { title: '分位', sub: '历史分位色带与关键宏观指标', meta: '统一时间范围 · 多图十字准星联动' }
      case 'backtest':
        return { title: '回测', sub: 'v2 电池与纸面跟踪结果', meta: v2?.battery.groupId ?? overview?.verdict.specVersion ?? '' }
      case 'clock':
        return { title: '时钟', sub: '增长与通胀的周期位置', meta: '' }
      case 'data':
        return {
          title: '数据',
          sub: '数据源同步状态与决策日志',
          meta: '研究记录，非执行建议',
        }
    }
  }, [tab, advice, baseline, overview, v2])

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">MacroFactors</div>
        <nav className="tabs" role="tablist" aria-label="模块">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              className="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          <span>
            数据基准 <span className="num">{fresh?.dataAsOf ?? '—'}</span>
          </span>
          <span className="fresh">
            <i className={`dot ${freshDot}`.trim()} aria-hidden="true" />
            {fresh?.label ?? '—'}
          </span>
          <button
            type="button"
            className="icon-btn"
            title="刷新数据"
            aria-label="刷新数据"
            onClick={refreshAll}
            disabled={loading}
          >
            <span className={loading ? 'spin' : ''} style={{ display: 'inline-flex' }}>
              <RefreshIcon />
            </span>
          </button>
        </div>
      </header>

      <main className="page">
        <div className="page-head">
          <div className="page-title">
            <h1>{head.title}</h1>
            <span className="sub">{head.sub}</span>
          </div>
          <div className="page-meta">{head.meta}</div>
        </div>

        {tab === 'overview' && (
          <Overview payload={overview} v2={v2} loading={loading} error={error} onRetry={refreshAll} />
        )}
        {tab === 'position' && <Position overview={overview} v2={v2} />}
        {tab === 'factors' && <Factors refreshKey={refreshKey} />}
        {tab === 'percentile' && <Percentiles refreshKey={refreshKey} />}
        {tab === 'data' && <DataStatus refreshKey={refreshKey} onSynced={refreshAll} v2={v2} />}
        {tab === 'backtest' && (
          <div className="module-enter">
            {!v2 ? (
              <div className="panel" style={{ padding: 24 }}>
                <Skeleton height={16} width={200} />
                <div style={{ height: 14 }} />
                <Skeleton height={80} />
              </div>
            ) : (
              <div className="grid">
                <section className="panel c12">
                  <div className="panel-head">
                    <h2>v2 电池判定</h2>
                    <span className="panel-hint">
                      {v2.battery.found ? `运行组 ${v2.battery.groupId}` : '电池未运行'}
                    </span>
                  </div>
                  <div style={{ padding: '8px 20px 16px' }}>
                    <p className="lead">
                      {v2.battery.found
                        ? v2.battery.status === 'passed'
                          ? `电池五条判定全部满足（${v2.battery.passedCount}/${v2.battery.total}）；当前可执行层：${v2.panelState.executable_layer === 'candidate' ? '候选' : '纯固定五成（B2 退回）'}。`
                          : `电池未通过（${v2.battery.passedCount}/${v2.battery.total}）→ 按 factor-spec-v2 §2.5 退回纯固定五成（B2），禁止调参重测。`
                        : '电池尚未运行（研究模式）。'}
                    </p>
                    <ul className="judge" style={{ marginTop: 10 }}>
                      {v2.battery.criteria.map((c) => (
                        <li key={c.criterion} className={c.passed === null ? '' : c.passed ? '' : 'no'}>
                          <span className="mk">{c.passed === null ? '○' : c.passed ? '✓' : '✗'}</span>
                          <span className="jn">{c.label}</span>
                          <span className="jd num" title={c.detail}>
                            {c.passed === null ? '—' : c.detail}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <div className="divider" />
                    <p className="page-meta">
                      完整回测结果页（净值/回撤曲线、年度收益、敏感性热图、换标的对比）将在后续版本提供；当前判定与数值来自 backtest_judgement 与 data/phase2/backtest-report-v2-in-sample.{'{md,json}'}。
                    </p>
                  </div>
                </section>
              </div>
            )}
          </div>
        )}
        {tab === 'clock' && (
          <div className="module-enter">
            <section className="panel c12 placeholder-panel">
              <b>景气时钟将在后续版本提供</b>
              用于查看增长与通胀（或流动性）的周期象限及历史同象限后续收益分布。
              <div className="sub">当前宏观指标走势可在「分位」页查看。</div>
            </section>
          </div>
        )}
      </main>

      <footer className="footer" style={{ paddingLeft: 24, paddingRight: 24 }}>
        {advice ? (
          <>
            <span>{v2?.adviceDisclaimer || ADVICE_DISCLAIMER}</span>
            <span>综合分与因子分位是研究指标，不构成投资建议；综合分不进入仓位建议。</span>
          </>
        ) : baseline ? (
          <>
            <span>综合分与因子分位是研究指标，不构成投资建议。基线参考不是建议，也不是最优策略声明。</span>
            <span>研究记录与历史快照不构成交易依据。</span>
          </>
        ) : (
          <>
            <span>综合分与因子分位是研究指标，不构成投资建议。候选尚未验证，面板不给仓位建议。</span>
            <span>研究记录与历史快照不构成交易依据。</span>
          </>
        )}
      </footer>
    </div>
  )
}
