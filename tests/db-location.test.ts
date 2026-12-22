/** 权威 DB 路径与一次性迁移：开发/打包/CLI 同库；旧库 → userData 迁移保留跟踪账本；幂等；回滚源保留 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { openDb } from '../electron/database'
import { ensurePhase2Schema } from '../phase2/ddl'
import { ensureCanonicalDb, migrateLegacyDb, resolveCliDbPath } from '../scripts/db-location'
import { canonicalDataDir, canonicalDbPath, legacyDbPath, resolveAppDbPath } from '../shared/app-paths'

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('路径解析：MACRO_DB_PATH 优先；否则 appData/MacroFactors/macro.db（win/mac/linux）', () => {
  const win = resolveAppDbPath({ APPDATA: 'C:/Users/u/AppData/Roaming' }, 'win32')
  assert.equal(win.source, 'canonical')
  assert.equal(win.dbPath, path.join('C:/Users/u/AppData/Roaming', 'MacroFactors', 'macro.db'))
  assert.equal(win.dataDir, path.join('C:/Users/u/AppData/Roaming', 'MacroFactors'))
  const env = resolveAppDbPath({ APPDATA: 'C:/x', MACRO_DB_PATH: 'D:/tmp/custom.db' }, 'win32')
  assert.equal(env.source, 'env')
  assert.equal(env.dbPath, path.resolve('D:/tmp/custom.db'))
  assert.equal(env.dataDir, path.dirname(path.resolve('D:/tmp/custom.db')))
  const linux = resolveAppDbPath({ XDG_CONFIG_HOME: '/home/u/.cfg' }, 'linux')
  assert.equal(linux.dbPath, path.join('/home/u/.cfg', 'MacroFactors', 'macro.db'))
  const mac = resolveAppDbPath({}, 'darwin')
  assert.equal(mac.dbPath, path.join(os.homedir(), 'Library', 'Application Support', 'MacroFactors', 'macro.db'))
  assert.equal(canonicalDbPath({ APPDATA: 'C:/A' }, 'win32'), canonicalDbPath({ APPDATA: 'C:/A' }, 'win32'))
  assert.equal(canonicalDataDir({ APPDATA: 'C:/A' }, 'win32'), path.join('C:/A', 'MacroFactors'))
})

test('ensureCanonicalDb：首次从旧 <项目>/data/macro.db 迁移；保留跟踪 campaign/panel_state/raw 数据/raw_archive；旧库保留；二次调用幂等', () => {
  const root = tmp('macro-root-')
  const appData = tmp('macro-appdata-')
  const appDir = path.join(appData, 'MacroFactors')
  const env = { APPDATA: appData } as NodeJS.ProcessEnv
  try {
    const legacy = legacyDbPath(root)
    fs.mkdirSync(path.dirname(legacy), { recursive: true })
    const db = openDb(legacy)
    ensurePhase2Schema(db)
    db.prepare(
      `INSERT INTO forward_track_meta (campaign_id, spec_version, params_hash, start_month, end_month, implementation_signoff_at, status, created_at, updated_at)
       VALUES ('fwd-v2-2027-01', 'factor-spec-v2', '619cffffebcfcd39', '2027-01', '2028-12', '2026-12-21 00:00:00', 'running', '2026-12-21 22:51:35', '2026-12-21 22:51:35')`,
    ).run()
    db.prepare(
      `INSERT INTO panel_state (id, position_mode, executable_layer, battery_status, forward_status, forward_months_done, source_group_id, source_campaign_id, updated_at)
       VALUES (1, 'baseline_reference', 'candidate', 'passed', 'running', 0, 'bt-v2-in-20261221-220853', 'fwd-v2-2027-01', '2026-12-21 22:59:56')`,
    ).run()
    db.exec(`CREATE TABLE raw_daily (ts_code TEXT, trade_date TEXT, close REAL)`)
    db.prepare(`INSERT INTO raw_daily VALUES ('000001.SZ', '20261221', 10)`).run()
    db.close()
    const archive = path.join(root, 'data', 'raw_archive', 'bond_china_yield')
    fs.mkdirSync(archive, { recursive: true })
    fs.writeFileSync(path.join(archive, '2026.raw'), 'raw-bytes')

    const r1 = ensureCanonicalDb({ projectRoot: root, env, platform: 'win32' })
    assert.equal(r1.source, 'canonical')
    assert.equal(r1.dbPath, path.join(appDir, 'macro.db'))
    assert.equal(r1.migrated, true)
    assert.deepEqual(r1.campaigns, ['fwd-v2-2027-01'])
    assert.ok(fs.existsSync(r1.dbPath))
    assert.ok(fs.existsSync(legacy), '旧库必须保留作回滚副本')
    // 迁移后的权威库内容完整（含跟踪元数据 / panel_state / raw 行）
    const migrated = new Database(r1.dbPath, { readonly: true })
    try {
      assert.deepEqual(
        (migrated.prepare(`SELECT campaign_id, status, params_hash FROM forward_track_meta`).all() as Array<Record<string, unknown>>).map((x) => x.campaign_id),
        ['fwd-v2-2027-01'],
      )
      assert.equal((migrated.prepare(`SELECT position_mode FROM panel_state WHERE id = 1`).get() as { position_mode: string }).position_mode, 'baseline_reference')
      assert.equal((migrated.prepare(`SELECT COUNT(*) AS n FROM raw_daily`).get() as { n: number }).n, 1)
      assert.equal(Number(migrated.pragma('user_version', { simple: true })), 4)
    } finally {
      migrated.close()
    }
    // raw_archive 目录随迁
    assert.equal(fs.readFileSync(path.join(appDir, 'raw_archive', 'bond_china_yield', '2026.raw'), 'utf8'), 'raw-bytes')

    // 幂等：权威库已存在时不再覆盖（即便旧库后续变化）
    const db2 = new Database(r1.dbPath)
    db2.exec(`CREATE TABLE IF NOT EXISTS marker (x TEXT)`)
    db2.exec(`INSERT INTO marker VALUES ('keep')`)
    db2.close()
    const r2 = ensureCanonicalDb({ projectRoot: root, env, platform: 'win32' })
    assert.equal(r2.migrated, false)
    const check = new Database(r1.dbPath, { readonly: true })
    try {
      assert.equal((check.prepare(`SELECT COUNT(*) AS n FROM marker`).get() as { n: number }).n, 1)
    } finally {
      check.close()
    }
    // 回滚路径仍可用：旧库未被修改
    const legacyCheck = new Database(legacy, { readonly: true })
    try {
      assert.equal((legacyCheck.prepare(`SELECT COUNT(*) AS n FROM forward_track_meta`).get() as { n: number }).n, 1)
      assert.equal(Boolean(legacyCheck.prepare(`SELECT name FROM sqlite_master WHERE name = 'marker'`).get()), false)
    } finally {
      legacyCheck.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(appData, { recursive: true, force: true })
  }
})

test('无旧库时返回权威路径（不创建文件）；MACRO_DB_PATH 覆盖时不迁移；resolveCliDbPath 尊重显式 --db', () => {
  const root = tmp('macro-root2-')
  const appData = tmp('macro-appdata2-')
  try {
    const r = ensureCanonicalDb({ projectRoot: root, env: { APPDATA: appData } as NodeJS.ProcessEnv, platform: 'win32' })
    assert.equal(r.migrated, false)
    assert.equal(r.dbPath, path.join(appData, 'MacroFactors', 'macro.db'))
    assert.equal(fs.existsSync(r.dbPath), false)

    // 旧库存在但显式 MACRO_DB_PATH → 不迁移
    const legacy = legacyDbPath(root)
    fs.mkdirSync(path.dirname(legacy), { recursive: true })
    fs.writeFileSync(legacy, 'not-a-db')
    const custom = path.join(appData, 'custom.db')
    const rEnv = ensureCanonicalDb({ projectRoot: root, env: { APPDATA: appData, MACRO_DB_PATH: custom } as NodeJS.ProcessEnv, platform: 'win32' })
    assert.equal(rEnv.source, 'env')
    assert.equal(rEnv.migrated, false)
    assert.equal(fs.existsSync(path.join(appData, 'MacroFactors', 'macro.db')), false)

    const explicit = path.join(appData, 'explicit.db')
    assert.equal(resolveCliDbPath(root, explicit), path.resolve(explicit))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(appData, { recursive: true, force: true })
  }
})

test('migrateLegacyDb：目标已存在不覆盖；旧库不存在返回未迁移', () => {
  const dir = tmp('macro-mig-')
  try {
    const legacy = path.join(dir, 'legacy.db')
    const target = path.join(dir, 'target.db')
    const noSrc = migrateLegacyDb(legacy, target)
    assert.equal(noSrc.migrated, false)
    const db = new Database(legacy)
    db.exec(`CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)`)
    db.close()
    fs.writeFileSync(target, 'existing')
    const res = migrateLegacyDb(legacy, target)
    assert.equal(res.migrated, false)
    assert.equal(fs.readFileSync(target, 'utf8'), 'existing')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
