import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FactorSnapshot, FactorsPayload } from '../../shared/panel-types'
import { FACTOR_STATUS_LABEL, factorWindowLabel } from '../../shared/panel-logic'
import EChart from '../charts/EChart'
import { factorHistoryOption, readChartTokens } from '../charts/chartTheme'
import { ErrorBanner, Panel, Skeleton, StatusDot } from '../components/ui'

const SUBTLE_STATUS: Record<string, { tone: 'ok' | 'warn' | 'bad'; cls: string }> = {
  ok: { tone: 'ok', cls: 'ok' },
  stale: { tone: 'warn', cls: 'warn' },
  window_unfull: { tone: 'warn', cls: 'warn' },
  missing: { tone: 'bad', cls: 'bad' },
}

function shortBand(bandLabel: string | null): string {
  if (!bandLabel) return ''
  return bandLabel.split('，')[0]
}

function FactorRow({
  f,
  expanded,
  onToggle,
  tokens,
}: {
  f: FactorSnapshot
  expanded: boolean
  onToggle: () => void
  tokens: ReturnType<typeof readChartTokens>
}) {
  const st = SUBTLE_STATUS[f.status] ?? SUBTLE_STATUS.ok
  const option = useMemo(
    () => (expanded && f.history && f.history.length ? factorHistoryOption(tokens, f, f.history) : null),
    [expanded, f, tokens],
  )
  const pctLeft = f.percentile !== null ? Math.max(0, Math.min(100, f.percentile)) : 0
  return (
    <div className="factor-item">
      <button
        type="button"
        className="factor-row-main"
        aria-expanded={expanded}
        onClick={onToggle}
        title={expanded ? '点击收起历史图' : '点击展开单因子历史图'}
      >
        <span className="f-name-cell">
          <div className="n">{f.nameZh}</div>
          <div className="d">{f.direction}</div>
        </span>
        <span className="f-val-cell">
          <div className="v num">
            {f.valueText}
            {f.valueUnit && <small>{f.valueUnit}</small>}
          </div>
          <div className="s" title={f.valueSub}>
            {f.valueSub}
          </div>
        </span>
        <span className="pct-cell">
          <span className="pct-track" role="img" aria-label={`滚动分位 ${f.percentileText}（${f.windowLabel}）`}>
            <i className="pct-band b1" />
            <i className="pct-band b2" />
            <i className="pct-band b3" />
            <i className="pct-band b4" />
            <i className="pct-band b5" />
            {f.percentile !== null && <i className="pct-cursor" style={{ left: `${pctLeft}%` }} />}
          </span>
          <span className="pct-val num">{f.percentileText}</span>
          <span className="pct-tag">{shortBand(f.bandLabel)}</span>
        </span>
        <span className="num" style={{ textAlign: 'right', color: 'var(--text-2)', fontSize: 12 }}>
          等权 {(f.weight * 100).toFixed(1)}%
        </span>
        <span className="f-val-cell">
          <div className="v num">{f.dataDate ?? '—'}</div>
          <div className="s" title={f.sourceRef}>
            {f.sourceRef}
          </div>
        </span>
        <span className={`status-mark ${st.cls}`}>
          <StatusDot tone={st.tone} />
          {FACTOR_STATUS_LABEL[f.status]}
        </span>
      </button>
      {expanded && (
        <div className="factor-expand">
          {option ? (
            <EChart option={option} ariaLabel={`${f.nameZh} 历史走势与滚动分位`} />
          ) : (
            <div className="empty-state">暂无历史序列</div>
          )}
          <div className="factor-notes">
            <div>
              <span className="note-k">计算口径</span>
              {f.calcNote}
            </div>
            <div>
              <span className="note-k">窗口</span>
              {factorWindowLabel(f.freq, f.windowN)}
              {f.historyStart ? ` · 历史起点 ${f.historyStart.length === 8 ? `${f.historyStart.slice(0, 4)}-${f.historyStart.slice(4, 6)}-${f.historyStart.slice(6, 8)}` : f.historyStart}` : ' · 历史起点不限'}
              <span className="note-k" style={{ marginLeft: 12 }}>
                窗口范围
              </span>
              {option ? '近 5 年（含分位色带与 80/60/40/20 阈值线）' : '—'}
            </div>
            <div style={{ gridColumn: 'span 2' }}>
              <span className="note-k">数据局限与口径</span>
              <ul>
                {f.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function Factors({ refreshKey }: { refreshKey: number }) {
  const [payload, setPayload] = useState<FactorsPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const tokens = useMemo(() => readChartTokens(), [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      if (!window.macroApi?.getFactors) throw new Error('未检测到 preload 桥接（window.macroApi）')
      const p = await window.macroApi.getFactors(5)
      setPayload(p)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const groups = useMemo(() => {
    if (!payload) return []
    const map = new Map<string, FactorSnapshot[]>()
    for (const f of payload.factors) {
      const arr = map.get(f.category) ?? []
      arr.push(f)
      map.set(f.category, arr)
    }
    return Array.from(map.entries()).map(([category, items]) => ({ category, items }))
  }, [payload])

  return (
    <div className="module-enter">
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <Panel
        title="因子详情"
        hint="滚动分位窗口：日频 750 个可用观测 / 月频 36 个月 · 点击任一行展开单因子历史图与口径"
        className="factor-panel"
      >
        <div className="factor-table-head">
          <span>因子 · 方向</span>
          <span>当前值</span>
          <span>滚动分位</span>
          <span>权重</span>
          <span>数据日期 · 来源</span>
          <span>状态</span>
        </div>
        {!payload ? (
          <div style={{ padding: 20 }}>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} style={{ marginBottom: 14 }}>
                <Skeleton height={18} />
              </div>
            ))}
          </div>
        ) : (
          groups.map((g) => {
            const abnormal = g.items.filter((f) => f.status !== 'ok').length
            return (
              <div key={g.category}>
                <div className="group-head">
                  <span className="g-name">{g.category}</span>
                  <span>{g.items.length} 项</span>
                  {abnormal > 0 && (
                    <span style={{ color: 'var(--warm-3)' }}>
                      <StatusDot tone="warn" /> {abnormal} 项异常
                    </span>
                  )}
                </div>
                {g.items.map((f) => (
                  <FactorRow
                    key={f.factorName}
                    f={f}
                    expanded={expanded === f.factorName}
                    onToggle={() => setExpanded((cur) => (cur === f.factorName ? null : f.factorName))}
                    tokens={tokens}
                  />
                ))}
              </div>
            )
          })
        )}
      </Panel>
      {payload && (
        <div className="page-meta" style={{ marginTop: 8 }}>
          最新评估交易日 {payload.latestTradeDate ?? '—'} · 历史范围 {payload.rangeStart ?? '—'} ~ {payload.latestTradeDate ?? '—'} · 策略 {payload.strategy}
          {loading ? ' · 刷新中…' : ''}
        </div>
      )}
    </div>
  )
}
