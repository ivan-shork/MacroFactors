import { contextBridge, ipcRenderer } from 'electron'
import type { SyncProgressEvent } from '../shared/sync-progress'

/**
 * 渲染进程可用 API（contextIsolation 开启，preload 在沙箱中运行）：
 * - 只读查询：getOverview / getVerdict / getFactors / getMacro / getDataStatus / getStatus / getAppInfo
 * - 手动同步：startSync（主进程 spawn 异步同步脚本）+ onSyncProgress 订阅进度事件
 * 不暴露任何 Token 值，也不暴露 Node API。
 */
const macroApi = {
  getStatus: () => ipcRenderer.invoke('macro:getStatus'),
  getAppInfo: () => ipcRenderer.invoke('macro:getAppInfo'),
  getOverview: () => ipcRenderer.invoke('macro:getOverview'),
  getVerdict: () => ipcRenderer.invoke('macro:getVerdict'),
  getFactors: (years: number) => ipcRenderer.invoke('macro:getFactors', { years }),
  getMacro: (years: number) => ipcRenderer.invoke('macro:getMacro', { years }),
  getDataStatus: () => ipcRenderer.invoke('macro:getDataStatus'),
  startSync: () => ipcRenderer.invoke('macro:startSync'),
  getPanelState: () => ipcRenderer.invoke('macro:getPanelState'),
  getV2Status: () => ipcRenderer.invoke('macro:getV2Status'),
  getBacktestPage: () => ipcRenderer.invoke('macro:getBacktestPage'),
  getClockPage: () => ipcRenderer.invoke('macro:getClockPage'),
  getMarketTemp: () => ipcRenderer.invoke('macro:getMarketTemp'),
  onSyncProgress: (callback: (event: SyncProgressEvent) => void): (() => void) => {
    const listener = (_e: unknown, event: SyncProgressEvent) => callback(event)
    ipcRenderer.on('macro:syncProgress', listener)
    return () => ipcRenderer.removeListener('macro:syncProgress', listener)
  },
}

contextBridge.exposeInMainWorld('macroApi', macroApi)
