import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FactorSnapshot, FactorsPayload, MacroChartSeries, MacroPayload, RangeYears } from '../../shared/panel-types'
import { RANGE_YEARS } from '../../shared/panel-types'
import EChart from '../charts/EChart'
import { factorPercentileOption, macroChartOption, readChartTokens } from '../charts/chartTheme'
import { ErrorBanner, Panel, Skeleton } from '../components/ui'

function FactorMini({ f, tokens }: { f: FactorSnapshot; tokens: ReturnType<typeof readChartTokens> }) {
  const option = useMemo(() => factorPercentileOption(tokens, f, f.history ?? []), [f, tokens])
  return (
    <div className="panel">
      <div className="mini-head">
        <span className="name">{f.nameZh}</span>
        <span className="cur num">
          {f.valueText}
          {f.valueUnit}
          <small>分位 {f.percentileText}</small>
        </span>
      </div>
      <div className="mini-sub" title={`${f.windowLabel} · ${f.direction}`}>
        {f.windowLabel} · {f.direction}
        {f.bandLabel ? ` · ${f.bandLabel}` : ''}
      </div>
      <div className="mini-chart">
        <EChart option={option} ariaLabel={`${f.nameZh} 历史滚动分位走势`} connectGroup="factor-multiples" />
      </div>
    </div>
  )
}

function MacroMini({ series, tokens }: { series: MacroChartSeries; tokens: ReturnType<typeof readChartTokens> }) {
  const option = useMemo(() => macroChartOption(tokens, series), [series, tokens])
  return (
    <div className="panel">
      <div className="mini-head">
        <span className="name">{series.label}</span>
        <span className="cur num">
          {series.latest ? series.latest.value.toFixed(series.unit === '点' ? 1 : 2) : '—'}
          {series.unit && series.unit !== '点' ? <small>{series.unit}</small> : null}
        </span>
      </div>
      <div className="mini-sub" title={series.hint}>
        {series.hint}
        {series.latest ? ` · 最新 ${series.latest.date}` : ''}
      </div>
      <div className="mini-chart">
        <EChart option={option} ariaLabel={`${series.label} 历史走势`} />
      </div>
    </div>
  )
}

export default function Percentiles({ refreshKey }: { refreshKey: number }) {
  const [years, setYears] = useState<RangeYears>(5)
  const [factors, setFactors] = useState<FactorsPayload | null>(null)
  const [macro, setMacro] = useState<MacroPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const tokens = useMemo(() => readChartTokens(), [])

  const load = useCallback(async (y: RangeYears) => {
    setLoading(true)
    try {
      if (!window.macroApi?.getFactors || !window.macroApi?.getMacro) throw new Error('未检测到 preload 桥接（window.macroApi）')
      const [f, m] = await Promise.all([window.macroApi.getFactors(y), window.macroApi.getMacro(y)])
      setFactors(f)
      setMacro(m)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(years)
  }, [load, years, refreshKey])

  return (
    <div className="module-enter">
      {error && <ErrorBanner message={error} onRetry={() => void load(years)} />}
      <div className="range-bar">
        <div className="segmented" role="group" aria-label="时间范围">
          {RANGE_YEARS.map((y) => (
            <button key={y} type="button" aria-pressed={years === y} onClick={() => setYears(y)}>
              {y} 年
            </button>
          ))}
        </div>
        <span className="hint">
          {factors?.rangeStart ?? '—'} ~ {factors?.latestTradeDate ?? '—'} · 6 因子滚动分位与关键宏观指标 · 多图十字准星联动
          {loading ? ' · 加载中…' : ''}
        </span>
      </div>

      <div className="mini-grid">
        {factors
          ? factors.factors.map((f) => <FactorMini key={f.factorName} f={f} tokens={tokens} />)
          : [0, 1, 2, 3, 4, 5].map((i) => (
              <div className="panel" key={i} style={{ padding: 20 }}>
                <Skeleton height={14} width="40%" />
                <div style={{ height: 16 }} />
                <Skeleton height={160} />
              </div>
            ))}
      </div>

      <h2 className="section-title">
        关键宏观指标<span className="section-sub">速览与阈值参考线（PMI 50 荣枯线、CPI / M1−M2 0 轴）</span>
      </h2>

      {macro && (
        <div className="grid" style={{ marginBottom: 16 }}>
          {macro.quickTiles.map((t) => (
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
      )}

      <div className="mini-grid">
        {macro
          ? macro.charts.map((c) => <MacroMini key={c.key} series={c} tokens={tokens} />)
          : [0, 1, 2, 3, 4, 5].map((i) => (
              <div className="panel" key={i} style={{ padding: 20 }}>
                <Skeleton height={14} width="40%" />
                <div style={{ height: 16 }} />
                <Skeleton height={160} />
              </div>
            ))}
      </div>
    </div>
  )
}
