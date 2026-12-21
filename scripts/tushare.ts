/**
 * Tushare Pro HTTP 客户端（Node/TS 直连，无需 Python）：
 * - 统一限速（请求间隔）+ 超时（AbortController）+ 网络错误指数退避重试；
 * - 识别 40203 等频率超限，短时限流（分钟级）自动等待重试，长时限流（如 1 次/小时）抛出 RateLimitError 由调用方降级；
 * - 分页：按接口单次返回上限 + offset 翻页，并检测“offset 被忽略导致重复页”，避免静默截断/死循环；
 * - 任何错误信息都做 Token 脱敏，日志/数据库绝不出现 Token 明文。
 */
import { redact, sleep } from './util'

export class TushareError extends Error {
  code: number | string
  api: string
  constructor(api: string, message: string, code: number | string = 'error') {
    super(`[${api}] ${message}`)
    this.name = 'TushareError'
    this.api = api
    this.code = code
  }
}

export class RateLimitError extends TushareError {
  waitSeconds: number
  constructor(api: string, message: string, waitSeconds: number) {
    super(api, message, 40203)
    this.name = 'RateLimitError'
    this.waitSeconds = waitSeconds
  }
}

export interface TushareData {
  fields: string[]
  items: unknown[][]
}

export interface TushareClientOptions {
  token: string
  baseUrl?: string
  /** 两次请求之间的最小间隔（毫秒） */
  minIntervalMs?: number
  timeoutMs?: number
  maxRetries?: number
  log?: (msg: string) => void
  /** 退避与限流等待的缩放系数（测试用，设成很小的数以免真的等待） */
  backoffScale?: number
  /** 可替换的 sleep（测试用） */
  sleep?: (ms: number) => Promise<void>
}

/** 解析频控消息中的等待时间（秒）。例：'最多访问该接口1次/小时'、'500次/分钟'、'每天最多访问该接口3次'。
 *  按天的配额换算成很长的等待（86400/n），调用方据此直接判为不可等，不再空等。 */
export function parseRateLimitWait(msg: string): number | null {
  const m = /(\d+)\s*次\s*\/\s*(秒|分钟|小时|天|日)/.exec(msg || '')
  if (m) {
    const n = Math.max(1, Number(m[1]))
    const unit = m[2]
    if (unit === '秒') return Math.max(1, Math.ceil(1 / n))
    if (unit === '分钟') return Math.max(1, Math.ceil(60 / n))
    if (unit === '小时') return Math.max(1, Math.ceil(3600 / n))
    return Math.max(1, Math.ceil(86400 / n))
  }
  if (/每小时|1次\/小时/.test(msg)) return 3600
  if (/每分钟/.test(msg)) return 60
  if (/每天|每日/.test(msg)) return 86400
  return null
}

function isRateLimit(code: unknown, msg: string): boolean {
  return String(code) === '40203' || /频率|超限|最多访问|too many requests/i.test(msg || '')
}

export class TushareClient {
  readonly token: string
  private baseUrl: string
  private minIntervalMs: number
  private timeoutMs: number
  private maxRetries: number
  private log: (msg: string) => void
  private backoffScale: number
  private pause: (ms: number) => Promise<void>
  private lastReqAt = 0
  /** 每个接口最近一次命中的限流等待（秒），供调用方参考 */
  lastRateLimitWait: Record<string, number> = {}

  constructor(opts: TushareClientOptions) {
    this.token = opts.token
    // 默认走 HTTPS：Token 不以明文上网（可用 TUSHARE_API_URL 指向代理，本地假服务用 http）
    this.baseUrl = opts.baseUrl || process.env.TUSHARE_API_URL || 'https://api.tushare.pro'
    this.minIntervalMs = Math.max(0, opts.minIntervalMs ?? 220)
    this.timeoutMs = opts.timeoutMs ?? 30000
    this.maxRetries = opts.maxRetries ?? 3
    this.log = opts.log ?? (() => {})
    this.backoffScale = opts.backoffScale ?? 1
    this.pause = opts.sleep ?? sleep
  }

  private wait(ms: number): Promise<void> {
    return this.pause(Math.max(0, Math.round(ms * this.backoffScale)))
  }

  private safe(text: string): string {
    return redact(text, this.token)
  }

  private async throttle(): Promise<void> {
    const wait = this.lastReqAt + this.minIntervalMs - Date.now()
    if (wait > 0) await this.pause(wait)
  }

  request(api: string, params: Record<string, unknown>, fields = ''): Promise<TushareData> {
    return this.requestInner(api, params, fields)
  }

  private async requestInner(
    api: string,
    params: Record<string, unknown>,
    fields: string,
  ): Promise<TushareData> {
    let netAttempt = 0
    let rateAttempt = 0
    for (;;) {
      await this.throttle()
      this.lastReqAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.timeoutMs)
      let text = ''
      let httpStatus = 0
      try {
        const res = await fetch(this.baseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_name: api, token: this.token, params, fields }),
          signal: controller.signal,
        })
        httpStatus = res.status
        text = await res.text()
      } catch (e) {
        const aborted = (e as { name?: string })?.name === 'AbortError'
        const reason = aborted ? `请求超时（${this.timeoutMs}ms）` : this.safe((e as Error)?.message || String(e))
        if (netAttempt < this.maxRetries) {
          netAttempt++
          const backoff = Math.min(8000, 600 * 2 ** netAttempt) + Math.floor(Math.random() * 250)
          this.log(`  [tushare] ${api} 网络错误（${reason}），${(backoff / 1000).toFixed(1)}s 后第 ${netAttempt} 次重试`)
          await this.wait(backoff)
          continue
        }
        throw new TushareError(api, `网络请求失败（已重试 ${this.maxRetries} 次）：${reason}`, 'network')
      } finally {
        clearTimeout(timer)
      }

      if (httpStatus < 200 || httpStatus >= 300) {
        if (netAttempt < this.maxRetries && (httpStatus >= 500 || httpStatus === 429)) {
          netAttempt++
          const backoff = Math.min(8000, 600 * 2 ** netAttempt) + Math.floor(Math.random() * 250)
          this.log(`  [tushare] ${api} HTTP ${httpStatus}，${(backoff / 1000).toFixed(1)}s 后第 ${netAttempt} 次重试`)
          await this.wait(backoff)
          continue
        }
        throw new TushareError(api, `HTTP ${httpStatus}：${this.safe(text.slice(0, 200))}`, 'http')
      }

      let json: { code?: number | string; msg?: string; data?: TushareData | null }
      try {
        json = JSON.parse(text) as typeof json
      } catch {
        if (netAttempt < this.maxRetries) {
          netAttempt++
          await this.wait(600 * 2 ** netAttempt)
          continue
        }
        throw new TushareError(api, `响应不是合法 JSON：${this.safe(text.slice(0, 160))}`, 'bad_json')
      }

      const code = json.code ?? 0
      const msg = this.safe(String(json.msg ?? ''))
      if (String(code) !== '0') {
        if (isRateLimit(code, msg)) {
          const waitSeconds = parseRateLimitWait(msg) ?? 60
          this.lastRateLimitWait[api] = waitSeconds
          // 短时限流（≤65s）在客户端等待后重试；小时级/按天限流不空等，交由调用方降级处理
          if (waitSeconds <= 65 && rateAttempt < 2) {
            rateAttempt++
            this.log(`  [tushare] ${api} 触发频控（${msg}），等待 ${waitSeconds + 2}s 后重试 ${rateAttempt}/2`)
            await this.wait((waitSeconds + 2) * 1000)
            continue
          }
          throw new RateLimitError(api, `触发接口频控：${msg}`, waitSeconds)
        }
        throw new TushareError(api, msg || `返回错误码 ${String(code)}`, code)
      }

      const data = json.data ?? { fields: [], items: [] }
      return { fields: data.fields ?? [], items: data.items ?? [] }
    }
  }

  /**
   * 自动翻页取全量。pageSize 应不超过该接口单次返回上限（实测：index_dailybasic 3000、
   * margin/daily_info ~4000、daily/stk_limit/daily_basic ~6000）。
   */
  async requestAll(
    api: string,
    params: Record<string, unknown>,
    fields: string,
    pageSize: number,
    opts?: { maxPages?: number },
  ): Promise<TushareData & { pages: number }> {
    const maxPages = opts?.maxPages ?? 80
    const items: unknown[][] = []
    let outFields: string[] = []
    let offset = 0
    let prevFirstSig: string | null = null
    let pages = 0
    for (let page = 0; page < maxPages; page++) {
      const r = await this.request(api, { ...params, limit: pageSize, offset }, fields)
      pages++
      if (!outFields.length && r.fields.length) outFields = r.fields
      if (r.items.length === 0) break
      const firstSig = JSON.stringify(r.items[0])
      if (page > 0 && firstSig === prevFirstSig) {
        throw new TushareError(
          api,
          `分页异常：offset=${offset} 返回了与上一页相同的首行（接口可能忽略 offset 或 pageSize 超过单次上限）`,
          'pagination',
        )
      }
      prevFirstSig = firstSig
      items.push(...r.items)
      if (r.items.length < pageSize) break
      offset += r.items.length
      if (page === maxPages - 1) {
        throw new TushareError(api, `分页超过 ${maxPages} 页仍未结束，已中止（防止静默截断）`, 'pagination')
      }
    }
    return { fields: outFields, items, pages }
  }
}

/** 把 Tushare 返回的 fields + items 转成对象数组 */
export function rowsFrom(fields: string[], items: unknown[][]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = new Array(items.length)
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const row: Record<string, unknown> = {}
    for (let j = 0; j < fields.length; j++) row[fields[j]] = it[j] ?? null
    out[i] = row
  }
  return out
}

export function minMaxOf(rows: Array<Record<string, unknown>>, col: string): { min: string | null; max: string | null } {
  let min: string | null = null
  let max: string | null = null
  for (const r of rows) {
    const v = r[col]
    if (v === null || v === undefined || v === '') continue
    const s = String(v)
    if (min === null || s < min) min = s
    if (max === null || s > max) max = s
  }
  return { min, max }
}
