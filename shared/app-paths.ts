/**
 * 统一数据路径解析（阶段四）：开发态、打包安装态、CLI（sync / phase2）全部使用同一个权威数据目录与数据库文件。
 * - 环境变量 MACRO_DB_PATH 显式覆盖（测试/运维/回滚用），优先于一切；
 * - 否则权威数据目录 = Electron appData/MacroFactors（Windows %APPDATA%\MacroFactors，
 *   macOS ~/Library/Application Support/MacroFactors，Linux $XDG_CONFIG_HOME|~/.config/MacroFactors）；
 *   数据库文件 = <该目录>/macro.db；raw_archive/backup 等同目录。
 * - 旧位置 <项目根>/data/macro.db 只在首次迁移时作为来源读取（见 scripts/db-location.ts），不再作为默认写入目标。
 * 纯路径计算，不读写文件系统，不依赖 Electron。
 */
import os from 'os'
import path from 'path'

export const APP_DIR_NAME = 'MacroFactors'
export const DB_FILENAME = 'macro.db'

export function appDataRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const appData = (env.APPDATA ?? '').trim()
    return appData || path.join(os.homedir(), 'AppData', 'Roaming')
  }
  if (platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  const xdg = (env.XDG_CONFIG_HOME ?? '').trim()
  return xdg || path.join(os.homedir(), '.config')
}

export function canonicalDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(appDataRoot(env, platform), APP_DIR_NAME)
}

export function canonicalDbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return path.join(canonicalDataDir(env, platform), DB_FILENAME)
}

export interface ResolvedDbPath {
  dbPath: string
  dataDir: string
  /** env = MACRO_DB_PATH 显式指定；canonical = 权威 userData 路径 */
  source: 'env' | 'canonical'
}

export function resolveAppDbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ResolvedDbPath {
  const envPath = (env.MACRO_DB_PATH ?? '').trim()
  if (envPath) {
    const dbPath = path.resolve(envPath)
    return { dbPath, dataDir: path.dirname(dbPath), source: 'env' }
  }
  const dataDir = canonicalDataDir(env, platform)
  return { dbPath: path.join(dataDir, DB_FILENAME), dataDir, source: 'canonical' }
}

/** 旧版开发库位置（只作为首次迁移来源） */
export function legacyDbPath(projectRoot: string): string {
  return path.join(projectRoot, 'data', DB_FILENAME)
}

export function rawArchiveDir(dataDir: string): string {
  return path.join(dataDir, 'raw_archive')
}

export function backupDir(dataDir: string): string {
  return path.join(dataDir, 'backup')
}
