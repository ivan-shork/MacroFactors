import { useMemo, useState } from 'react'
import type { MarketTempCard, MarketTempComposite, MarketTempCompositeGate, MarketTempPayload } from '../../shared/panel-types'
import EChart from '../charts/EChart'
import { marketTempChartOption, readChartTokens, type ChartTokens } from '../charts/chartTheme'
import { ErrorBanner, Panel, Skeleton } from '../components/ui'

function fmtNum(key: string, v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const digits =
    key === 'pb' || key === 'turnover' || key === 'spread' || key === 'diverp'
      ? 2
      : key === 'newfund' || key === 'buyback'
        ? 1
        : 1
  return v.toFixed(digits).replace('-', '−')
}

function cardValue(card: MarketTempCard, v: number | null, withUnit = true): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const s = fmtNum(card.key, v)
  return withUnit && card.unit ? `${s}${card.unit}` : s
}

function RegionTag({ region, tone }: { region: string; tone: MarketTempCard['regionTone'] }) {
  return <span className={`mt-region ${tone}`}>{region}</span>
}

function fmtWeight(w: number): string {
  return w.toFixed(2).replace(/\.?0+$/, '')
}

function badgeClass(gate: MarketTempCompositeGate): string {
  return gate === 'OFF' ? 'off' : gate === '饱和' ? 'sat' : gate === '降权' ? 'down' : gate === '0权' ? 'zero' : ''
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n))
}

/** 市场综合评分 + 值博率 + 分项贡献 + episode 对照（W_salience；只读状态描述，不给仓位） */
function CompositeHead({ comp }: { comp: MarketTempComposite }) {
  const vb = comp.valueBet
  const maxWeighted = comp.items.reduce(
    (m, it) => (it.gateOn && it.weight > 0 && it.weighted !== null ? Math.max(m, it.weighted) : m),
    0,
  )
  const sep = comp.separation
  return (
    <div className="mt-composite">
      <div className="grid">
        <div className="panel c7 mt-headpanel" role="region" aria-label="市场综合评分">
          <div className="mt-hp-head">
            <h2>市场综合评分</h2>
            <span className="mt-hp-sub">W_salience · 月末 · 冷=高分</span>
          </div>
          <div className="mt-scoreline">
            <span className="mt-score-big num">{comp.score.toFixed(1)}</span>
            <span className="mt-score-max num">/ 100</span>
            <span className={`mt-score-tag ${comp.labelTone}`}>{comp.label}</span>
          </div>
          <div className="mt-hp-sem">{comp.sem}</div>
          <div className="mt-hp-note">{comp.indep}</div>
          <div className="mt-hp-note dim">{comp.caveat}</div>
          <div className="mt-method-note">{comp.methodNote}</div>
        </div>
        <div className="panel c5 mt-headpanel" role="region" aria-label="值博率">
          <div className="mt-hp-head">
            <h2>值博率</h2>
            <span className="mt-hp-sub">{vb.bandLabel}</span>
          </div>
          {vb.rows.map((o) => {
            const scale = 8
            const lo = o.oddsCi ? clampPct((o.oddsCi[0] / scale) * 100) : 0
            const hi = o.oddsCi ? clampPct((o.oddsCi[1] / scale) * 100) : 0
            const pt = o.odds !== null ? clampPct((o.odds / scale) * 100) : 0
            return (
              <div key={o.horizon}>
                <div className="mt-oddsrow">
                  <span className="h">{o.label}</span>
                  <span className="o num">{o.odds !== null ? `${o.odds.toFixed(2)}:1` : '—'}</span>
                  <span className="pn num">
                    P(正) {o.p !== null ? o.p.toFixed(3) : '—'} · N {o.n}
                  </span>
                </div>
                {o.oddsCi && (
                  <>
                    <div
                      className="mt-cibar"
                      role="img"
                      aria-label={`${o.label} 赔率 ${o.odds !== null ? o.odds.toFixed(2) : '—'}:1，95% CI [${o.oddsCi[0].toFixed(2)}, ${o.oddsCi[1].toFixed(2)}]`}
                    >
                      <i style={{ left: `${lo}%`, width: `${Math.max(0, hi - lo)}%` }} />
                      <b style={{ left: `${pt}%` }} />
                    </div>
                    <div className="mt-cilab num">
                      <span>赔率 95%CI {o.oddsCi[0].toFixed(2)}</span>
                      <span>
                        P 95%CI {o.pCi ? `[${o.pCi[0].toFixed(2)}, ${o.pCi[1].toFixed(2)}]` : '—'}
                      </span>
                      <span>{o.oddsCi[1].toFixed(2)}</span>
                    </div>
                  </>
                )}
              </div>
            )
          })}
          <div className="mt-decl">{vb.disclaimer}</div>
        </div>
      </div>
      <div className="grid">
        <div className="panel c7 mt-headpanel" role="region" aria-label="分项贡献" title={comp.weightNote}>
          <div className="mt-hp-head">
            <h2>分项贡献</h2>
            <span className="mt-hp-sub">当前得分 × 权重 · OFF / 0权 不计入</span>
          </div>
          <div className="mt-method-note">{comp.methodNote}</div>
          {comp.items.map((it) => {
            const off = it.gate === 'OFF' || it.weight === 0 || it.score === null
            const p = !off && it.weighted !== null ? it.weighted : 0
            const gateLabel = it.gate === 'OFF' ? 'OFF' : it.weight === 0 ? '0权' : '—'
            return (
              <div className={`mt-contrib-row${off ? ' off' : ''}`} key={it.key} title={it.cond ?? undefined}>
                <span className="nm">{it.name}</span>
                <span className="wt num">{fmtWeight(it.weight)}</span>
                <span className="bar">
                  <i style={{ width: `${maxWeighted > 0 ? (p / maxWeighted) * 100 : 0}%` }} />
                </span>
                <span className="vv num">
                  {off ? gateLabel : `${(it.score as number).toFixed(1)}×${fmtWeight(it.weight)}=${p.toFixed(1)}`}
                </span>
              </div>
            )
          })}
        </div>
        <div className="panel c5 mt-headpanel" role="region" aria-label="episode 对照">
          <div className="mt-hp-head">
            <h2>episode 对照</h2>
            <span className="mt-hp-sub">擅长 / 不擅长</span>
          </div>
          {comp.episodes.map((e) => (
            <div className={`mt-ep-row${e.good ? '' : ' bad'}`} key={e.date}>
              <span className="d num">{e.date}</span>
              <span className="s num">{e.score !== null ? e.score.toFixed(1) : '—'}</span>
              <span className="nt">
                {e.tag} · {e.note}
              </span>
            </div>
          ))}
          <div className="mt-hp-note dim">
            {sep.value !== null && sep.bottomMean !== null && sep.topMean !== null
              ? `分离度 ${sep.value.toFixed(1)}（底均 ${sep.bottomMean.toFixed(1)} / 顶均 ${sep.topMean.toFixed(1)}）；${sep.note}`
              : `分离度 —；${sep.note}`}
          </div>
        </div>
      </div>
    </div>
  )
}

function MarketDrawer({ card, tokens }: { card: MarketTempCard; tokens: ChartTokens }) {
  const [range, setRange] = useState<3 | 5 | 10>(5)
  const option = useMemo(() => marketTempChartOption(tokens, card, card.daily ? range : 5), [card, tokens, range])
  return (
    <div className="panel mt-drawer" role="region" aria-label={`${card.name} 历史图`}>
      <div className="mt-drawer-head">
        <h3>
          {card.name} · 历史{card.mode === 'pct' ? '滚动分位' : '走势与区域'}
        </h3>
        <div className="segmented mt-range" role="group" aria-label="时间范围">
          {card.daily ? (
            ([3, 5, 10] as const).map((y) => (
              <button key={y} type="button" aria-pressed={range === y} onClick={() => setRange(y)}>
                {y} 年
              </button>
            ))
          ) : (
            <button type="button" aria-pressed={true}>
              全历史
            </button>
          )}
        </div>
      </div>
      <div className="mt-chart-wrap">
        <EChart option={option} className="mt-chart" ariaLabel={`${card.name} 历史${card.mode === 'pct' ? '滚动分位' : '走势与区域'}图`} />
      </div>
      <div className="mt-drawer-note">
        {card.sourceNote}
        {card.episodes.length > 0
          ? ` 竖线为关键 episode（${Array.from(new Set(card.episodes.map((e) => e.date.slice(0, 7)))).join(' / ')}）；悬停看读数。`
          : ' 悬停看读数。'}
      </div>
      {card.eventNote && <div className="mt-drawer-note">事件注记：{card.eventNote}</div>}
      {card.caveat && <div className="mt-drawer-note">局限：{card.caveat}</div>}
    </div>
  )
}

export default function Market({
  payload,
  loading,
  error,
  onRetry,
}: {
  payload: MarketTempPayload | null
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const tokens = useMemo(() => readChartTokens(), [payload?.generatedAt])
  const byKey = useMemo(() => new Map((payload?.cards ?? []).map((c) => [c.key, c] as const)), [payload])
  const compByKey = useMemo(
    () => new Map((payload?.composite?.items ?? []).map((it) => [it.key, it] as const)),
    [payload],
  )

  if (error && !payload) return <ErrorBanner message={error} onRetry={onRetry} />
  if (!payload) {
    return (
      <div className="grid">
        <div className="panel c12" style={{ padding: 24 }}>
          <Skeleton height={16} width={200} />
          <div style={{ height: 14 }} />
          <div className="mt-grid">
            {[0, 1, 2].map((i) => (
              <div className="panel c4 mt-card" key={i} style={{ padding: 18 }}>
                <Skeleton height={14} width="40%" />
                <div style={{ height: 16 }} />
                <Skeleton height={28} width="60%" />
                <div style={{ height: 12 }} />
                <Skeleton height={12} />
              </div>
            ))}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="module-enter">
      <div className="bt-toolbar">
        <span className="tag">状态描述 · 非仓位建议</span>
        <span className="axis-label">区域词：冷清 / 便宜 / 超跌 / 亢奋 / 资产荒 · 不用利多/利空五档</span>
      </div>
      <div className="banner bt-banner">
        <b>状态描述 · 非仓位建议</b>
        <span>
          本页只描述市场状态与区域，不映射仓位、不给买卖建议；与综合分（机会温度）、MA200（趋势风控）维度不同。乖离为 MA200 下方内的深度细化。点击卡片展开历史分位图。
        </span>
      </div>

      {payload.composite && <CompositeHead comp={payload.composite} />}

      {payload.groups.map((g) => {
        const items = g.items.map((k) => byKey.get(k)).filter((c): c is MarketTempCard => Boolean(c))
        const openCard = openKey ? items.find((c) => c.key === openKey) : undefined
        return (
          <section className="mt-group" key={g.key}>
            <div className="mt-group-head">
              <h2>{g.name}</h2>
              <span>{items.length} 项</span>
              {g.key === 'emotion' && <span className="mt-group-note">换手越低越冷；破净率越高越冷</span>}
            </div>
            <div className="mt-grid">
              {items.map((c) => {
                const expanded = openKey === c.key
                const wg = compByKey.get(c.key)
                const offCard = wg?.gate === 'OFF'
                const eps = c.episodes
                  .map((e) => `${e.date.slice(0, 7)} ${cardValue(c, e.value)}${e.label ? `（${e.label}）` : ''}`)
                  .join(' · ')
                return (
                  <div
                    key={c.key}
                    className={`panel mt-card${offCard ? ' off' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-expanded={expanded}
                    onClick={() => setOpenKey((cur) => (cur === c.key ? null : c.key))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setOpenKey((cur) => (cur === c.key ? null : c.key))
                      }
                    }}
                  >
                    <div className="mt-card-head">
                      <h3>{c.name}</h3>
                      <RegionTag region={c.region} tone={c.regionTone} />
                    </div>
                    {wg && (
                      <>
                        <div className="mt-card-meta">
                          <span className="mt-wbadge num">权 {fmtWeight(wg.weight)}</span>
                          {wg.gate !== 'on' && (
                            <span className={`mt-gbadge ${badgeClass(wg.gate)}`}>
                              {wg.gate === 'OFF' ? '门控 OFF' : wg.gate}
                            </span>
                          )}
                        </div>
                        {wg.cond && <div className="mt-card-cond">{wg.cond}</div>}
                      </>
                    )}
                    <div className="mt-card-val">
                      <span className="mt-v num">{fmtNum(c.key, c.value)}</span>
                      {c.value !== null && c.unit && <span className="mt-u">{c.unit}</span>}
                      {c.value === null && <span className="mt-u">数据待补</span>}
                      <span className="mt-gran">{c.daily ? '日频 · 5年分位' : '月频 · 全历史'}</span>
                      {c.pct !== null && <span className="mt-p num">分位 {c.pct.toFixed(1)}%</span>}
                      {c.term !== null && (
                        <span className="mt-p num">
                          {c.termLabel ?? '期限'} {fmtNum('spread', c.term)}
                        </span>
                      )}
                      {c.period && <span className="mt-period num">{c.period.length > 7 ? c.period : c.period}</span>}
                    </div>
                    <div className="mt-sem">{c.sem}</div>
                    {eps && <div className="mt-ep">对照：{eps}</div>}
                    {c.eventNote && <div className="mt-event">{c.eventNote}</div>}
                    <div className="mt-caveat">{c.caveat}</div>
                    {c.disclosure && <div className="mt-disclosure">{c.disclosure}</div>}
                    <div className="mt-more">
                      {expanded ? '点击收起历史图' : `点击展开历史图 ${c.daily ? '（3/5/10 年）' : '（全历史月轴）'}`}
                    </div>
                  </div>
                )
              })}
            </div>
            {openCard && <MarketDrawer card={openCard} tokens={tokens} />}
          </section>
        )
      })}

      <p className="note-line mt-relation">{payload.relationNote}</p>
      <div className="bt-foot">
        <span>{payload.footerNote}</span>
        <span>状态描述 · 非仓位建议</span>
      </div>
      {loading && <div className="sr-only">加载中</div>}
    </div>
  )
}
