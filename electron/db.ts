/** Electron 主进程数据库单例：统一权威路径解析（开发态 / 打包态 / CLI 同一库）并复用连接 */
import { app } from 'electron'
import type Database from 'better-sqlite3'
import { openDb } from './database'
import { ensureCanonicalDb } from '../scripts/db-location'
import { ensurePhase2Schema } from '../phase2/ddl'

let db: Database.Database | null = null
let resolvedDbPath: string | null = null

/**
 * 数据库路径（shared/app-paths.ts + scripts/db-location.ts）：
 * - 环境变量 MACRO_DB_PATH 优先；
 * - 否则权威路径 = <appData>/MacroFactors/macro.db（Windows %APPDATA%\MacroFactors\macro.db），
 *   开发态与打包安装态、npm run sync / phase2 CLI 全部一致；
 * - 开发态首次运行若权威库不存在而旧 <项目根>/data/macro.db 存在，自动一次性迁移（旧库保留，不覆盖）。
 */
export function resolveDbPath(): string {
  if (resolvedDbPath) return resolvedDbPath
  const projectRoot = app.isPackaged ? null : app.getAppPath()
  const r = ensureCanonicalDb({ projectRoot, log: (m) => console.log(m) })
  resolvedDbPath = r.dbPath
  return resolvedDbPath
}

export function getDb(): Database.Database {
  if (db) return db
  db = openDb(resolveDbPath())
  // 主进程也需要阶段二/阶段三的派生表（signal_log、backtest_judgement、forward_track_*、panel_state 等）
  ensurePhase2Schema(db)
  return db
}
