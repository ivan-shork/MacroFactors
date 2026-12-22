import { app, BrowserWindow, ipcMain } from 'electron'
import fs from 'fs'
import path from 'path'
import { registerIpc } from './ipc'
import { startForwardScheduler, stopForwardScheduler } from './forward-scheduler'
import { canonicalDataDir } from '../shared/app-paths'

// 统一数据目录（开发态 / 打包安装态同一路径）：%APPDATA%\\MacroFactors（或平台等价路径）
// 必须在 app ready 之前设置 userData，保证 Electron 缓存/日志与权威数据库同目录，避免与旧版 userData 分叉。
try {
  const dataDir = canonicalDataDir()
  fs.mkdirSync(dataDir, { recursive: true })
  app.setPath('userData', dataDir)
} catch (e) {
  console.error(`[app-paths] 设置统一数据目录失败：${e instanceof Error ? e.message : String(e)}`)
}

// Windows 上部分显卡驱动/第三方注入 DLL 与 Chromium GPU 进程不兼容（黑屏、exit_code=-1073741515）。
// 与 TradeTraining 相同的保守处理：禁用硬件加速与 GPU 沙箱；渲染进程保持 contextIsolation，开启 sandbox。
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('disable-gpu-compositing')
app.commandLine.appendSwitch('disable-gpu-sandbox')
// 避免窗口被遮挡/失焦时 Chromium 停止合帧（否则无头/远程会话下 CDP 截图会一直等待帧）
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.disableHardwareAcceleration()

let mainWindow: BrowserWindow | null = null
/**
 * 渲染进程优先开 sandbox。个别 Windows 机器上，被第三方软件注入渲染进程的 DLL 在沙箱里加载不到自己的依赖，
 * 渲染进程一启动就以 STATUS_DLL_NOT_FOUND（-1073741515）崩溃；这时自动改用关闭 sandbox 的渲染进程重建窗口
 * （contextIsolation、nodeIntegration=false、CSP 与导航拦截保持不变），每次运行只回退一次。
 */
let sandboxFallback = false
const STATUS_DLL_NOT_FOUND = -1073741515

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 932,
    minWidth: 1280,
    minHeight: 800,
    title: 'A股宏观多因子分析系统',
    backgroundColor: '#0A0D12',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 只用 contextBridge / ipcRenderer，在沙箱里可用；渲染进程不接触 Node
      sandbox: !sandboxFallback,
    },
  })

  const win = mainWindow
  // 安全加固：本应用只加载本地页面（或开发态的 Vite 服务器），不允许打开新窗口、不允许导航到别处
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    const allowed = process.env.VITE_DEV ? url.startsWith('http://localhost:5173') || url.startsWith('http://127.0.0.1:5173') : false
    if (!allowed) event.preventDefault()
  })
  win.webContents.on('will-attach-webview', (event) => {
    // 不使用 webview
    event.preventDefault()
  })

  if (process.env.VITE_DEV) {
    mainWindow.loadURL('http://localhost:5173')
  } else {
    // 编译产物在 dist-electron/electron/，页面在 dist/
    mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'))
  }

  // 只有当前主窗口关闭时才清空引用（沙箱回退时旧窗口的 closed 事件晚于新窗口创建）
  mainWindow.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[load-fail] ${code} ${desc} ${url}`)
  })
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[renderer-gone] ${JSON.stringify(details)}`)
    if (details.reason === 'crashed' && !sandboxFallback && details.exitCode === STATUS_DLL_NOT_FOUND) {
      console.error('[renderer] 沙箱渲染进程崩溃（STATUS_DLL_NOT_FOUND，多为第三方注入 DLL 在沙箱内加载失败）：本次运行改用关闭 sandbox 的渲染进程')
      sandboxFallback = true
      // 先建新窗口再关旧窗口：否则旧窗口关闭时触发 window-all-closed，应用会直接退出
      const old = mainWindow
      createWindow()
      if (old && !old.isDestroyed()) old.destroy()
    }
  })
  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer] ${message} (${sourceId}:${line})`)
  })

  // 诊断（无头验证界面渲染用）：
  //   DIAG_SHOT=<png>    页面加载完成后截图（部分无桌面/远程会话下 capturePage 可能返回空图，此时退回 CDP Page.captureScreenshot）
  //   DIAG_PDF=<pdf>     页面加载完成后 printToPDF（不依赖窗口可见，适合无头环境核对页面内容）
  //   DIAG_TEXT=<txt>    导出页面可见文本，便于快速核对渲染结果
  //   DIAG_ACTION=<js>   截图前在页面里执行的操作（如点击某个标签/展开某行），默认不操作
  //   DIAG_EXIT=1        诊断完成后自动退出
  if (process.env.DIAG_SHOT || process.env.DIAG_PDF || process.env.DIAG_TEXT) {
    mainWindow.webContents.on('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (!mainWindow) return
          if (process.env.DIAG_ACTION) {
            const r: unknown = await mainWindow.webContents.executeJavaScript(process.env.DIAG_ACTION)
            console.error(`[diag] action done: ${String(r)}`)
            await new Promise((resolve) => setTimeout(resolve, 1800))
          }
          if (process.env.DIAG_TEXT) {
            const text: string = await mainWindow.webContents.executeJavaScript('document.body.innerText')
            fs.writeFileSync(process.env.DIAG_TEXT as string, text, 'utf-8')
            console.error(`[diag] text saved: ${process.env.DIAG_TEXT} (${text.length} chars)`)
          }
          if (process.env.DIAG_SHOT) {
            try {
              const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
                Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))])
              // 无桌面/远程会话下 capturePage 可能返回空图或一直不返回：直接用 CDP Page.captureScreenshot（带超时）
              let png: Buffer = Buffer.alloc(0)
              let attached = false
              try {
                mainWindow.webContents.debugger.attach('1.3')
                attached = true
                await withTimeout(mainWindow.webContents.debugger.sendCommand('Page.enable'), 3000)
                const res = (await withTimeout(
                  mainWindow.webContents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true }) as Promise<{
                    data?: string
                  }>,
                  15000,
                )) as { data?: string } | null
                if (res?.data) png = Buffer.from(res.data, 'base64')
                else console.error('[diag] CDP screenshot returned no data (timeout or empty)')
              } catch (e) {
                console.error(`[diag] CDP screenshot failed: ${e}`)
              } finally {
                if (attached) {
                  try {
                    mainWindow.webContents.debugger.detach()
                  } catch {
                    /* ignore */
                  }
                }
              }
              if (!png || png.length === 0) {
                const img = await withTimeout(mainWindow.webContents.capturePage(), 3000)
                if (img) png = img.toPNG()
              }
              fs.writeFileSync(process.env.DIAG_SHOT as string, png)
              console.error(`[diag] screenshot saved: ${process.env.DIAG_SHOT} (${png.length} bytes)`)
            } catch (e) {
              console.error(`[diag] screenshot failed: ${e}`)
            }
          }
          if (process.env.DIAG_PDF) {
            const pdf = await mainWindow.webContents.printToPDF({ printBackground: true, landscape: true })
            fs.writeFileSync(process.env.DIAG_PDF as string, pdf)
            console.error(`[diag] pdf saved: ${process.env.DIAG_PDF} (${pdf.length} bytes)`)
          }
        } catch (e) {
          console.error(`[diag] capture failed: ${e}`)
        } finally {
          // 诊断模式直接退出：避免窗口/渲染进程异常时 quit 一直等待
          if (process.env.DIAG_EXIT === '1') app.exit(0)
        }
      }, 3000)
    })
  }
}

app.whenReady().then(() => {
  registerIpc()
  createWindow()
  // factor-spec-v2 §5.2：向前纸面跟踪的每日定时任务（未激活 campaign 时为空操作；每 30 分钟检查 + 启动即查）
  try {
    startForwardScheduler()
  } catch (e) {
    console.error(`[forward-track] 启动定时任务失败：${e instanceof Error ? e.message : String(e)}`)
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  stopForwardScheduler()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
