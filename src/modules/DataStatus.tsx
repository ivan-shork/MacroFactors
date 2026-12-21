import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DataStatusPayload, DecisionSnapshot, SourceStatusView, V2StatusPayload } from '../../shared/panel-types'
import type { SyncProgressEvent } from '../../shared/sync-progress'
import { fmtDateTime, fmtSigned, sanitizeResearchReason } from '../../shared/panel-logic'
import { ErrorBanner, Panel, Skeleton, StatusDot } from '../components/ui'

function fmtSourceDate(d: string | null): string {
  if (!d) return '—'
  const s = d.trim()
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}`
  return s
}

function lagDays(d: string | null): number | null {
  if (!d) return null
  const s = d.trim()
  let y: number
  let m: number
  let day: number
  if (/^\d{8}$/.test(s)) {
    y = Number(s.slice(0, 4))
    m = Number(s.slice(4, 6))
    day = Number(s.slice(6, 8))
  } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    y = Number(s.slice(0, 4))
    m = Number(s.slice(5, 7))
    day = Number(s.slice(8, 10))
  } else return null
  const dUtc = Date.UTC(y, m - 1, day)
  const now = new Date()
  const nowUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.max(0, Math.round((nowUtc - dUtc) / 86400000))
}

const STATUS_LABEL: Record<string, string> = {
  ok: '成功',
  warn: '警告',
  failed: '失败',
  rate_limited: '限流',
  skipped: '跳过',
  running: '同步中',
  fail: '未通过',
}

function isAbnormal(s: SourceStatusView): boolean {
  return s.status !== 'ok' || s.validationStatus === 'warn' || s.validationStatus === 'fail'
}

function sourceDotTone(s: SourceStatusView): 'ok' | 'warn' | 'bad' | 'info' {
  if (s.status === 'failed' || s.validationStatus === 'fail') return 'bad'
  if (s.status === 'running') return 'warn'
  if (s.status === 'warn' || s.status === 'rate_limited' || s.status === 'skipped' || s.validationStatus === 'warn') return 'warn'
  return 'ok'
}

function SourceRow({
  src,
  expanded,
  onToggle,
}: {
  src: SourceStatusView
  expanded: boolean
  onToggle: () => void
}) {
  const abnormal = isAbnormal(src)
  const tone = sourceDotTone(src)
  const lag = lagDays(src.lastDate)
  const statusText = src.status === 'ok' ? '' : STATUS_LABEL[src.status ?? ''] ?? src.status ?? ''
  const color = tone === 'bad' ? 'var(--error)' : tone === 'warn' ? 'var(--warm-3)' : 'var(--text-2)'
  return (
    <div className="source-row">
      <button type="button" className="source-row-head" aria-expanded={expanded} onClick={onToggle}>
        <StatusDot tone={tone} />
        <span className="name" title={src.nameZh}>
          {src.nameZh}
          {src.key === 'margin' && <span className="muted"> · 数据截至 T−1</span>}
          {statusText && <span style={{ color, marginLeft: 8, fontSize: 11 }}>{statusText}</span>}
        </span>
        <span className="date num">{fmtSourceDate(src.lastDate)}</span>
        <span className="lag num">{lag !== null ? `滞后 ${lag} 天` : '—'}</span>
        <span className="chev" aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>
      {expanded && (
        <div className="source-detail">
          <dl className="kv">
            <dt>来源</dt>
            <dd>
              {src.provider} · {src.freq}
            </dd>
            <dt>表 / 接口</dt>
            <dd>
              <span className="mono">{src.rawTable ?? '—'}</span>
              {src.api ? <span className="mono"> · {src.api}</span> : null}
            </dd>
            <dt>覆盖区间</dt>
            <dd className="num">
              {src.minDate ? `${fmtSourceDate(src.minDate)} ~ ${fmtSourceDate(src.maxDate)}` : '—'}
            </dd>
            <dt>最近同步</dt>
            <dd className="num">
              {fmtDateTime(src.lastSyncAt)}
              {src.okAt && src.okAt !== src.lastSyncAt ? `（上次成功 ${fmtDateTime(src.okAt)}）` : ''}
            </dd>
            <dt>有效行数</dt>
            <dd className="num">
              {src.totalRows !== null ? src.totalRows.toLocaleString('en-US') : '—'} 行
              {src.rowCount !== null ? ` · 本次 ${src.rowCount}` : ''}
            </dd>
            <dt>数据校验</dt>
            <dd>
              {src.validationStatus ? `${STATUS_LABEL[src.validationStatus] ?? src.validationStatus}（${fmtDateTime(src.validationAt)}）` : '—'}
              {src.validationIssues.length > 0 && (
                <ul className="issues">
                  {src.validationIssues.slice(0, 6).map((x, i) => (
                    <li key={i}>{x}</li>
                  ))}
                  {src.validationIssues.length > 6 && <li>… 其余 {src.validationIssues.length - 6} 项见 sync_log.notes</li>}
                </ul>
              )}
            </dd>
            {src.error && (
              <>
                <dt>错误</dt>
                <dd className="err">{src.error}</dd>
              </>
            )}
            {src.note && (
              <>
                <dt>备注</dt>
                <dd className="note">{src.note}</dd>
              </>
            )}
            <dt>说明</dt>
            <dd>{src.description}</dd>
          </dl>
          {abnormal && src.status === 'warn' && src.key === 'shibor_lpr' && (
            <div className="muted" style={{ marginTop: 4 }}>
              主源（Tushare）配额保护期回退到 akshare 源；数据仍正常入库，下一次同步会重试主源。
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface ProgressState {
  running: boolean
  runId: string | null
  started: number
  done: number
  total: number
  current: string | null
  ok: number
  warn: number
  failed: number
  skipped: number
  rateLimited: number
}

function DecisionRow({
  snap,
  expanded,
  onToggle,
  research,
}: {
  snap: DecisionSnapshot
  expanded: boolean
  onToggle: () => void
  research: boolean
}) {
  const posText =
    snap.finalPosition === null ? '—' : research ? `${(snap.finalPosition * 100).toFixed(0)}%` : `${(snap.finalPosition * 10).toFixed(1)} 成`
  const gradeText = snap.grade === null ? '—' : research ? `第 ${snap.grade} 档` : (snap.gradeLabel ?? `第 ${snap.grade} 档`)
  const reasonText = research ? sanitizeResearchReason(snap.reason) : snap.reason
  return (
    <>
      <tr onClick={onToggle} aria-expanded={expanded}>
        <td className="num nowrap">{snap.asofDate}</td>
        <td className="num nowrap">{snap.score !== null ? snap.score.toFixed(1) : '—'}</td>
        <td className="nowrap">{gradeText}</td>
        <td className="num nowrap">{posText}</td>
        <td className="reason-cell" title={reasonText}>
          {reasonText || '—'}
        </td>
        <td className="num nowrap">{snap.postReturnPct !== null ? `${fmtSigned(snap.postReturnPct, 1)}%` : '—'}</td>
      </tr>
      {expanded && (
        <tr className="decision-expand">
          <td colSpan={6}>
            <div className="snapshot">
              <div>
                <dl className="kv">
                  <dt>综合分</dt>
                  <dd className="num">{snap.score !== null ? snap.score.toFixed(1) : '—'}</dd>
                  <dt>Z / m / s</dt>
                  <dd className="num">
                    {snap.z !== null ? fmtSigned(snap.z, 2) : '—'} / {snap.m !== null ? snap.m.toFixed(1) : '—'} / {snap.s !== null ? snap.s.toFixed(1) : '—'}
                  </dd>
                  <dt>可用因子</dt>
                  <dd className="num">{snap.nAvailable}</dd>
                  <dt>数据截止</dt>
                  <dd className="num">{snap.dataCutoff ?? '—'}</dd>
                </dl>
              </div>
              <div>
                <dl className="kv">
                  <dt>风控叠加</dt>
                  <dd>{snap.overlayState ? `触发 ×${snap.overlayFactor}` : '未触发'}</dd>
                  <dt>缺因子沿用</dt>
                  <dd>{snap.carryUsed ? '是' : '否'}</dd>
                  <dt>决策日</dt>
                  <dd className="num">{snap.asofDate}</dd>
                  <dt>事后收益</dt>
                  <dd className="num">{snap.postReturnPct !== null ? `${fmtSigned(snap.postReturnPct, 1)}%（沪深300，自决策日收盘）` : '—'}</dd>
                </dl>
              </div>
              <div className="full">
                <div className="label" style={{ marginBottom: 4 }}>
                  各因子分位
                </div>
                <div className="factor-list">
                  {snap.factors.map((f) => (
                    <span key={f.factorName}>
                      <span className="fn">{f.nameZh}</span>{' '}
                      <span className="num">{f.percentile !== null ? `${Math.round(f.percentile)}%` : f.status === 'ok' ? '—' : '不可用'}</span>
                    </span>
                  ))}
                </div>
              </div>
              <div className="full">
                <div className="label" style={{ marginBottom: 4 }}>
                  当时理由
                </div>
                <div className="reason-text">{reasonText || '—'}</div>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

export default function DataStatus({ refreshKey, onSynced, v2 }: { refreshKey: number; onSynced: () => void; v2?: V2StatusPayload | null }) {
  const [payload, setPayload] = useState<DataStatusPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expandedSrc, setExpandedSrc] = useState<Record<string, boolean>>({})
  const [expandedDecision, setExpandedDecision] = useState<string | null>(null)
  const [progress, setProgress] = useState<ProgressState | null>(null)
  const [syncMsg, setSyncMsg] = useState<{ tone: 'ok' | 'warn' | 'bad'; text: string } | null>(null)
  const progressRef = useRef<ProgressState | null>(null)
  const onSyncedRef = useRef(onSynced)
  onSyncedRef.current = onSynced

  const load = useCallback(async () => {
    try {
      if (!window.macroApi?.getDataStatus) throw new Error('未检测到 preload 桥接（window.macroApi）')
      const p = await window.macroApi.getDataStatus()
      setPayload(p)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  useEffect(() => {
    if (!window.macroApi?.onSyncProgress) return
    const off = window.macroApi.onSyncProgress((ev: SyncProgressEvent) => {
      const cur = progressRef.current
      const apply = (next: ProgressState | null) => {
        progressRef.current = next
        setProgress(next)
      }
      if (ev.type === 'run-id') {
        if (cur) apply({ ...cur, runId: ev.runId })
        return
      }
      if (ev.type === 'source-start') {
        if (cur) apply({ ...cur, started: cur.started + 1, current: ev.nameZh })
        return
      }
      if (ev.type === 'source-done') {
        if (!cur) return
        const next: ProgressState = {
          ...cur,
          done: cur.done + 1,
          current: null,
          ok: cur.ok + (ev.status === 'ok' ? 1 : 0),
          warn: cur.warn + (ev.status === 'warn' ? 1 : 0),
          failed: cur.failed + (ev.status === 'failed' ? 1 : 0),
          skipped: cur.skipped + (ev.status === 'skipped' ? 1 : 0),
          rateLimited: cur.rateLimited + (ev.status === 'rate_limited' ? 1 : 0),
        }
        apply(next)
        return
      }
      if (ev.type === 'rejected' || (ev.type === 'error' && ev.rejected)) {
        apply(null)
        setSyncMsg({ tone: 'warn', text: ev.message })
        void load()
        return
      }
      if (ev.type === 'error') {
        apply(null)
        setSyncMsg({ tone: 'bad', text: ev.message })
        void load()
        return
      }
      if (ev.type === 'done') {
        const done = cur
        apply(null)
        if (ev.exitCode === 0) {
          setSyncMsg({
            tone: 'ok',
            text: `同步完成：成功 ${done?.ok ?? 0} · 警告 ${done?.warn ?? 0} · 跳过 ${done?.skipped ?? 0} · 限流 ${done?.rateLimited ?? 0} · 失败 ${done?.failed ?? 0}`,
          })
        } else {
          setSyncMsg({
            tone: 'bad',
            text: `同步结束但存在失败项（退出码 ${ev.exitCode ?? '—'}）：失败 ${done?.failed ?? 0} · 限流 ${done?.rateLimited ?? 0}${done?.ok ? ` · 成功 ${done.ok}` : ''}`,
          })
        }
        onSyncedRef.current()
        void load()
      }
    })
    return off
  }, [load])

  const startSync = async () => {
    setSyncMsg(null)
    try {
      if (!window.macroApi?.startSync) throw new Error('未检测到 preload 桥接（window.macroApi）')
      const res = await window.macroApi.startSync()
      if (!res.started) {
        setSyncMsg({ tone: res.rejected ? 'warn' : 'bad', text: res.message })
        void load()
        return
      }
      const total = payload?.summary.totalSources ?? 20
      const next: ProgressState = {
        running: true,
        runId: res.runId ?? null,
        started: 0,
        done: 0,
        total,
        current: null,
        ok: 0,
        warn: 0,
        failed: 0,
        skipped: 0,
        rateLimited: 0,
      }
      progressRef.current = next
      setProgress(next)
    } catch (e) {
      setSyncMsg({ tone: 'bad', text: e instanceof Error ? e.message : String(e) })
    }
  }

  const orderedSources = useMemo(() => {
    if (!payload) return []
    const weight = (s: SourceStatusView): number => {
      if (s.status === 'failed' || s.validationStatus === 'fail') return 0
      if (s.status === 'running') return 1
      if (s.status === 'warn' || s.status === 'rate_limited' || s.status === 'skipped' || s.validationStatus === 'warn') return 2
      if (s.status === null) return 3
      return 4
    }
    return payload.sources.slice().sort((a, b) => weight(a) - weight(b))
  }, [payload])

  // signal_log（综合分/档位/仓位）在三态下都只是研究记录（factor-spec-v2 §7.3）
  const research = true
  const busy = Boolean(progress?.running) || Boolean(payload?.summary.running)
  const attention = payload ? payload.sources.filter(isAbnormal).length : 0
  const validationWarn = payload ? payload.sources.filter((s) => s.validationStatus === 'warn' || s.validationStatus === 'fail').length : 0

  return (
    <div className="module-enter">
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <div className="data-layout">
        <Panel className="sources-panel" title="数据源状态" hint={`最近同步 ${fmtDateTime(payload?.summary.lastRunAt ?? null)}`}>
          <div className="sync-bar">
            <span className="summary">
              {payload ? (
                <>
                  <span className="num">{payload.summary.totalSources}</span> 个数据源 ·{' '}
                  {attention > 0 ? (
                    <span style={{ color: payload.summary.failedSources > 0 ? 'var(--error)' : 'var(--warm-3)' }}>
                      {attention} 个需注意
                      {payload.summary.warnSources > 0 || validationWarn > 0
                        ? `（${[payload.summary.warnSources > 0 ? `状态警告 ${payload.summary.warnSources}` : '', validationWarn > 0 ? `校验提醒 ${validationWarn}` : ''].filter(Boolean).join(' · ')}）`
                        : ''}
                      {payload.summary.failedSources > 0 ? `（失败/限流 ${payload.summary.failedSources}）` : ''}
                    </span>
                  ) : (
                    '全部正常'
                  )}
                </>
              ) : (
                <Skeleton height={12} width={180} />
              )}
            </span>
            <button type="button" className="btn btn-primary" disabled={busy || !payload} onClick={() => void startSync()}>
              {busy ? '同步中…' : '立即同步'}
            </button>
          </div>
          {progress?.running && (
            <div className="sync-progress">
              正在同步 {progress.done}/{progress.total}
              {progress.current ? ` · ${progress.current}` : ''} · 成功 {progress.ok} · 警告 {progress.warn}
              <div className="line">
                <i style={{ width: `${progress.total ? Math.min(100, (progress.done / progress.total) * 100) : 0}%` }} />
              </div>
            </div>
          )}
          {syncMsg && (
            <div className={`sync-msg ${syncMsg.tone}`} role="status">
              {syncMsg.text}
            </div>
          )}
          {payload && !payload.tokenConfigured && (
            <div className="banner banner-warn" style={{ margin: '10px 20px 0' }}>
              未检测到环境变量 TUSHARE_TOKEN：需要 Token 的数据源会跳过并在日志记录原因，免费源不受影响。
            </div>
          )}
          <div className="source-list">
            {payload
              ? orderedSources.map((s) => (
                  <SourceRow
                    key={s.key}
                    src={s}
                    expanded={expandedSrc[s.key] ?? isAbnormal(s)}
                    onToggle={() => setExpandedSrc((m) => ({ ...m, [s.key]: !(m[s.key] ?? isAbnormal(s)) }))}
                  />
                ))
              : [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                  <div key={i} style={{ padding: '12px 20px' }}>
                    <Skeleton height={14} />
                  </div>
                ))}
          </div>
        </Panel>

        <Panel
          className="log-panel"
          title="决策日志"
          hint={
            <span>
              {research && (
                <span className="log-badge" style={{ marginRight: 8 }}>
                  研究记录，非执行建议
                </span>
              )}
              {payload ? `${payload.strategyLabel} · 最近 ${payload.decisionLog.length} 期` : '加载中'}
            </span>
          }
        >
          <div style={{ overflowX: 'auto' }}>
            <table className="decision-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th className="num">综合分</th>
                  <th>{research ? '档位（研究）' : '档位'}</th>
                  <th className="num">{research ? '仓位（研究）' : '最终仓位'}</th>
                  <th>理由</th>
                  <th className="num">事后收益（沪深300）</th>
                </tr>
              </thead>
              <tbody>
                {payload ? (
                  payload.decisionLog.length ? (
                    payload.decisionLog.map((d) => (
                      <DecisionRow
                        key={d.asofDate}
                        snap={d}
                        research={research}
                        expanded={expandedDecision === d.asofDate}
                        onToggle={() => setExpandedDecision((cur) => (cur === d.asofDate ? null : d.asofDate))}
                      />
                    ))
                  ) : (
                    <tr>
                      <td colSpan={6}>
                        <div className="empty-state">尚无决策记录。</div>
                      </td>
                    </tr>
                  )
                ) : (
                  [0, 1, 2, 3, 4].map((i) => (
                    <tr key={i}>
                      <td colSpan={6}>
                        <Skeleton height={14} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {research && (
            <div className="page-meta" style={{ padding: '10px 20px 14px' }}>
              决策日志来自 signal_log 历史快照（不事后重算）；三态下均为研究记录，不作为交易依据。事后收益为沪深300自决策日收盘至最新收盘的涨跌幅。
            </div>
          )}
          {v2?.panelState.position_mode === 'advice' && v2.forward.decisions.length > 0 && (
            <>
              <div className="divider" />
              <div className="panel-head" style={{ paddingTop: 4 }}>
                <h2>纸面跟踪/基线建议 · 调仓记录</h2>
                <span className="panel-hint">forward_track_decision · 纸面记录，非真实持仓</span>
              </div>
              <table className="decision-table">
                <thead>
                  <tr>
                    <th>决策日</th>
                    <th className="num">叠加状态</th>
                    <th className="num">次日生效权重</th>
                    <th className="num">恢复成本</th>
                    <th>备注</th>
                  </tr>
                </thead>
                <tbody>
                  {v2.forward.decisions.slice(-12).reverse().map((d) => (
                    <tr key={d.asofDate} style={{ cursor: 'default' }}>
                      <td className="num nowrap">
                        {d.asofDate.slice(0, 4)}-{d.asofDate.slice(4, 6)}-{d.asofDate.slice(6, 8)}
                      </td>
                      <td className="num">{d.overlayState ? `触发 ×${d.overlayFactor ?? 0.8}` : '未触发'}</td>
                      <td className="num">{d.heldPosition !== null ? `${(d.heldPosition * 100).toFixed(0)}%` : '—'}</td>
                      <td className="num">{d.resetCost !== null ? `${(d.resetCost * 100).toFixed(3)}%` : '—'}</td>
                      <td className="reason-cell">{d.note ?? '月末恢复'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Panel>
      </div>
      {payload && (
        <div className="page-meta" style={{ marginTop: 10 }}>
          生成时间 {payload.generatedAt}
        </div>
      )}
    </div>
  )
}
