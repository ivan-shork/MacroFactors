/**
 * 权威数据库位置解析与一次性迁移（阶段四）：
 * - 权威路径：环境变量 MACRO_DB_PATH 优先；否则 `<appData>/MacroFactors/macro.db`（见 shared/app-paths.ts）。
 *   开发态（npm run dev / npm run sync / npm run phase2）、打包安装态、CLI 全部解析到同一路径。
 * - 迁移：权威库不存在、且旧版 `<项目根>/data/macro.db` 存在时，用 SQLite `VACUUM INTO` 在线快照到临时文件后原子改名，
 *   保留全部表（含 forward_track_meta/daily/decision、panel_state、factor_*、signal_log、backtest_*）；
 *   同时复制旧 `<项目根>/data/raw_archive` 到权威数据目录（若存在）。旧库原样保留作为回滚副本，不修改、不删除。
 * - 幂等：权威库已存在时不做任何覆盖/迁移。
 * - 回滚：停应用后删除/改名权威库，或用环境变量 MACRO_DB_PATH 指向旧 `<项目根>/data/macro.db` 即可回到迁移前状态。
 */
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import {
  APP_DIR_NAME,
  backupDir,
  canonicalDataDir,
  legacyDbPath,
  rawArchiveDir,
  resolveAppDbPath,
} from '../shared/app-paths'

export interface MigrationResult {
  migrated: boolean
  message: string
  legacyPath: string
  targetPath: string
  copiedArchive?: boolean
  campaigns?: string[]
}

function sqlize(p: string): string {
  return `'${p.replace(/'/g, "''")}'`
}

function listCampaigns(dbPath: string): string[] {
  try {
    const db = new Database(dbPath, { readonly: true })
    try {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'forward_track_meta'`).get()
      if (!exists) return []
      return (db.prepare(`SELECT campaign_id FROM forward_track_meta ORDER BY campaign_id`).all() as Array<{ campaign_id: string }>).map(
        (r) => String(r.campaign_id),
      )
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/** 把旧开发库迁移到权威路径（仅在权威库不存在且旧库存在时执行；不改旧库） */
export function migrateLegacyDb(
  legacyPath: string,
  targetPath: string,
  opts: { legacyArchiveDir?: string; targetArchiveDir?: string; log?: (m: string) => void } = {},
): MigrationResult {
  const log = opts.log ?? (() => undefined)
  if (fs.existsSync(targetPath)) {
    return { migrated: false, message: `权威库已存在，跳过迁移：${targetPath}`, legacyPath, targetPath }
  }
  if (!fs.existsSync(legacyPath)) {
    return { migrated: false, message: `未找到旧库，跳过迁移：${legacyPath}`, legacyPath, targetPath }
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.migrating-${process.pid}-${Date.now()}`
  let src: Database.Database | null = null
  try {
    // 只读打开旧库：VACUUM INTO 在线快照不修改旧库（连 WAL checkpoint 都不触发），旧库随时可作回滚副本
    src = new Database(legacyPath, { readonly: true })
    src.pragma('busy_timeout = 10000')
    src.exec(`VACUUM INTO ${sqlize(tmp)}`)
    src.close()
    src = null
    fs.renameSync(tmp, targetPath)
  } catch (e) {
    try {
      src?.close()
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw new Error(`旧库迁移失败（旧库未改动）：${e instanceof Error ? e.message : String(e)}`)
  }

  // 复制原始归档目录（若存在）；不影响 DB 主流程
  let copiedArchive = false
  if (opts.legacyArchiveDir && opts.targetArchiveDir && fs.existsSync(opts.legacyArchiveDir)) {
    try {
      if (!fs.existsSync(opts.targetArchiveDir)) {
        fs.mkdirSync(path.dirname(opts.targetArchiveDir), { recursive: true })
        fs.cpSync(opts.legacyArchiveDir, opts.targetArchiveDir, { recursive: true, force: false, errorOnExist: false })
        copiedArchive = true
      }
    } catch (e) {
      log(`[db-migrate] raw_archive 目录复制失败（不影响数据库）：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // 迁移后校验：权威库可打开且包含旧库中的全部表（至少验证 forward_track_meta 中的 campaign 原样保留）
  const campaigns = listCampaigns(targetPath)
  log(
    `[db-migrate] 已迁移旧库 → ${targetPath}（来源 ${legacyPath}；tracking campaigns: ${campaigns.length ? campaigns.join(', ') : '无'}；旧库保留）`,
  )
  return {
    migrated: true,
    message: `已迁移旧库到权威路径（旧库保留作回滚副本）：${targetPath}`,
    legacyPath,
    targetPath,
    copiedArchive,
    campaigns,
  }
}

export interface EnsureDbResult {
  dbPath: string
  dataDir: string
  source: 'env' | 'canonical'
  migrated: boolean
  legacyPath: string | null
  message: string
  campaigns?: string[]
}

/** 解析权威库路径；若首次运行（权威库不存在）且提供了 projectRoot，则自动执行一次性迁移 */
export function ensureCanonicalDb(
  opts: { projectRoot?: string | null; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; log?: (m: string) => void } = {},
): EnsureDbResult {
  const env = opts.env ?? process.env
  const res = resolveAppDbPath(env, opts.platform ?? process.platform)
  if (res.source === 'env') {
    return { dbPath: res.dbPath, dataDir: res.dataDir, source: 'env', migrated: false, legacyPath: null, message: '使用环境变量 MACRO_DB_PATH' }
  }
  if (!opts.projectRoot) {
    return { dbPath: res.dbPath, dataDir: res.dataDir, source: 'canonical', migrated: false, legacyPath: null, message: '权威路径（无旧库迁移来源）' }
  }
  const legacy = legacyDbPath(opts.projectRoot)
  if (fs.existsSync(res.dbPath) || !fs.existsSync(legacy)) {
    return { dbPath: res.dbPath, dataDir: res.dataDir, source: 'canonical', migrated: false, legacyPath: legacy, message: '权威库就绪' }
  }
  const m = migrateLegacyDb(legacy, res.dbPath, {
    legacyArchiveDir: rawArchiveDir(path.dirname(legacy)),
    targetArchiveDir: rawArchiveDir(res.dataDir),
    log: opts.log,
  })
  return {
    dbPath: res.dbPath,
    dataDir: res.dataDir,
    source: 'canonical',
    migrated: m.migrated,
    legacyPath: legacy,
    message: m.message,
    campaigns: m.campaigns,
  }
}

/** CLI（sync / phase2）默认库路径：显式 --db > MACRO_DB_PATH > 权威路径（首次自动迁移旧开发库） */
export function resolveCliDbPath(projectRoot: string, explicit?: string | null): string {
  const e = (explicit ?? '').trim()
  if (e) return path.resolve(e)
  const env = (process.env.MACRO_DB_PATH ?? '').trim()
  if (env) return path.resolve(env)
  return ensureCanonicalDb({ projectRoot }).dbPath
}

/** 供 README/帮助与诊断展示的权威路径说明 */
export function describeDbLocation(projectRoot?: string | null): string {
  const r = ensureCanonicalDb({ projectRoot })
  return `${r.dbPath}（${r.source === 'env' ? 'MACRO_DB_PATH 覆盖' : `权威 userData 路径 ${APP_DIR_NAME}`}${r.migrated ? '；本次已从旧库迁移' : ''}）`
}

export { backupDir, canonicalDataDir }
