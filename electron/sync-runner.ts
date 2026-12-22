/**
 * 手动同步（主进程）：spawn 异步同步脚本（ELECTRON_RUN_AS_NODE + dist-scripts/scripts/sync.js），
 * 把子进程输出解析成进度事件经 'macro:syncProgress' 推给渲染进程；同一时间只允许一个同步。
 * 数据库里有未过期的活锁（或被另一个进程占用）时直接友好拒绝，不启动子进程。
 */
import { app, BrowserWindow } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { SyncLock, processAlive } from '../scripts/lock'
import { friendlyLockMessage, parseSyncLine, type SyncProgressEvent } from '../shared/sync-progress'
import type { StartSyncResult } from '../shared/panel-types'
import { runForwardTick } from './forward-scheduler'

interface ActiveSync {
  child: ChildProcess
  runId: string | null
  startedAt: string
}

let active: ActiveSync | null = null

export function isSyncRunning(): boolean {
  return active !== null
}

function broadcast(ev: SyncProgressEvent): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('macro:syncProgress', ev)
  }
}

export function startSync(db: Database.Database, dbPath: string): StartSyncResult {
  if (active) {
    return { started: false, rejected: true, message: friendlyLockMessage(active.runId), runId: active.runId }
  }
  // 预检同步锁：另一个同步（本应用或命令行）正在运行时友好拒绝
  try {
    const cur = SyncLock.read(db)
    if (cur) {
      const hb = Date.parse(cur.heartbeatAt)
      const fresh = Number.isFinite(hb) && Date.now() - hb < 120 * 60000
      if (fresh && processAlive(cur.pid)) {
        return { started: false, rejected: true, message: friendlyLockMessage(cur.runId, String(cur.pid)), runId: cur.runId }
      }
    }
  } catch {
    /* 读锁异常时交给子进程的锁检查判定 */
  }

  // 开发态：<项目根>/dist-scripts/scripts/sync.js；打包安装态：<resources>/sync/scripts/sync.js（extraResources，asar 外）
  const packaged = app.isPackaged
  // 同步资源根：打包态 <resources>/sync（dist-scripts 与 scripts/python/free_sources.py、requirements.txt 同目录）；
  // 开发态为项目根（scripts/python/free_sources.py 所在）。显式传给子进程，避免打包态按 __dirname 上两级误解析到 resources/（H-1）
  const syncRoot = packaged ? path.join(process.resourcesPath, 'sync') : app.getAppPath()
  const scriptPath = path.join(syncRoot, 'scripts', 'sync.js')
  if (!fs.existsSync(scriptPath)) {
    return {
      started: false,
      message: packaged
        ? `安装包缺少同步脚本：${scriptPath}（请重新安装完整安装包）`
        : '同步脚本尚未构建：请先运行 npm run build:scripts（npm run dev 会自动构建）',
    }
  }
  const dataDir = path.dirname(dbPath)

  let child: ChildProcess
  try {
    child = spawn(process.execPath, [scriptPath], {
      cwd: syncRoot,
      // MACRO_DB_PATH 指向权威库；MACRO_DATA_DIR 供 raw_archive 等派生文件使用（与库同目录）；
      // MACRO_SYNC_ROOT 显式指定同步资源根（scripts/python/free_sources.py 与 requirements.txt 所在目录）
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        MACRO_DB_PATH: dbPath,
        MACRO_DATA_DIR: dataDir,
        MACRO_SYNC_ROOT: syncRoot,
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    return { started: false, message: `无法启动同步：${e instanceof Error ? e.message : String(e)}` }
  }

  const state: ActiveSync = { child, runId: null, startedAt: new Date().toISOString() }
  active = state
  let rejected: string | null = null

  const handleLine = (rawLine: string): void => {
    const ev = parseSyncLine(rawLine)
    if (!ev) return
    if (ev.type === 'rejected') {
      rejected = ev.message
      return
    }
    if (ev.type === 'run-id') {
      state.runId = ev.runId
      broadcast(ev)
      return
    }
    if (ev.type === 'source-start' || ev.type === 'source-done') broadcast(ev)
  }

  const attach = (stream: NodeJS.ReadableStream | null): void => {
    if (!stream) return
    let buf = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        handleLine(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
      }
    })
    stream.on('end', () => {
      if (buf.trim()) handleLine(buf)
      buf = ''
    })
  }
  attach(child.stdout)
  attach(child.stderr)

  let settled = false
  const finish = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string): void => {
    if (settled) return
    settled = true
    if (active === state) active = null
    if (errMsg) {
      broadcast({ type: 'error', message: errMsg })
    } else if (rejected) {
      broadcast({ type: 'error', message: rejected, rejected: true })
    } else {
      broadcast({ type: 'done', exitCode: code, signal })
      if (code === 0) {
        // 数据刚同步到位：顺手检查一次向前跟踪账本（未激活时为空操作）
        try {
          runForwardTick(new Date())
        } catch {
          /* 失败已由 runForwardTick 记录告警 */
        }
      }
    }
  }
  child.on('error', (e) => finish(null, null, `无法启动同步：${e.message}`))
  child.on('close', (code, signal) => finish(code, signal))

  return { started: true, runId: null, message: '同步已启动' }
}
