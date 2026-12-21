import type { ReactNode } from 'react'

export type DotTone = 'ok' | 'warn' | 'bad' | 'info' | 'cold' | 'warm' | 'neutral'

export function StatusDot({ tone }: { tone: DotTone }) {
  const cls = tone === 'ok' || tone === 'info' ? '' : tone
  return <i className={`dot ${cls}`.trim()} aria-hidden="true" />
}

export function Panel({
  title,
  hint,
  className,
  children,
  id,
}: {
  title?: ReactNode
  hint?: ReactNode
  className?: string
  children: ReactNode
  id?: string
}) {
  return (
    <section className={`panel ${className ?? ''}`.trim()} id={id}>
      {title !== undefined && (
        <div className="panel-head">
          <h2>{title}</h2>
          {hint !== undefined && <span className="panel-hint">{hint}</span>}
        </div>
      )}
      {children}
    </section>
  )
}

export function Skeleton({ height = 12, width = '100%', style }: { height?: number | string; width?: number | string; style?: React.CSSProperties }) {
  return <div className="skeleton" style={{ height, width, ...style }} aria-hidden="true" />
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="banner banner-error" role="alert">
      读取失败：{message}
      {onRetry && (
        <button className="btn btn-ghost" style={{ height: 24, marginLeft: 8 }} onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  )
}

export function RefreshIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
      <path d="M13.5 2.5v3h-3" />
    </svg>
  )
}
