/**
 * 一次性运维操作（需主人批准，--confirm 才执行）：
 * - drop-v0：删除旧利润表 raw_nbs_industrial_profit_v0（A 组迁移时留档的旧业务键表，含错误的迁移日发布日）。
 *   事务内 DROP + 写 sync_log 审计记录（api='drop:raw_nbs_industrial_profit_v0'）；持有同步锁时拒绝执行。
 *   data/backup 下的数据库备份不动。
 */
import type Database from 'better-sqlite3'
import { openDb } from '../electron/database'
import { SyncLock } from '../scripts/lock'
import { compactDateTime, fmtDateTimeLocal } from '../scripts/util'

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name))
}

export interface DropV0Result {
  dropped: boolean
  rowsBefore: number
  auditLogId: number | null
  message: string
}

export function dropProfitV0(dbPath: string, opts: { confirm: boolean; now?: Date }): DropV0Result {
  if (!opts.confirm) {
    throw new Error('删除 raw_nbs_industrial_profit_v0 需要显式确认：加 --confirm（主人已批准；备份保留在 data/backup）')
  }
  const now = opts.now ?? new Date()
  const db = openDb(dbPath)
  try {
    if (!tableExists(db, 'raw_nbs_industrial_profit_v0')) {
      return { dropped: false, rowsBefore: 0, auditLogId: null, message: 'raw_nbs_industrial_profit_v0 已不存在（幂等：无需再删）' }
    }
    const runId = `ops-${compactDateTime(now)}`
    const lock = SyncLock.acquire(db, runId, now)
    try {
      let rowsBefore = 0
      let auditLogId = 0
      db.transaction(() => {
        rowsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM raw_nbs_industrial_profit_v0`).get() as { n: number }).n
        db.exec(`DROP TABLE raw_nbs_industrial_profit_v0`)
        const at = fmtDateTimeLocal(now)
        const info = db
          .prepare(
            `INSERT INTO sync_log (run_id, source, api, started_at, finished_at, run_mode, row_count, inserted, status, notes, duration_ms)
             VALUES (?, '_ops', 'drop:raw_nbs_industrial_profit_v0', ?, ?, 'maintenance', ?, 0, 'ok', ?, 0)`,
          )
          .run(
            runId, at, at, rowsBefore,
            JSON.stringify({
              action: 'drop_table',
              table: 'raw_nbs_industrial_profit_v0',
              rowsBefore,
              reason: '旧利润表业务键含错误发布日（站点迁移日 2023-02-03）；利润源已按新键 (period) 用文章页内发布时间重抓 54 期；主人已批准删除',
              backup: 'data/backup/macro.db.bak-20261220-before-A',
            }),
          )
        auditLogId = Number(info.lastInsertRowid)
      })()
      return {
        dropped: true, rowsBefore, auditLogId,
        message: `已删除 raw_nbs_industrial_profit_v0（${rowsBefore} 行），审计记录写入 sync_log #${auditLogId}`,
      }
    } finally {
      lock.release(db)
    }
  } finally {
    db.close()
  }
}
