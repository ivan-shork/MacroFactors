import type { StatusPayload } from '../shared/types'
import type {
  BacktestViewPayload,
  ClockPayload,
  DataStatusPayload,
  FactorsPayload,
  MacroPayload,
  OverviewPayload,
  PanelStatePayload,
  StartSyncResult,
  V2StatusPayload,
  VerdictInfo,
} from '../shared/panel-types'
import type { SyncProgressEvent } from '../shared/sync-progress'

declare global {
  interface Window {
    macroApi: {
      getStatus: () => Promise<StatusPayload>
      getAppInfo: () => Promise<{ name: string; version: string; platform: string; electron: string }>
      getOverview: () => Promise<OverviewPayload>
      getVerdict: () => Promise<VerdictInfo>
      getFactors: (years: number) => Promise<FactorsPayload>
      getMacro: (years: number) => Promise<MacroPayload>
      getDataStatus: () => Promise<DataStatusPayload>
      startSync: () => Promise<StartSyncResult>
      getPanelState: () => Promise<PanelStatePayload>
      getV2Status: () => Promise<V2StatusPayload>
      getBacktestPage: () => Promise<BacktestViewPayload>
      getClockPage: () => Promise<ClockPayload>
      onSyncProgress: (callback: (event: SyncProgressEvent) => void) => () => void
    }
  }
}

export {}
