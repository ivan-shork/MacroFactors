import { randomUUID } from 'crypto'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

/**
 * 开发态的 CSP：index.html 里的 CSP 是生产口径（脚本只允许同源外链、connect-src 只有 'self'）。
 * 开发时 Vite 与 @vitejs/plugin-react 会往页面注入内联模块脚本（/@vite/client、/@react-refresh）并需要热更新连接，
 * 所以只在 dev server（apply: 'serve'）给每个模块脚本加一次性 nonce、把 nonce 加进 script-src，
 * 并把 Vite 的 ws/http 来源加进 connect-src。生产构建不经过这个插件，dist 里仍是严格 CSP。
 */
function cspDevNonce(): Plugin {
  const DEV_CONNECT = 'ws://localhost:5173 http://localhost:5173 ws://127.0.0.1:5173 http://127.0.0.1:5173'
  return {
    name: 'macro-csp-dev-nonce',
    apply: 'serve',
    enforce: 'post',
    transformIndexHtml(html) {
      const nonce = randomUUID()
      return html
        .replace(/<script type="module"/g, `<script nonce="${nonce}" type="module"`)
        .replace("script-src 'self';", `script-src 'self' 'nonce-${nonce}';`)
        .replace("connect-src 'self';", `connect-src 'self' ${DEV_CONNECT};`)
    },
  }
}

export default defineConfig({
  plugins: [react(), cspDevNonce()],
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@shared': path.resolve(__dirname, 'shared'),
    },
  },
  build: {
    outDir: 'dist',
    // Electron 自带的 Chromium 原生支持 modulepreload，不需要内联的 polyfill 脚本（内联脚本会被 CSP 拦截）
    modulePreload: { polyfill: false },
  },
})
