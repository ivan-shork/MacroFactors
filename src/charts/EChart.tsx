import { useEffect, useRef } from 'react'
import { init, connect, type EChartsCoreOption, type EChartsType } from 'echarts/core'
import { ensureCharts } from './chartTheme'

interface EChartProps {
  option: EChartsCoreOption
  className?: string
  ariaLabel?: string
  /** 非空时把图加入 ECharts connect 组（多图十字准星联动） */
  connectGroup?: string
}

/** 单个 ECharts 5 canvas 实例（按需引入，主题在 chartTheme.ts）；容器尺寸变化时自动 resize */
export default function EChart({ option, className, ariaLabel, connectGroup }: EChartProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<EChartsType | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    ensureCharts()
    const chart = init(host, undefined, { renderer: 'canvas' })
    chartRef.current = chart
    if (connectGroup) {
      chart.group = connectGroup
      connect(connectGroup)
    }
    const ro = new ResizeObserver(() => {
      try {
        chart.resize()
      } catch {
        /* 已销毁时忽略 */
      }
    })
    ro.observe(host)
    return () => {
      ro.disconnect()
      chart.dispose()
      chartRef.current = null
    }
  }, [connectGroup])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return
    try {
      chart.setOption(option, { notMerge: true })
    } catch {
      /* 图表数据为空或容器尚未布局时忽略，下次更新会重绘 */
    }
  }, [option])

  return <div ref={hostRef} className={`chart-box ${className ?? ''}`} role="img" aria-label={ariaLabel} />
}
