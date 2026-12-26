/** 主进程 IPC：向渲染进程提供只读查询与手动同步入口（不返回 Token 值，仅返回是否已配置） */
import { ipcMain } from 'electron'
import { getDb, resolveDbPath } from './db'
import { buildStatusPayload } from './status'
import { loadDataStatus, loadFactors, loadMacro, loadOverview, loadVerdict } from './panel-data'
import { isSyncRunning, startSync } from './sync-runner'
import { refreshPanelState } from '../phase2/panel-state'
import { loadV2Status } from './v2-status'
import { loadBacktestPage } from './backtest-data'
import { loadClockPage } from './clock-data'
import { loadMarketTemp } from './market-temp-data'
import type { StatusPayload } from '../shared/types'
import type { PanelStatePayload, RangeYears } from '../shared/panel-types'

function tokenConfigured(): boolean {
  return Boolean(process.env.TUSHARE_TOKEN && process.env.TUSHARE_TOKEN.trim())
}

function parseYears(raw: unknown): RangeYears {
  const n = Number(raw)
  return n === 3 || n === 5 || n === 10 ? n : 5
}

export function registerIpc(): void {
  ipcMain.handle('macro:getStatus', (): StatusPayload => {
    const dbPath = resolveDbPath()
    const db = getDb()
    return buildStatusPayload(db, dbPath, { tokenConfigured: tokenConfigured() })
  })

  ipcMain.handle('macro:getAppInfo', () => ({
    name: 'A股宏观多因子分析系统',
    version: process.env.npm_package_version || '0.1.0',
    platform: process.platform,
    electron: process.versions.electron,
  }))

  ipcMain.handle('macro:getOverview', () => loadOverview(getDb(), new Date()))

  ipcMain.handle('macro:getVerdict', () => loadVerdict(getDb()))

  ipcMain.handle('macro:getFactors', (_e, arg?: { years?: unknown }) =>
    loadFactors(getDb(), parseYears(arg?.years)),
  )

  ipcMain.handle('macro:getMacro', (_e, arg?: { years?: unknown }) => loadMacro(getDb(), parseYears(arg?.years)))

  ipcMain.handle('macro:getDataStatus', () =>
    loadDataStatus(getDb(), resolveDbPath(), {
      now: new Date(),
      tokenConfigured: tokenConfigured(),
      syncRunning: isSyncRunning(),
    }),
  )

  ipcMain.handle('macro:startSync', () => startSync(getDb(), resolveDbPath()))

  ipcMain.handle('macro:getPanelState', (): PanelStatePayload => refreshPanelState(getDb(), new Date()))

  ipcMain.handle('macro:getV2Status', () => loadV2Status(getDb(), new Date()))

  // 阶段四：回测结果页与景气时钟（只读；页面不触发运行）
  ipcMain.handle('macro:getBacktestPage', () => loadBacktestPage(getDb(), new Date()))

  ipcMain.handle('macro:getClockPage', () => loadClockPage(getDb(), new Date()))

  // 市场温度辅助层（第 8 个 tab + 总览摘要条；只读，状态描述非仓位建议）
  ipcMain.handle('macro:getMarketTemp', () => loadMarketTemp(getDb(), new Date()))
}
