/**
 * 调用 Python 免费源抓取脚本（scripts/python/free_sources.py）。
 * - 异步：用 spawn，不阻塞事件循环（界面里的"立即同步"要从主进程调用它）；
 * - 子进程不传递 TUSHARE_TOKEN（免费源不需要 Token）；
 * - 输出：stdout 最后一行为 JSON（{ok, rows...} 或 {ok:false, error}），进度/告警写 stderr 并逐行转给 onProgress；
 * - 超时后终止子进程；失败信息保留 stderr 尾部便于排查。
 */
import { spawn } from 'child_process'
import { StringDecoder } from 'string_decoder'
import path from 'path'

/** 项目根目录：编译产物位于 <root>/dist-scripts/scripts/ */
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

export interface PythonRunResult {
  ok: boolean
  json: Record<string, unknown> | null
  error: string | null
  stderrTail: string | null
  durationMs: number
}

const MAX_STDOUT_BYTES = 512 * 1024 * 1024
const STDERR_KEEP_CHARS = 12000

function tail(s: string | null | undefined, max = 1200): string {
  const t = (s ?? '').trim()
  return t.length <= max ? t : t.slice(t.length - max)
}

export function runFreeSource(
  source: string,
  args: string[],
  timeoutMs: number,
  onProgress?: (line: string) => void,
): Promise<PythonRunResult> {
  const pythonCmd = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const script = path.join(PROJECT_ROOT, 'scripts', 'python', 'free_sources.py')
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  delete env.TUSHARE_TOKEN
  const t0 = Date.now()

  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stdoutTruncated = false
    let stderrText = ''
    let pendingLine = ''
    const decoder = new StringDecoder('utf8')
    let timedOut = false
    let spawnError: Error | null = null

    const child = spawn(pythonCmd, [script, source, ...args], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= MAX_STDOUT_BYTES) stdoutChunks.push(chunk)
      else stdoutTruncated = true
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk)
      if (!text) return
      stderrText += text
      if (stderrText.length > STDERR_KEEP_CHARS) stderrText = stderrText.slice(-STDERR_KEEP_CHARS / 2)
      pendingLine += text
      for (;;) {
        const idx = pendingLine.indexOf('\n')
        if (idx < 0) break
        const line = pendingLine.slice(0, idx).replace(/\r$/, '').trim()
        pendingLine = pendingLine.slice(idx + 1)
        if (line) onProgress?.(line)
      }
    })
    child.on('error', (err: Error) => {
      spawnError = err
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      stderrText += decoder.end()
      const durationMs = Date.now() - t0
      const stderrTail = tail(stderrText, 1500)
      if (spawnError) {
        resolve({
          ok: false,
          json: null,
          error: `无法启动 Python（${pythonCmd}）：${spawnError.message}。请确认已安装 Python 3 并执行 pip install -r requirements.txt`,
          stderrTail,
          durationMs,
        })
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      let json: Record<string, unknown> | null = null
      if (lines.length > 0) {
        try {
          const parsed = JSON.parse(lines[lines.length - 1]) as unknown
          if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>
        } catch {
          json = null
        }
      }
      if (timedOut) {
        resolve({ ok: false, json: null, error: `Python 抓取超时（>${Math.round(timeoutMs / 1000)}s）：${source}`, stderrTail, durationMs })
        return
      }
      if (code !== 0) {
        const fromJson = json && typeof json.error === 'string' ? json.error : null
        const tb = json && typeof json.traceback === 'string' ? `\n${tail(json.traceback, 600)}` : ''
        const err = fromJson
          ? `Python 抓取失败（exit ${code}）：${fromJson}${tb}`
          : `Python 脚本异常退出（exit ${code ?? signal ?? '?'}）：${stderrTail || stdout.slice(-400) || '无输出'}`
        resolve({ ok: false, json, error: err, stderrTail, durationMs })
        return
      }
      if (!json) {
        resolve({
          ok: false,
          json: null,
          error: `Python 脚本未输出合法 JSON：${stderrTail || stdout.slice(-300) || '无输出'}`,
          stderrTail,
          durationMs,
        })
        return
      }
      if (json.ok === false) {
        resolve({ ok: false, json, error: `Python 抓取失败：${String(json.error ?? '未知错误')}`, stderrTail, durationMs })
        return
      }
      if (stdoutTruncated) json = { ...json, stdout_truncated: true }
      resolve({ ok: true, json, error: null, stderrTail, durationMs })
    })
  })
}
