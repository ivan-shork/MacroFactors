/** Electron 主进程数据库单例：解析数据库路径并复用连接 */
import { app } from 'electron'
import type Database from 'better-sqlite3'
import path from 'path'
import { openDb } from './database'
import { ensurePhase2Schema } from '../phase2/ddl'

let db: Database.Database | null = null

/**
 * 数据库路径：
 * - 环境变量 MACRO_DB_PATH 优先；
 * - 开发态（npm run dev）使用 <项目根>/data/macro.db，与 `npm run sync` 写入的是同一个库；
 * - 打包后使用 Electron userData 目录。
 */
export function resolveDbPath(): string {
  const envPath = process.env.MACRO_DB_PATH
  if (envPath && envPath.trim()) return path.resolve(envPath.trim())
  if (!app.isPackaged) return path.join(app.getAppPath(), 'data', 'macro.db')
  return path.join(app.getPath('userData'), 'macro.db')
}

export function getDb(): Database.Database {
  if (db) return db
  db = openDb(resolveDbPath())
  // 主进程也需要阶段二/阶段三的派生表（signal_log、backtest_judgement、forward_track_*、panel_state 等）
  ensurePhase2Schema(db)
  return db
}
