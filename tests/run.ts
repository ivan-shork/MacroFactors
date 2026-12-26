/**
 * 测试入口：在 Electron-as-Node 下运行（与 better-sqlite3 的 ABI 一致）。
 * 每个测试文件用 node:test 注册用例，这里按顺序加载它们。
 */
import './ingest.test'
import './sources.test'
import './util.test'
import './release.test'
import './validate.test'
import './tushare.test'
import './ops.test'
import './sync.e2e.test'
import './lock.test'
import './panel-logic.test'
import './panel-data.test'
import './sync-progress.test'

import './db-location.test'

import './factor-meta.test'
import './backtest-page.test'
import './clock-page.test'
import './packaging.test'
import './market-temp.test'
import './market-composite.test'
