/** 测试辅助：内存库与临时库 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { openDb } from '../electron/database'

/** 全新内存库：建表、迁移、视图、元数据 seed 都已执行 */
export function memoryDb() {
  return openDb(':memory:')
}

/** 临时目录里的库文件路径（测试结束后由调用方清理） */
export function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-test-'))
  return path.join(dir, 'test.db')
}

export function cleanupDb(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath)
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true })
    fs.rmdirSync(dir)
  } catch {
    /* 临时目录清理失败不影响测试结论 */
  }
}
