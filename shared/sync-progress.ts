/**
 * 手动同步的进度事件与 stdout 行解析（主进程消费子进程输出；纯函数，渲染进程与测试共用类型）。
 * 同步脚本 scripts/sync.ts 的约定输出：
 *   运行 ID      : run-20261221-205609
 *   ▶ [index_daily] 指数日线行情
 *     ✔ index_daily: 成功 | 本次 155 行（新增 0）| 有效 25362 行 | 覆盖 20050104 ~ 20261221 | 库内最新 20261221 | 校验 ok | 1.1s
 * 锁被占用时顶层 catch 输出：同步异常终止: 已有同步在运行（run_id=...，pid ...，心跳 ...），本次不启动。…
 */

export type SyncProgressEvent =
  | { type: 'run-id'; runId: string }
  | { type: 'source-start'; source: string; nameZh: string }
  | {
      type: 'source-done'
      source: string
      status: string
      rowCount: number
      inserted: number
      lastDate: string | null
      validation: string | null
      durationMs: number | null
    }
  | { type: 'rejected'; runId: string | null; pid: string | null; message: string }
  | { type: 'done'; exitCode: number | null; signal: string | null }
  | { type: 'error'; message: string; rejected?: boolean }

const STATUS_BY_LABEL: Record<string, string> = {
  成功: 'ok',
  警告: 'warn',
  跳过: 'skipped',
  限流: 'rate_limited',
  失败: 'failed',
}

/** 友好提示：锁被占用 */
export function friendlyLockMessage(runId: string | null, pid?: string | null): string {
  const who = runId ? `run_id=${runId}${pid ? `，pid ${pid}` : ''}` : '另一个进程'
  return `已有同步在运行（${who}），本次未启动。请等当前同步结束后再试。`
}

/** 解析子进程输出的一行；不是约定格式则返回 null */
export function parseSyncLine(rawLine: string): SyncProgressEvent | null {
  const line = rawLine.replace(/\r$/, '')

  const lock = /已有同步在运行（run_id=([^，）\s]+)(?:，pid\s*(\d+))?/.exec(line)
  if (lock) {
    return { type: 'rejected', runId: lock[1] ?? null, pid: lock[2] ?? null, message: friendlyLockMessage(lock[1] ?? null, lock[2] ?? null) }
  }

  const runId = /^\s*运行 ID\s*:\s*(\S+)/.exec(line)
  if (runId) return { type: 'run-id', runId: runId[1] }

  const start = /^▶\s*\[([^\]]+)\]\s*(.*)$/.exec(line)
  if (start) return { type: 'source-start', source: start[1].trim(), nameZh: start[2].replace(/（.*$/, '').trim() }

  // 例：  ✔ index_daily: 成功 | 本次 155 行（新增 0）| 有效 25362 行 | 覆盖 20050104 ~ 20261221 | 库内最新 20261221 | 校验 ok | 1.1s
  const done = /^\s*[✔⚠↷⏳✘]\s+([A-Za-z0-9_]+):\s*(\S+)\s*\|\s*本次\s*(\d+)\s*行（新增\s*(\d+)）\s*\|\s*有效\s*([^|]+?)\s*行\s*\|\s*覆盖\s*([^|]+?)\s*\|\s*库内最新\s*([^|]+?)\s*\|\s*校验\s*([^|]+?)\s*\|\s*([\d.]+)s/.exec(
    line,
  )
  if (done) {
    const rawStatus = done[2]
    const status = STATUS_BY_LABEL[rawStatus] ?? rawStatus
    const lastDateRaw = done[7].trim()
    const validationRaw = done[8].trim()
    return {
      type: 'source-done',
      source: done[1],
      status,
      rowCount: Number(done[3]) || 0,
      inserted: Number(done[4]) || 0,
      lastDate: lastDateRaw === '-' ? null : lastDateRaw,
      validation: validationRaw === '-' ? null : validationRaw,
      durationMs: Math.round((Number(done[9]) || 0) * 1000),
    }
  }

  return null
}
