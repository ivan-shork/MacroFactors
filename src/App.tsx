import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BacktestViewPayload, ClockPayload, MarketTempPayload, OverviewPayload, V2StatusPayload } from '../shared/panel-types'
import { ADVICE_DISCLAIMER } from '../shared/panel-logic'
import { RefreshIcon, Skeleton, StatusDot } from './components/ui'
import Overview from './modules/Overview'
import Factors from './modules/Factors'
import Percentiles from './modules/Percentiles'
import DataStatus from './modules/DataStatus'
import Position from './modules/Position'
import Backtest from './modules/Backtest'
import Clock from './modules/Clock'
import Market from './modules/Market'

type TabKey = 'overview' | 'position' | 'factors' | 'percentile' | 'backtest' | 'clock' | 'market' | 'data'

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'position', label: '仓位' },
  { key: 'factors', label: '因子' },
  { key: 'percentile', label: '分位' },
  { key: 'backtest', label: '回测' },
  { key: 'clock', label: '时钟' },
  { key: 'market', label: '市场温度' },
  { key: 'data', label: '数据' },
]

export default function App() {
  const [tab, setTab] = useState<TabKey>('overview')
  const [overview, setOverview] = useState<OverviewPayload | null>(null)
  const [v2, setV2] = useState<V2StatusPayload | null>(null)
  const [backtest, setBacktest] = useState<BacktestViewPayload | null>(null)
  const [clock, setClock] = useState<ClockPayload | null>(null)
  const [market, setMarket] = useState<MarketTempPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      if (!window.macroApi?.getOverview) throw new Error('未检测到 preload 桥接（window.macroApi），请通过 npm run dev 启动')
      const [p, s, b, c, m] = await Promise.all([
        window.macroApi.getOverview(),
        window.macroApi.getV2Status ? window.macroApi.getV2Status() : Promise.resolve(null),
        window.macroApi.getBacktestPage ? window.macroApi.getBacktestPage() : Promise.resolve(null),
        window.macroApi.getClockPage ? window.macroApi.getClockPage() : Promise.resolve(null),
        window.macroApi.getMarketTemp ? window.macroApi.getMarketTemp() : Promise.resolve(null),
      ])
      setOverview(p)
      setV2(s)
      setBacktest(b)
      setClock(c)
      setMarket(m)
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
        return {
          title: '回测结果',
          sub: '验证记录 · 不构成投资建议',
          meta: backtest ? `v2 电池与 v1 正式回测 · ${backtest.generatedAt.slice(0, 10)}` : '',
        }
      case 'clock':
        return { title: '景气时钟', sub: '增长 × 通胀象限', meta: '研究用途 · 解释而非预测' }
      case 'market':
        return {
          title: '市场温度',
          sub: '市场面状态描述 · 9 项',
          meta: '区域词：冷清 / 便宜 / 超跌 / 亢奋 / 资产荒 · 不用利多/利空五档',
        }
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
          <Overview
            payload={overview}
            v2={v2}
            market={market}
            loading={loading}
            error={error}
            onRetry={refreshAll}
            onOpenMarket={() => setTab('market')}
          />
        )}
        {tab === 'position' && <Position overview={overview} v2={v2} />}
        {tab === 'factors' && <Factors refreshKey={refreshKey} />}
        {tab === 'percentile' && <Percentiles refreshKey={refreshKey} />}
        {tab === 'data' && <DataStatus refreshKey={refreshKey} onSynced={refreshAll} v2={v2} />}
        {tab === 'backtest' && (
          <Backtest payload={backtest} v2Status={v2} loading={loading} error={error} onRetry={refreshAll} />
        )}
        {tab === 'clock' && (
          <Clock payload={clock} loading={loading} error={error} onRetry={refreshAll} />
        )}
        {tab === 'market' && (
          <Market payload={market} loading={loading} error={error} onRetry={refreshAll} />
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
