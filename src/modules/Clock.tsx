import { useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { ClockPayload, ClockPoint } from '../../shared/panel-types'
import {
  CLOCK_AXES,
  CLOCK_QUADRANT_ORDER,
  CLOCK_QUADRANTS,
  CLOCK_STRIP_CLIP,
  clockAxisPeriod,
  clockAxisValue,
  clockCurrent,
  clockHeatAlpha,
  clockHeatmap,
  clockNum,
  clockPct,
  clockQuadrant,
  clockQuadrantTable,
  clockShare,
  clockStatBrief,
  clockStats,
  type ClockAxisKey,
  type ClockAxisDef,
  type QuadrantKey,
} from '../../shared/clock-logic'
import { ErrorBanner, Panel, Skeleton } from '../components/ui'

interface TipState {
  x: number
  y: number
  node: ReactNode
}

function placeTip(e: ReactMouseEvent, width: number, height: number): { x: number; y: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900
  let x = e.clientX + 14
  let y = e.clientY + 14
  if (x + width > vw - 8) x = e.clientX - width - 14
  if (y + height > vh - 8) y = e.clientY - height - 14
  return { x, y }
}

function monthLabel(m: string): string {
  return `${m.slice(0, 4)}-${m.slice(4, 6)}`
}

function ScatterChart({
  points,
  ax,
  onTip,
  onHide,
}: {
  points: ClockPoint[]
  ax: ClockAxisDef
  onTip: (e: ReactMouseEvent, node: ReactNode) => void
  onHide: () => void
}) {
  const W = 760
  const H = 470
  const x0 = 52
  const x1 = 742
  const y0 = 18
  const y1 = 418
  const xlo = 36
  const xhi = 60
  const X = (v: number) => x0 + ((v - xlo) / (xhi - xlo)) * (x1 - x0)
  const Y = (v: number) => y1 - ((v - ax.lo) / (ax.hi - ax.lo)) * (y1 - y0)
  const cur = points[points.length - 1]
  const cq = clockQuadrant(cur, ax.key)
  const growthUp = cq.startsWith('up')
  const inflationUp = cq.endsWith('up')
  const qx = growthUp ? X(50) : x0
  const qw = growthUp ? x1 - X(50) : X(50) - x0
  const qy = inflationUp ? y0 : Y(ax.thr)
  const qh = inflationUp ? Y(ax.thr) - y0 : y1 - Y(ax.thr)
  const recentFrom = Math.max(0, points.length - 12)
  const xTicks: number[] = []
  for (let v = 40; v <= 60; v += 5) xTicks.push(v)
  const yTicks: number[] = []
  for (let w = ax.lo; w <= ax.hi + 1e-9; w += ax.step) yTicks.push(Number(w.toFixed(2)))
  const corners: Record<QuadrantKey, [number, number, 'start' | 'end']> = {
    upup: [x1 - 8, y0 + 14, 'end'],
    updown: [x1 - 8, y1 - 8, 'end'],
    downup: [x0 + 8, y0 + 14, 'start'],
    downdown: [x0 + 8, y1 - 8, 'start'],
  }

  return (
    <svg className="clock-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="增长与通胀象限散点图">
      <rect x={qx} y={qy} width={Math.max(0, qw)} height={Math.max(0, qh)} fill="rgba(255,255,255,.04)" />
      {xTicks.map((v) => (
        <g key={`gx-${v}`}>
          <line x1={X(v)} y1={y0} x2={X(v)} y2={y1} stroke="rgba(255,255,255,.05)" strokeWidth="1" />
          <text x={X(v)} y={y1 + 16} textAnchor="middle">
            {v}
          </text>
        </g>
      ))}
      {yTicks.map((w) => (
        <g key={`gy-${w}`}>
          <line x1={x0} y1={Y(w)} x2={x1} y2={Y(w)} stroke="rgba(255,255,255,.05)" strokeWidth="1" />
          <text x={x0 - 8} y={Y(w) + 4} textAnchor="end">
            {w > 0 ? `+${w}` : w}%
          </text>
        </g>
      ))}
      <line x1={X(50)} y1={y0} x2={X(50)} y2={y1} stroke="rgba(255,255,255,.18)" strokeWidth="1" />
      <line x1={x0} y1={Y(ax.thr)} x2={x1} y2={Y(ax.thr)} stroke="rgba(255,255,255,.18)" strokeWidth="1" />
      <text x={X(50) + 6} y={y0 + 12}>
        PMI 50
      </text>
      <text x={x1 - 6} y={Y(ax.thr) - 6} textAnchor="end">
        {ax.label} {ax.thr}%
      </text>
      {CLOCK_QUADRANT_ORDER.map((k) => {
        const c = corners[k]
        const q = CLOCK_QUADRANTS[k]
        return (
          <text key={k} x={c[0]} y={c[1]} textAnchor={c[2]} fill={k === cq ? 'var(--text-1)' : undefined}>
            {q.name} · {q.desc}
          </text>
        )
      })}
      {points.map((p, i) => {
        const isCur = i === points.length - 1
        const isRecent = i >= recentFrom
        const v = clockAxisValue(p, ax.key)
        const q = clockQuadrant(p, ax.key)
        return (
          <circle
            key={p.m}
            cx={X(p.pmi)}
            cy={Y(v)}
            r={isCur ? 5 : isRecent ? 2.8 : 2}
            fill={isCur ? 'var(--bg-1)' : isRecent ? 'rgba(255,255,255,.42)' : 'rgba(255,255,255,.15)'}
            stroke={isCur ? 'var(--text-1)' : undefined}
            strokeWidth={isCur ? 1.5 : undefined}
            onMouseMove={(e) =>
              onTip(
                e,
                <>
                  <b>{monthLabel(p.m)} 月末</b>
                  <br />
                  <span className="t2">PMI</span> {p.pmi.toFixed(1)} <span className="t2">（{p.pmiPeriod}）</span>
                  <br />
                  <span className="t2">{ax.label}</span> {v.toFixed(1)}% <span className="t2">（{clockAxisPeriod(p, ax.key)}）</span>
                  <br />
                  <span className="t2">象限</span> {CLOCK_QUADRANTS[q].name}
                  <br />
                  <span className="t2">后 3 个月</span> {p.r3 === null ? '—' : clockPct(p.r3)} <span className="t2">· 后 6 个月</span>{' '}
                  {p.r6 === null ? '—' : clockPct(p.r6)}
                </>
              )
            }
            onMouseLeave={onHide}
          />
        )
      })}
      <text x={X(cur.pmi) + 9} y={Y(clockAxisValue(cur, ax.key)) + 4}>
        {cur.pmiPeriod}
      </text>
      <text x={(x0 + x1) / 2} y={H - 12} textAnchor="middle">
        PMI（增长轴）
      </text>
      <text x={x0} y={y0 - 6}>
        {ax.label}（通胀轴）
      </text>
    </svg>
  )
}

function StripChart({
  same,
  allPoints,
  ax,
  onTip,
  onHide,
}: {
  same: ClockPoint[]
  allPoints: ClockPoint[]
  ax: ClockAxisDef
  onTip: (e: ReactMouseEvent, node: ReactNode) => void
  onHide: () => void
}) {
  const W = 440
  const x0 = 8
  const x1 = 432
  const all = allPoints
    .map((p) => p.r3)
    .concat(allPoints.map((p) => p.r6))
    .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
  if (!all.length) return <svg className="clock-chart" viewBox={`0 0 ${W} 210`} role="img" aria-label="历史同象限后续表现分布（无数据）" />
  const lo = Math.max(CLOCK_STRIP_CLIP[0], Math.min(...all))
  const hi = Math.min(CLOCK_STRIP_CLIP[1], Math.max(...all))
  const span = Math.max(hi - lo, 1e-6)
  const X = (v: number) => x0 + ((Math.max(lo, Math.min(hi, v)) - lo) / span) * (x1 - x0)
  const rows: Array<{ key: 'r3' | 'r6'; title: string; y: number }> = [
    { key: 'r3', title: '后 3 个月', y: 76 },
    { key: 'r6', title: '后 6 个月', y: 166 },
  ]
  return (
    <svg className="clock-chart" viewBox={`0 0 ${W} 210`} role="img" aria-label="历史同象限后续 3 个月与 6 个月收益分布">
      {rows.map((row) => {
        const s = clockStats(same, row.key)
        const y = row.y
        return (
          <g key={row.key}>
            <text x={x0} y={y - 36}>
              {row.title}
            </text>
            <line x1={x0} y1={y} x2={x1} y2={y} stroke="rgba(255,255,255,.10)" strokeWidth="1" />
            {s && (
              <>
                <rect x={X(s.q1)} y={y - 12} width={Math.max(1, X(s.q3) - X(s.q1))} height="24" fill="rgba(255,255,255,.06)" />
                <line x1={X(s.med)} y1={y - 16} x2={X(s.med)} y2={y + 16} stroke="var(--text-1)" strokeWidth="1.5" />
                <text
                  x={X(s.med) + (X(s.med) > W - 90 ? -6 : 6)}
                  y={y - 22}
                  textAnchor={X(s.med) > W - 90 ? 'end' : 'start'}
                >
                  中位数 {clockPct(s.med)}
                </text>
              </>
            )}
            {same.map((p) => {
              const v = p[row.key]
              if (v === null || v === undefined) return null
              const out = v < lo || v > hi
              const jitter = ((Number(p.m.slice(5, 6)) || 0) % 3) - 1
              return (
                <circle
                  key={`${row.key}-${p.m}`}
                  cx={X(v)}
                  cy={y + jitter * 5}
                  r={2.2}
                  fill={out ? 'none' : 'rgba(255,255,255,.28)'}
                  stroke={out ? 'rgba(255,255,255,.45)' : undefined}
                  strokeWidth={out ? 1 : undefined}
                  onMouseMove={(e) =>
                    onTip(
                      e,
                      <>
                        <b>{monthLabel(p.m)} 月末</b>
                        <br />
                        <span className="t2">{row.title}</span> {clockPct(v)}
                        {out ? (
                          <>
                            <br />
                            <span className="t2">超出横轴范围，贴边显示</span>
                          </>
                        ) : null}
                      </>,
                    )
                  }
                  onMouseLeave={onHide}
                />
              )
            })}
          </g>
        )
      })}
      <line x1={X(0)} y1={40} x2={X(0)} y2={190} stroke="rgba(255,255,255,.18)" strokeWidth="1" />
      <text x={X(0)} y={206} textAnchor="middle">
        0
      </text>
      <text x={x0} y={206}>
        {clockPct(lo)}
      </text>
      <text x={x1} y={206} textAnchor="end">
        {clockPct(hi)}
      </text>
      <text x={x1} y={14} textAnchor="end">
        {ax.label}
      </text>
    </svg>
  )
}

export default function Clock({
  payload,
  loading,
  error,
  onRetry,
}: {
  payload: ClockPayload | null
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  const [axis, setAxis] = useState<ClockAxisKey>('ppi')
  const [tip, setTip] = useState<TipState | null>(null)
  const ax = CLOCK_AXES[axis]

  const data = useMemo(() => {
    if (!payload || !payload.points.length) return null
    const pts = payload.points
    const current = clockCurrent(pts, axis)
    const table = clockQuadrantTable(pts, axis)
    const heatmap = clockHeatmap(pts, axis)
    const all3 = clockStats(pts, 'r3')
    const all6 = clockStats(pts, 'r6')
    return { pts, current, table, heatmap, all3, all6 }
  }, [payload, axis])

  const onTip = (e: ReactMouseEvent, node: ReactNode) => {
    const pos = placeTip(e, 320, 120)
    setTip({ x: pos.x, y: pos.y, node })
  }
  const onHide = () => setTip(null)

  if (error && !payload) return <ErrorBanner message={error} onRetry={onRetry} />
  if (!payload) {
    return (
      <div className="grid">
        <div className="panel c7" style={{ padding: 24 }}>
          <Skeleton height={16} width={160} />
          <div style={{ height: 12 }} />
          <Skeleton height={300} />
        </div>
        <div className="panel c5" style={{ padding: 24 }}>
          <Skeleton height={14} width={140} />
          <div style={{ height: 14 }} />
          <Skeleton height={120} />
        </div>
      </div>
    )
  }

  const pts = payload.points
  const cur = data?.current.current ?? null
  const cq = data?.current.quadrant ?? null
  const same = data?.current.same ?? []
  const first = pts[0]
  const last = pts[pts.length - 1]

  return (
    <div className="module-enter">
      <div className="bt-toolbar">
        <span className="tag">研究用途 · 解释而非预测</span>
        <div className="axis-switch">
          <span className="axis-label">通胀轴</span>
          <div className="segmented" role="group" aria-label="通胀轴">
            <button type="button" aria-pressed={axis === 'ppi'} onClick={() => setAxis('ppi')}>
              PPI 同比
            </button>
            <button type="button" aria-pressed={axis === 'cpi'} onClick={() => setAxis('cpi')}>
              CPI 同比
            </button>
          </div>
        </div>
      </div>

      <div className="banner bt-banner">
        <b>研究用途</b>
        <span>解释宏观状态，不预测市场，不进入仓位建议。历史同象限的后续表现是描述性统计，样本少、分布不稳定。</span>
      </div>

      {!data || !cur || !cq ? (
        <div className="panel empty-state">
          <b>暂无景气时钟数据</b>
          需要 PMI、PPI 同比、CPI 同比与沪深300 月末收盘数据。
        </div>
      ) : (
        <>
          <div className="grid">
            <Panel
              className="c7"
              title="增长 × 通胀象限"
              hint={
                <span>
                  {monthLabel(first.m)} ~ {monthLabel(last.m)} · 每点为一个月末、当时可得的读数 · 悬停看当月
                </span>
              }
            >
              <div className="traj">
                <ScatterChart points={pts} ax={ax} onTip={onTip} onHide={onHide} />
              </div>
            </Panel>

            <div className="c5 stack">
              <Panel title="当前象限" hint={<span>截至 {payload.asOf ?? '—'}</span>}>
                <div className="panel-body">
                  <div className="quad-name">
                    <b>{CLOCK_QUADRANTS[cq].name}</b>
                    <span>{CLOCK_QUADRANTS[cq].desc}</span>
                  </div>
                  <div className="read">
                    PMI <span className="num">{cur.pmi.toFixed(1)}</span> <span className="t2">（{cur.pmiPeriod}）</span> · {ax.label}{' '}
                    <span className="num">{clockAxisValue(cur, axis).toFixed(1)}%</span>{' '}
                    <span className="t2">（{clockAxisPeriod(cur, axis)}）</span>
                  </div>
                  <dl className="meta clock-meta">
                    <dt>历史同象限</dt>
                    <dd>
                      <span className="num">{same.length}</span> 个月{' '}
                      <span className="muted">
                        · 占历史 <span className="num">{clockShare(same.length, pts.length)}</span>
                      </span>
                    </dd>
                    <dt>后 3 个月</dt>
                    <dd>{clockStatBrief(clockStats(same, 'r3'))}</dd>
                    <dt>后 6 个月</dt>
                    <dd>{clockStatBrief(clockStats(same, 'r6'))}</dd>
                    <dt>全部月份</dt>
                    <dd className="muted">
                      后 3 个月中位数 <span className="num">{data.all3 ? clockPct(data.all3.med) : '—'}</span> · 后 6 个月{' '}
                      <span className="num">{data.all6 ? clockPct(data.all6.med) : '—'}</span>
                    </dd>
                  </dl>
                  <p className="caveat">
                    象限名是通用叫法，只用于解释。后续表现按沪深300 价格指数月末收盘计算，不含股息；读数按发布日对齐（当时可得）。
                  </p>
                </div>
              </Panel>

              <Panel title="历史同象限的后续表现" hint="每点为一个月 · 竖线为中位数 · 浅带为四分位 · 空心点超出横轴范围">
                <div className="panel-body">
                  <StripChart same={same} allPoints={pts} ax={ax} onTip={onTip} onHide={onHide} />
                </div>
              </Panel>
            </div>
          </div>

          <div className="grid">
            <Panel className="c7" title="分格中位收益 · 后 6 个月" hint="增长与通胀各按历史四分位分 4 档 · 2D 呈现，替代 3D 柱阵">
              <div className="panel-body">
                <table className="heat">
                  <thead>
                    <tr>
                      <th />
                      {data.heatmap.growthLabels.map((l, i) => (
                        <th key={i}>PMI {l}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[3, 2, 1, 0].map((r) => (
                      <tr key={r}>
                        <th className="rowh">
                          {ax.label} {data.heatmap.inflationLabels[r]}
                        </th>
                        {[0, 1, 2, 3].map((g) => {
                          const cell = data.heatmap.cells[r][g]
                          if (cell.insufficient || cell.median === null) {
                            return (
                              <td key={g} className="few">
                                样本不足
                                <span className="n">{cell.n} 个月</span>
                              </td>
                            )
                          }
                          const alpha = clockHeatAlpha(cell.median).toFixed(2)
                          const bg =
                            cell.median >= 0 ? `rgba(91,155,255,${alpha})` : `rgba(240,162,60,${alpha})`
                          return (
                            <td key={g} style={{ background: bg }}>
                              <div className="v">{clockPct(cell.median)}</div>
                              <div className="n">{cell.n} 个月</div>
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="legend">
                  <span>中位收益</span>
                  <span className="ramp" aria-hidden="true">
                    <i style={{ background: 'rgba(240,162,60,.50)' }} />
                    <i style={{ background: 'rgba(240,162,60,.28)' }} />
                    <i style={{ background: 'rgba(240,162,60,.12)' }} />
                    <i style={{ background: 'rgba(255,255,255,.03)' }} />
                    <i style={{ background: 'rgba(91,155,255,.12)' }} />
                    <i style={{ background: 'rgba(91,155,255,.28)' }} />
                    <i style={{ background: 'rgba(91,155,255,.50)' }} />
                  </span>
                  <span>负 ← 0 → 正（蓝＝上涨，琥珀＝下跌）· 样本不足 5 个月的格不填色</span>
                </div>
              </div>
            </Panel>

            <div className="c5 stack">
              <Panel title="四个象限对照" hint="后 3 / 6 个月沪深300 表现">
                <div className="panel-body">
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>象限</th>
                        <th className="num">月数</th>
                        <th className="num">后 3 月中位</th>
                        <th className="num">后 6 月中位</th>
                        <th className="num">后 6 月上涨</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.table.map((row) => (
                        <tr key={row.key} className={row.key === cq ? 'cur' : ''}>
                          <td>
                            {row.name} <span className="dim">{row.desc}</span>
                          </td>
                          <td className="num">{row.months}</td>
                          <td className="num">{row.r3 ? clockPct(row.r3.med) : '—'}</td>
                          <td className="num">{row.r6 ? clockPct(row.r6.med) : '—'}</td>
                          <td className="num">{row.r6 ? `${Math.round(row.r6.pos * 100)}%` : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>

              <Panel
                title="3D 收益柱阵"
                hint={
                  <span className="switch">
                    <button type="button" className="sw-btn" aria-disabled="true" aria-pressed={false}>
                      关
                    </button>
                  </span>
                }
              >
                <div className="panel-body">
                  <p className="note3d">可选视图，默认关闭。开启后用 3D 柱阵展示“增长档 × 通胀档 × 后 6 个月中位收益”。</p>
                  <p className="note3d">启用条件：软件渲染下拖拽 ≥ 30fps（应用已禁用硬件加速）。达不到就不做，保留左侧 2D 分格热图。</p>
                </div>
              </Panel>
            </div>
          </div>
        </>
      )}

      <div className="bt-foot">
        <span>研究指标，不构成投资建议；不进入仓位建议。</span>
        <span>本页为真实数据：PMI、PPI 同比、CPI 同比（按发布日对齐）与沪深300 月末收盘，{payload.asOf ?? '—'}。</span>
      </div>
      {loading && <div className="sr-only">加载中</div>}
      {tip && (
        <div className="tip" style={{ left: tip.x, top: tip.y, opacity: 1 }} role="tooltip">
          {tip.node}
        </div>
      )}
    </div>
  )
}
