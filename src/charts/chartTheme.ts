/**
 * ECharts 5 单一主题与图表配置（design-spec §6.1–§6.3）：
 * - 全部 2D 图表走 echarts/core 按需引入 + canvas 渲染；
 * - 颜色 / 字号运行时从 tokens.css 的 CSS 变量读取，不在配置里写死 hex；
 * - 背景透明、只画水平网格（line-2 的 60%）、轴线隐藏、刻度 11px text-3；
 * - Tooltip 用 bg-2 实底 + line-2 边框、无阴影、无箭头、12px，十字准星 1px 18% 白；
 * - 首次绘制 320ms cubicOut，更新 200ms；减少动态效果时归零。
 */
import { init, use, connect, type EChartsCoreOption, type EChartsType } from 'echarts/core'
import { LineChart, ScatterChart } from 'echarts/charts'
import { GridComponent, TooltipComponent, MarkLineComponent, MarkAreaComponent, LegendComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { fmtCompactDate, fmtSigned, formatFactorValue, GRADE_LABELS } from '../../shared/panel-logic'
import type { CurveView, FactorHistoryPoint, FactorSnapshot, MacroChartSeries, TrendPoint } from '../../shared/panel-types'

let registered = false
export function ensureCharts(): void {
  if (registered) return
  use([LineChart, ScatterChart, GridComponent, TooltipComponent, MarkLineComponent, MarkAreaComponent, LegendComponent, CanvasRenderer])
  registered = true
}

export interface ChartTokens {
  bg0: string
  bg1: string
  bg2: string
  line1: string
  line2: string
  line3: string
  text1: string
  text2: string
  text3: string
  cold1: string
  cold2: string
  cold3: string
  neutral: string
  warm1: string
  warm2: string
  warm3: string
  error: string
  bandColdStrong: string
  bandCold: string
  bandNeutral: string
  bandWarm: string
  fontNum: string
  fontUi: string
}

export function readChartTokens(): ChartTokens {
  const cs = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback
  return {
    bg0: v('--bg-0', '#0A0D12'),
    bg1: v('--bg-1', '#0F131A'),
    bg2: v('--bg-2', '#151A23'),
    line1: v('--line-1', 'rgba(255,255,255,0.06)'),
    line2: v('--line-2', 'rgba(255,255,255,0.10)'),
    line3: v('--line-3', 'rgba(255,255,255,0.18)'),
    text1: v('--text-1', '#E8ECF2'),
    text2: v('--text-2', '#A3ADBB'),
    text3: v('--text-3', '#7A8492'),
    cold1: v('--cold-1', 'rgba(91,155,255,0.14)'),
    cold2: v('--cold-2', '#3F6FB8'),
    cold3: v('--cold-3', '#5B9BFF'),
    neutral: v('--neutral', '#8A94A3'),
    warm1: v('--warm-1', 'rgba(240,162,60,0.14)'),
    warm2: v('--warm-2', '#B8792A'),
    warm3: v('--warm-3', '#F0A23C'),
    error: v('--error', '#EE6C62'),
    bandColdStrong: v('--band-cold-strong', 'rgba(91,155,255,0.14)'),
    bandCold: v('--band-cold', 'rgba(91,155,255,0.07)'),
    bandNeutral: v('--band-neutral', 'rgba(255,255,255,0.04)'),
    bandWarm: v('--band-warm', 'rgba(240,162,60,0.12)'),
    fontNum: v('--font-num', 'Geist, sans-serif'),
    fontUi: v('--font-ui', 'sans-serif'),
  }
}

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

const GRID_LINE = 'rgba(255,255,255,0.06)'
const CROSS_LINE = 'rgba(255,255,255,0.18)'

function baseOption(tokens: ChartTokens): EChartsCoreOption {
  const anim = reducedMotion() ? 0 : 320
  return {
    backgroundColor: 'transparent',
    animation: anim > 0,
    animationDuration: anim,
    animationEasing: 'cubicOut',
    animationDurationUpdate: reducedMotion() ? 0 : 200,
    textStyle: { fontFamily: tokens.fontUi, color: tokens.text2 },
  }
}

function tooltip(tokens: ChartTokens): Record<string, unknown> {
  return {
    trigger: 'axis',
    confine: true,
    backgroundColor: tokens.bg2,
    borderColor: tokens.line2,
    borderWidth: 1,
    padding: [6, 10],
    transitionDuration: 0,
    extraCssText: 'box-shadow:none;border-radius:6px;',
    textStyle: { color: tokens.text1, fontSize: 12, fontFamily: tokens.fontUi },
    axisPointer: {
      type: 'line',
      lineStyle: { color: CROSS_LINE, width: 1, type: 'solid' },
    },
  }
}

function categoryAxis(tokens: ChartTokens, data: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'category',
    data,
    boundaryGap: false,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: tokens.text3,
      fontSize: 11,
      fontFamily: tokens.fontNum,
      hideOverlap: true,
      formatter: (v: string) => (v.length >= 10 ? v.slice(2, 7) : v),
    },
    splitLine: { show: false },
    ...extra,
  }
}

function valueAxis(tokens: ChartTokens, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'value',
    scale: true,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum },
    splitLine: { show: true, lineStyle: { color: GRID_LINE, width: 1 } },
    ...extra,
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// ---------------------------------------------------------------------------
// 总览走势：综合分（无仓位模式） / 建议仓位轨迹（完整模式）
// ---------------------------------------------------------------------------
export function scoreTrendOption(tokens: ChartTokens, trend: TrendPoint[], median: number | null): EChartsCoreOption {
  const pts = trend.filter((t) => t.score !== null)
  const x = pts.map((t) => t.asofDate)
  const y = pts.map((t) => Number(t.score))
  const last = pts.length ? { x: x[x.length - 1], y: y[y.length - 1] } : null
  return {
    ...baseOption(tokens),
    grid: { left: 4, right: 12, top: 14, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'line', lineStyle: { color: CROSS_LINE, width: 1, type: 'dashed' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ axisValue: string; dataIndex: number }>
        if (!arr?.length) return ''
        const i = arr[0].dataIndex
        const t = pts[i]
        const z = t.z !== null ? ` · Z ${fmtSigned(t.z, 2)}σ` : ''
        return `<b>${esc(t.asofDate)} · 综合分 ${Number(t.score).toFixed(1)}</b>${z}`
      },
    },
    xAxis: categoryAxis(tokens, x),
    yAxis: valueAxis(tokens, { min: 0, max: 100, interval: 50, scale: false, axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => String(v) } }),
    series: [
      {
        type: 'line',
        data: y,
        symbol: 'none',
        lineStyle: { color: tokens.text1, width: 1.5 },
        areaStyle: { color: 'rgba(232,236,242,0.07)' },
        emphasis: { disabled: true },
        markLine: median !== null
          ? {
              silent: true,
              symbol: 'none',
              label: { show: true, position: 'insideEndTop', color: tokens.text3, fontSize: 11, formatter: `中位数 ${Math.round(median)}` },
              lineStyle: { color: 'rgba(255,255,255,0.14)', width: 1, type: 'dashed' },
              data: [{ yAxis: median }],
            }
          : undefined,
      },
      ...(last
        ? [
            {
              type: 'scatter',
              data: [[last.x, last.y]],
              symbol: 'circle',
              symbolSize: 9,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 1.5 },
              tooltip: { show: false },
              z: 5,
              silent: true,
            },
          ]
        : []),
    ],
  }
}

export function positionTrendOption(tokens: ChartTokens, trend: TrendPoint[]): EChartsCoreOption {
  const pts = trend.filter((t) => t.finalPositionCheng !== null)
  const x = pts.map((t) => t.asofDate)
  const y = pts.map((t) => Number(t.finalPositionCheng))
  const last = pts.length ? { x: x[x.length - 1], y: y[y.length - 1] } : null
  return {
    ...baseOption(tokens),
    grid: { left: 4, right: 12, top: 14, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'line', lineStyle: { color: CROSS_LINE, width: 1, type: 'dashed' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const t = pts[arr[0].dataIndex]
        const pos = t.finalPositionCheng !== null ? `${Number(t.finalPositionCheng).toFixed(1)} 成` : '—'
        const g = t.grade !== null ? `档位 ${GRADE_LABELS[t.grade] ?? t.grade}` : '—'
        const ov = t.overlayState ? ` × ${t.overlayFactor}` : ''
        const sc = t.score !== null ? ` · 综合分 ${t.score.toFixed(1)}` : ''
        return `<b>${esc(t.asofDate)} · ${pos}</b><br><span style="color:${tokens.text2}">${g}${ov}${sc}</span>`
      },
    },
    xAxis: categoryAxis(tokens, x),
    yAxis: valueAxis(tokens, {
      min: 0,
      max: 10,
      interval: 5,
      scale: false,
      axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => `${v}` },
    }),
    series: [
      {
        type: 'line',
        step: 'end',
        data: y,
        symbol: 'none',
        lineStyle: { color: tokens.text1, width: 1.5 },
        areaStyle: { color: 'rgba(232,236,242,0.07)' },
        emphasis: { disabled: true },
      },
      ...(last
        ? [
            {
              type: 'scatter',
              data: [[last.x, last.y]],
              symbol: 'circle',
              symbolSize: 9,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 1.5 },
              silent: true,
              z: 5,
            },
          ]
        : []),
    ],
  }
}

// ---------------------------------------------------------------------------
// factor-spec-v2 三态：B2 静态参考曲线（样本内）/ 纸面跟踪净值（候选 vs B2）
// ---------------------------------------------------------------------------
export function v2ReferenceCurveOption(tokens: ChartTokens, points: Array<{ month: string; b2: number | null }>): EChartsCoreOption {
  const pts = points.filter((p) => p.b2 !== null)
  const x = pts.map((p) => p.month)
  const y = pts.map((p) => Number(p.b2))
  const last = pts.length ? { x: x[x.length - 1], y: y[y.length - 1] } : null
  return {
    ...baseOption(tokens),
    grid: { left: 6, right: 12, top: 12, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'line', lineStyle: { color: CROSS_LINE, width: 1, type: 'dashed' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const i = arr[0].dataIndex
        return `<b>${esc(x[i])} · B2 净值 ${y[i].toFixed(3)}</b><br><span style="color:${tokens.text2}">静态参考，非建议</span>`
      },
    },
    xAxis: categoryAxis(tokens, x, { axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, hideOverlap: true, formatter: (v: string) => v } }),
    yAxis: valueAxis(tokens, {
      scale: true,
      axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => compactNum(v) },
    }),
    series: [
      {
        type: 'line',
        data: y,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { color: tokens.text2, width: 1.5 },
        itemStyle: { color: tokens.text2 },
        emphasis: { disabled: true },
      },
      ...(last
        ? [
            {
              type: 'scatter',
              data: [[last.x, last.y]],
              symbol: 'circle',
              symbolSize: 8,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text2, borderWidth: 1.5 },
              silent: true,
              z: 5,
            },
          ]
        : []),
    ],
  }
}

export function v2TrackingCurveOption(tokens: ChartTokens, points: Array<{ date: string; candidate: number | null; b2: number | null }>): EChartsCoreOption {
  const pts = points.filter((p) => p.candidate !== null || p.b2 !== null)
  const x = pts.map((p) => p.date)
  const cand = pts.map((p) => (p.candidate === null ? null : Number(p.candidate)))
  const b2 = pts.map((p) => (p.b2 === null ? null : Number(p.b2)))
  const lastWith = (arr: Array<number | null>): { x: string; y: number } | null => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] !== null) return { x: x[i], y: arr[i] as number }
    return null
  }
  const lastC = lastWith(cand)
  const lastB = lastWith(b2)
  return {
    ...baseOption(tokens),
    grid: { left: 6, right: 12, top: 12, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'cross', lineStyle: { color: CROSS_LINE, width: 1, type: 'solid' }, crossStyle: { color: CROSS_LINE, width: 1, type: 'solid' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const i = arr[0].dataIndex
        const c = cand[i] === null ? '—' : (cand[i] as number).toFixed(3)
        const b = b2[i] === null ? '—' : (b2[i] as number).toFixed(3)
        return `<b>${esc(x[i])}</b><br><span style="color:${tokens.text2}">候选 ${c} · B2 ${b}</span>`
      },
    },
    xAxis: categoryAxis(tokens, x, { axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, hideOverlap: true, formatter: (v: string) => v.slice(5) } }),
    yAxis: valueAxis(tokens, {
      scale: true,
      axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => compactNum(v) },
    }),
    series: [
      {
        type: 'line',
        name: 'B2',
        data: b2,
        showSymbol: false,
        connectNulls: false,
        lineStyle: { color: tokens.text2, width: 1 },
        itemStyle: { color: tokens.text2 },
        emphasis: { disabled: true },
      },
      {
        type: 'line',
        name: '候选',
        data: cand,
        showSymbol: false,
        connectNulls: false,
        lineStyle: { color: tokens.text1, width: 1.5 },
        itemStyle: { color: tokens.text1 },
        emphasis: { disabled: true },
      },
      ...(lastC
        ? [
            {
              type: 'scatter',
              data: [[lastC.x, lastC.y]],
              symbol: 'circle',
              symbolSize: 8,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 1.5 },
              silent: true,
              z: 5,
            },
          ]
        : []),
      ...(lastB
        ? [
            {
              type: 'scatter',
              data: [[lastB.x, lastB.y]],
              symbol: 'circle',
              symbolSize: 7,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text2, borderWidth: 1.2 },
              silent: true,
              z: 4,
            },
          ]
        : []),
    ],
  }
}

// ---------------------------------------------------------------------------
// 分位色带（80/60/40/20 阈值线 + 五档底色）。返回 markArea 与 markLine 配置片段。
// ---------------------------------------------------------------------------
function percentileBands(tokens: ChartTokens): { markArea: Record<string, unknown>; markLine: Record<string, unknown> } {
  return {
    markArea: {
      silent: true,
      itemStyle: { opacity: 1 },
      data: [
        [{ yAxis: 80, itemStyle: { color: tokens.bandColdStrong } }, { yAxis: 100 }],
        [{ yAxis: 60, itemStyle: { color: tokens.bandCold } }, { yAxis: 80 }],
        [{ yAxis: 40, itemStyle: { color: tokens.bandNeutral } }, { yAxis: 60 }],
        [{ yAxis: 20, itemStyle: { color: tokens.bandWarm } }, { yAxis: 40 }],
        [{ yAxis: 0, itemStyle: { color: tokens.bandWarm } }, { yAxis: 20 }],
      ],
    },
    markLine: {
      silent: true,
      symbol: 'none',
      label: { show: false },
      lineStyle: { color: GRID_LINE, width: 1, type: 'solid' },
      data: [{ yAxis: 80 }, { yAxis: 60 }, { yAxis: 40 }, { yAxis: 20 }],
    },
  }
}

/** 单因子历史图（因子详情抽屉）：上子图原值走势，下子图滚动分位（0–100 色带），共 x 轴 */
export function factorHistoryOption(tokens: ChartTokens, factor: FactorSnapshot, history: FactorHistoryPoint[]): EChartsCoreOption {
  const pts = history.slice()
  const x = pts.map((p) => p.date)
  const raw = pts.map((p) => (p.status === 'ok' ? p.raw : null))
  const pct = pts.map((p) => (p.status === 'ok' ? p.percentile : null))
  const lastIdx = (() => {
    for (let i = pts.length - 1; i >= 0; i--) if (pts[i].status === 'ok' && pts[i].percentile !== null) return i
    return -1
  })()
  const lastRaw = lastIdx >= 0 ? pts[lastIdx].raw : null
  const lastPct = lastIdx >= 0 ? pts[lastIdx].percentile : null
  const bands = percentileBands(tokens)
  return {
    ...baseOption(tokens),
    grid: [
      { left: 8, right: 14, top: 14, height: '46%', containLabel: true },
      { left: 8, right: 14, top: '64%', bottom: 4, containLabel: true },
    ],
    tooltip: {
      ...tooltip(tokens),
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const p = pts[arr[0].dataIndex]
        const v = formatFactorValue(factor.factorName, p.raw, null)
        const sub = p.status === 'ok'
          ? `分位 ${p.percentile !== null ? Math.round(p.percentile) + '%' : '—'}`
          : factorStatusShort(p.status)
        return `<b>${esc(p.date)}</b><br><span style="color:${tokens.text2}">${esc(v.valueText + v.valueUnit)} · ${sub}</span>`
      },
      axisPointer: { type: 'cross', lineStyle: { color: CROSS_LINE, width: 1, type: 'solid' }, crossStyle: { color: CROSS_LINE, width: 1, type: 'solid' } },
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }], lineStyle: { color: CROSS_LINE, width: 1 } },
    xAxis: [
      categoryAxis(tokens, x, { gridIndex: 0, axisLabel: { show: false } }),
      categoryAxis(tokens, x, { gridIndex: 1 }),
    ],
    yAxis: [
      valueAxis(tokens, { gridIndex: 0, axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => compactNum(v) } }),
      valueAxis(tokens, {
        gridIndex: 1,
        min: 0,
        max: 100,
        interval: 50,
        scale: false,
        axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => `${v}` },
      }),
    ],
    series: [
      {
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: raw,
        connectNulls: false,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { color: tokens.text1, width: 1.5 },
        itemStyle: { color: tokens.text1 },
        emphasis: { disabled: true },
      },
      ...(lastIdx >= 0 && lastRaw !== null
        ? [
            {
              type: 'scatter',
              xAxisIndex: 0,
              yAxisIndex: 0,
              data: [[x[lastIdx], lastRaw]],
              symbol: 'circle',
              symbolSize: 9,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 2 },
              silent: true,
              z: 5,
            },
          ]
        : []),
      {
        type: 'line',
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: pct,
        connectNulls: false,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { color: tokens.text2, width: 1.5 },
        itemStyle: { color: tokens.text2 },
        emphasis: { disabled: true },
        ...bands,
      },
      ...(lastIdx >= 0 && lastPct !== null
        ? [
            {
              type: 'scatter',
              xAxisIndex: 1,
              yAxisIndex: 1,
              data: [[x[lastIdx], lastPct]],
              symbol: 'circle',
              symbolSize: 9,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 2 },
              silent: true,
              z: 5,
            },
          ]
        : []),
    ],
  }
}

function factorStatusShort(status: string): string {
  if (status === 'stale') return '过期'
  if (status === 'window_unfull') return '窗口未满'
  if (status === 'missing') return '缺失'
  return '正常'
}

function compactNum(v: number): string {
  if (Math.abs(v) >= 10000) return `${(v / 10000).toFixed(1)}万`
  if (Math.abs(v) >= 100) return v.toFixed(0)
  if (Math.abs(v) >= 10) return v.toFixed(1)
  return v.toFixed(2)
}

/** 分位小多图（历史分位页）：滚动分位线 + 分位色带 + 当前点圆环；多图十字准星联动 */
export function factorPercentileOption(tokens: ChartTokens, factor: FactorSnapshot, history: FactorHistoryPoint[]): EChartsCoreOption {
  const pts = history.slice()
  const x = pts.map((p) => p.date)
  const pct = pts.map((p) => (p.status === 'ok' ? p.percentile : null))
  let lastIdx = -1
  for (let i = pts.length - 1; i >= 0; i--) {
    if (pts[i].status === 'ok' && pts[i].percentile !== null) {
      lastIdx = i
      break
    }
  }
  const lastPct = lastIdx >= 0 ? pts[lastIdx].percentile : null
  const bands = percentileBands(tokens)
  return {
    ...baseOption(tokens),
    grid: { left: 4, right: 12, top: 12, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'cross', lineStyle: { color: CROSS_LINE, width: 1, type: 'solid' }, crossStyle: { color: CROSS_LINE, width: 1, type: 'solid' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const p = pts[arr[0].dataIndex]
        if (p.status !== 'ok') return `<b>${esc(p.date)}</b><br><span style="color:${tokens.text2}">${factorStatusShort(p.status)}</span>`
        const v = formatFactorValue(factor.factorName, p.raw, null)
        return `<b>${esc(p.date)} · 分位 ${p.percentile !== null ? Math.round(p.percentile) + '%' : '—'}</b><br><span style="color:${tokens.text2}">${esc(factor.nameZh)} ${esc(v.valueText + v.valueUnit)}</span>`
      },
    },
    xAxis: categoryAxis(tokens, x),
    yAxis: valueAxis(tokens, {
      min: 0,
      max: 100,
      interval: 20,
      scale: false,
      axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => `${v}` },
    }),
    series: [
      {
        type: 'line',
        data: pct,
        connectNulls: false,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { color: tokens.text1, width: 1.5 },
        itemStyle: { color: tokens.text1 },
        emphasis: { disabled: true },
        ...bands,
      },
      ...(lastIdx >= 0 && lastPct !== null
        ? [
            {
              type: 'scatter',
              data: [[x[lastIdx], lastPct]],
              symbol: 'circle',
              symbolSize: 9,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 2 },
              silent: true,
              z: 5,
            },
          ]
        : []),
    ],
  }
}

/** 宏观指标走势：数值线 + 参考线（荣枯线 / 0 轴）+ 当前点圆环 */
export function macroChartOption(tokens: ChartTokens, series: MacroChartSeries): EChartsCoreOption {
  const pts = series.points.filter((p) => p.value !== null)
  const x = pts.map((p) => p.date)
  const y = pts.map((p) => Number(p.value))
  const lastIdx = pts.length ? pts.length - 1 : -1
  const lastVal = lastIdx >= 0 ? y[lastIdx] : null
  return {
    ...baseOption(tokens),
    grid: { left: 4, right: 12, top: 12, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltip(tokens),
      axisPointer: { type: 'line', lineStyle: { color: CROSS_LINE, width: 1, type: 'dashed' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const p = pts[arr[0].dataIndex]
        return `<b>${esc(fmtCompactDate(p.date))} · ${esc(fmtSigned(Number(p.value), Math.abs(Number(p.value)) >= 10 ? 1 : 2).replace(/^\+/, ''))}${esc(series.unit === '点' ? '' : series.unit)}</b>`
      },
    },
    xAxis: categoryAxis(tokens, x),
    yAxis: valueAxis(tokens, {
      scale: true,
      axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => compactNum(v) },
    }),
    series: [
      {
        type: 'line',
        data: y,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { color: tokens.text1, width: 1.5 },
        itemStyle: { color: tokens.text1 },
        emphasis: { disabled: true },
        markLine: series.threshold !== null
          ? {
              silent: true,
              symbol: 'none',
              label: {
                show: true,
                position: 'insideEndTop',
                color: tokens.text3,
                fontSize: 11,
                formatter: series.thresholdLabel ?? String(series.threshold),
              },
              lineStyle: { color: tokens.line3, width: 1, type: 'dashed' },
              data: [{ yAxis: series.threshold }],
            }
          : undefined,
      },
      ...(lastIdx >= 0 && lastVal !== null
        ? [
            {
              type: 'scatter',
              data: [[x[lastIdx], lastVal]],
              symbol: 'circle',
              symbolSize: 8,
              itemStyle: { color: tokens.bg1, borderColor: tokens.text1, borderWidth: 1.5 },
              silent: true,
              z: 5,
            },
          ]
        : []),
    ],
  }
}

// ---------------------------------------------------------------------------
// 回测结果页（§5.5）：净值折线（上）+ 回撤水下曲线（下），共用 x 轴（月末口径）
// 候选 / 主策略 亮白 1.5px 实线；B2 中灰 1px 实线；B1 暗灰虚线；B3 暗灰点线
// ---------------------------------------------------------------------------
function curveStyle(tokens: ChartTokens, role: string): { color: string; width: number; type?: number[] } {
  if (role === 'candidate' || role === 'main') return { color: tokens.text1, width: 1.5 }
  if (role === 'B2') return { color: tokens.text2, width: 1 }
  if (role === 'B1') return { color: tokens.text3, width: 1, type: [4, 3] }
  return { color: tokens.text3, width: 1, type: [1, 3] }
}

export function backtestCurveOption(
  tokens: ChartTokens,
  curve: CurveView,
  opts: { oosStartMonth?: string | null; oosLabel?: string | null } = {},
): EChartsCoreOption {
  const { months, series } = curve
  const oosStart = opts.oosStartMonth && months.includes(opts.oosStartMonth) ? opts.oosStartMonth : null
  const lastMonth = months[months.length - 1]
  const legendNames = series.map((s) => s.label)
  const markAreaBase = oosStart
    ? [{ xAxis: oosStart, itemStyle: { color: 'rgba(255,255,255,0.04)' } }, { xAxis: lastMonth }]
    : null
  const navSeries = series.map((s, i) => {
    const st = curveStyle(tokens, s.role)
    return {
      name: s.label,
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: s.nav,
      showSymbol: false,
      symbol: 'none',
      connectNulls: false,
      z: s.role === 'candidate' || s.role === 'main' ? 5 : 3,
      lineStyle: { color: st.color, width: st.width, type: st.type },
      itemStyle: { color: st.color },
      emphasis: { disabled: true },
      ...(i === 0 && markAreaBase
        ? {
            markArea: {
              silent: true,
              itemStyle: { color: 'rgba(255,255,255,0.04)' },
              label: {
                show: true,
                position: 'insideTop',
                distance: 4,
                color: tokens.text3,
                fontSize: 11,
                fontFamily: tokens.fontNum,
                formatter: opts.oosLabel ?? '',
              },
              data: [markAreaBase],
            },
          }
        : {}),
    }
  })
  const ddSeries = series.map((s, i) => {
    const st = curveStyle(tokens, s.role)
    const primary = s.role === 'candidate' || s.role === 'main'
    return {
      name: `${s.label} 回撤`,
      type: 'line',
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: s.dd,
      showSymbol: false,
      symbol: 'none',
      connectNulls: false,
      z: primary ? 5 : 3,
      lineStyle: { color: st.color, width: st.width, type: st.type },
      itemStyle: { color: st.color },
      ...(primary ? { areaStyle: { color: 'rgba(232,236,242,0.06)', origin: 'start' } } : {}),
      emphasis: { disabled: true },
      ...(i === 0 && markAreaBase
        ? { markArea: { silent: true, itemStyle: { color: 'rgba(255,255,255,0.04)' }, data: [markAreaBase] } }
        : {}),
    }
  })
  return {
    ...baseOption(tokens),
    grid: [
      { left: 10, right: 16, top: 42, height: '50%', containLabel: true },
      { left: 10, right: 16, top: '68%', bottom: 12, containLabel: true },
    ],
    legend: {
      show: true,
      top: 8,
      left: 4,
      itemWidth: 18,
      itemHeight: 2,
      itemGap: 16,
      textStyle: { color: tokens.text3, fontSize: 12, fontFamily: tokens.fontUi },
      inactiveColor: tokens.text3,
      data: legendNames,
      selectedMode: false,
    },
    tooltip: {
      ...tooltip(tokens),
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: CROSS_LINE, width: 1, type: 'solid' }, crossStyle: { color: CROSS_LINE, width: 1, type: 'solid' } },
      formatter: (params: unknown) => {
        const arr = params as Array<{ dataIndex: number }>
        if (!arr?.length) return ''
        const idx = arr[0].dataIndex
        let html = `<b>${esc(months[idx] ?? '')} 月末</b>`
        for (const s of series) {
          const nav = s.nav[idx]
          const dd = s.dd[idx]
          const navTxt = nav === null || nav === undefined ? '—' : Number(nav).toFixed(3)
          const ddTxt = dd === null || dd === undefined ? '—' : `${(Number(dd) * 100).toFixed(1)}%`
          html += `<br><span style="color:${tokens.text2}">${esc(s.label)}</span> ${navTxt} <span style="color:${tokens.text2}">（${ddTxt}）</span>`
        }
        return html
      },
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    xAxis: [
      categoryAxis(tokens, months, {
        gridIndex: 0,
        axisLabel: { show: false },
        axisPointer: { show: true, label: { show: false } },
      }),
      categoryAxis(tokens, months, {
        gridIndex: 1,
        axisLabel: {
          color: tokens.text3,
          fontSize: 11,
          fontFamily: tokens.fontNum,
          hideOverlap: true,
          interval: (idx: number, value: string) =>
            idx === 0 ||
            idx === months.length - 1 ||
            (value.endsWith('-01') && Number(value.slice(0, 4)) % 2 === 0),
          formatter: (v: string) => v.slice(0, 4),
        },
        axisPointer: { show: true, label: { show: false } },
      }),
    ],
    yAxis: [
      valueAxis(tokens, {
        gridIndex: 0,
        scale: true,
        axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => compactNum(v) },
      }),
      valueAxis(tokens, {
        gridIndex: 1,
        max: 0,
        min: (v: { min: number }) => (v.min < 0 ? v.min * 1.08 : -0.05),
        axisLabel: { color: tokens.text3, fontSize: 11, fontFamily: tokens.fontNum, formatter: (v: number) => `${Math.round(v * 100)}%` },
      }),
    ],
    series: [...navSeries, ...ddSeries],
  }
}

export { init, connect, type EChartsType }
