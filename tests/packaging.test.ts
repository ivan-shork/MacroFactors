/** 阶段四打包配置与产物冒烟：electron-builder 配置、Python/同步脚本进包、asar 解包、NSIS 产物与未打包目录结构 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { freeSourceScriptPath, requirementsPath, resolveSyncRoot, runFreeSource } from '../scripts/python'

const ROOT = path.resolve(__dirname, '..', '..')

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

test('package.json：打包脚本、electron-builder 与依赖清单', () => {
  const pkg = JSON.parse(read('package.json')) as {
    main: string
    scripts: Record<string, string>
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  assert.equal(pkg.main, 'dist-electron/electron/main.js')
  assert.match(pkg.scripts['pack'], /electron-builder --dir --win/)
  assert.match(pkg.scripts['dist'], /electron-builder --win nsis/)
  assert.match(pkg.scripts['build'], /build:electron.*vite build/)
  assert.ok(pkg.scripts['build:scripts'])
  assert.ok(pkg.scripts['typecheck'])
  assert.ok(pkg.scripts['test'])
  assert.ok(pkg.scripts['test:phase2'])
  assert.ok(pkg.scripts['forward-track'])
  assert.match(pkg.scripts['forward-track'], /forward-track/)
  assert.ok(pkg.devDependencies['electron-builder'])
  assert.ok(pkg.dependencies['better-sqlite3'])
  assert.ok(pkg.dependencies['echarts'])
})

test('electron-builder.yml：Win x64 NSIS、asar、extraResources（dist-scripts + Python 抓取脚本 + requirements）', () => {
  const yml = read('electron-builder.yml')
  assert.match(yml, /appId:\s*com\.avens\.macrofactors/)
  assert.match(yml, /productName:\s*MacroFactors/)
  assert.match(yml, /output:\s*release/)
  assert.match(yml, /-\s*dist\/\*\*\/\*/)
  assert.match(yml, /-\s*dist-electron\/\*\*\/\*/)
  assert.match(yml, /from:\s*dist-scripts\s*\n\s*to:\s*sync/)
  assert.match(yml, /!tests\/\*\*/)
  assert.match(yml, /from:\s*scripts\/python\s*\n\s*to:\s*sync\/scripts\/python/)
  assert.match(yml, /free_sources\.py/)
  assert.match(yml, /from:\s*requirements\.txt\s*\n\s*to:\s*sync\/requirements\.txt/)
  assert.match(yml, /from:\s*requirements\.lock\.txt\s*\n\s*to:\s*sync\/requirements\.lock\.txt/)
  assert.match(yml, /from:\s*node_modules\/better-sqlite3\s*\n\s*to:\s*sync\/node_modules\/better-sqlite3/)
  assert.match(yml, /from:\s*node_modules\/bindings\s*\n\s*to:\s*sync\/node_modules\/bindings/)
  assert.match(yml, /from:\s*node_modules\/file-uri-to-path\s*\n\s*to:\s*sync\/node_modules\/file-uri-to-path/)
  assert.match(yml, /asar:\s*true/)
  assert.match(yml, /node_modules\/better-sqlite3/)
  assert.match(yml, /target:\s*nsis/)
  assert.match(yml, /arch:\s*\n\s*-\s*x64/)
  assert.match(yml, /artifactName:\s*MacroFactors-\$\{version\}-setup-\$\{arch\}\.\$\{ext\}/)
})

test('Python 抓取入口与依赖清单在仓库内存在且可定位', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'python', 'free_sources.py')))
  const req = read('requirements.txt')
  assert.match(req, /akshare|tushare|requests/i)
  assert.ok(fs.existsSync(path.join(ROOT, 'requirements.lock.txt')))
})

test('打包产物冒烟（存在 release/win-unpacked 时校验资源布局；全新检出无产物时跳过）', (t) => {
  const unpacked = path.join(ROOT, 'release', 'win-unpacked')
  if (!fs.existsSync(unpacked)) {
    t.skip('尚未构建 release/win-unpacked（npm run dist 后生成）')
    return
  }
  const resources = path.join(unpacked, 'resources')
  assert.ok(fs.existsSync(path.join(resources, 'app.asar')), 'app.asar 存在')
  assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3')), 'better-sqlite3 已解包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'scripts', 'sync.js')), '同步脚本已进包')
  assert.equal(fs.existsSync(path.join(resources, 'sync', 'tests')), false, '编译后的 tests/ 不进包（L-1）')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'scripts', 'python', 'free_sources.py')), 'Python 抓取脚本已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'requirements.txt')), 'requirements.txt 已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'requirements.lock.txt')), 'requirements.lock.txt 已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'phase2', 'ddl.js')), '阶段二模块（schema/DDL）已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'electron', 'database.js')), '数据库初始化模块已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'shared', 'schema.js')), '共享 schema 已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'shared', 'app-paths.js')), '统一数据路径模块已进包')
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'scripts', 'db-location.js')), 'DB 路径/迁移模块已进包')
  assert.ok(
    fs.existsSync(path.join(resources, 'sync', 'node_modules', 'better-sqlite3', 'lib', 'database.js')),
    '同步脚本运行时 better-sqlite3 JS 已进包',
  )
  assert.ok(
    fs.existsSync(path.join(resources, 'sync', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')),
    '同步脚本运行时 better-sqlite3 原生模块已进包',
  )
  assert.ok(fs.existsSync(path.join(resources, 'sync', 'node_modules', 'bindings', 'bindings.js')), 'bindings 已进包')
  assert.ok(
    fs.existsSync(path.join(resources, 'sync', 'node_modules', 'file-uri-to-path', 'index.js')),
    'file-uri-to-path 已进包',
  )
  assert.ok(fs.existsSync(path.join(unpacked, 'MacroFactors.exe')), '主程序存在')
  const releaseFiles = fs.readdirSync(path.join(ROOT, 'release'))
  assert.ok(
    releaseFiles.some((f) => /^MacroFactors-0\.1\.0-setup-x64\.exe$/.test(f)),
    'NSIS 安装包存在',
  )
})


test('H-1 回归：同步资源根在打包态 resources/sync 与开发态项目根均解析正确，requirements 错误提示指向真实存在文件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-sync-root-'))
  const oldPython = process.env.PYTHON
  const oldRoot = process.env.MACRO_SYNC_ROOT
  try {
    // 模拟打包态：<tmp>/resources/sync/scripts/{python/free_sources.py, ...} + requirements(.lock).txt
    const syncDir = path.join(tmp, 'resources', 'sync')
    fs.mkdirSync(path.join(syncDir, 'scripts', 'python'), { recursive: true })
    fs.writeFileSync(path.join(syncDir, 'scripts', 'python', 'free_sources.py'), '# stub\n')
    fs.writeFileSync(path.join(syncDir, 'requirements.txt'), 'akshare==1.18.56\n')
    fs.writeFileSync(path.join(syncDir, 'requirements.lock.txt'), '# lock\n')
    const packagedModuleDir = path.join(syncDir, 'scripts')
    assert.equal(resolveSyncRoot({ moduleDir: packagedModuleDir, env: {} }), syncDir)
    assert.equal(freeSourceScriptPath(syncDir), path.join(syncDir, 'scripts', 'python', 'free_sources.py'))
    assert.equal(requirementsPath(syncDir), path.join(syncDir, 'requirements.txt'))
    assert.ok(fs.existsSync(freeSourceScriptPath(resolveSyncRoot({ moduleDir: packagedModuleDir, env: {} }))))
    assert.ok(fs.existsSync(requirementsPath(resolveSyncRoot({ moduleDir: packagedModuleDir, env: {} }))))

    // 模拟开发态：<tmp>/project/dist-scripts/scripts + <tmp>/project/scripts/python/free_sources.py
    const projectDir = path.join(tmp, 'project')
    fs.mkdirSync(path.join(projectDir, 'dist-scripts', 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(projectDir, 'scripts', 'python'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'scripts', 'python', 'free_sources.py'), '# stub\n')
    fs.writeFileSync(path.join(projectDir, 'requirements.txt'), 'akshare==1.18.56\n')
    assert.equal(resolveSyncRoot({ moduleDir: path.join(projectDir, 'dist-scripts', 'scripts'), env: {} }), projectDir)

    // 显式 MACRO_SYNC_ROOT 优先（有效才采用；无效回退探测）
    assert.equal(resolveSyncRoot({ moduleDir: projectDir, env: { MACRO_SYNC_ROOT: syncDir } }), syncDir)
    assert.equal(resolveSyncRoot({ moduleDir: path.join(projectDir, 'dist-scripts', 'scripts'), env: { MACRO_SYNC_ROOT: path.join(tmp, 'nope') } }), projectDir)

    // 真实仓库开发态布局：dist-scripts/scripts 上两级 = 仓库根（存在 scripts/python/free_sources.py 与 requirements.txt）
    assert.equal(resolveSyncRoot({ moduleDir: path.join(ROOT, 'dist-scripts', 'scripts'), env: {} }), ROOT)
    assert.ok(fs.existsSync(path.join(ROOT, 'requirements.txt')))

    // 打包运行态（存在 release/win-unpacked 时）：resources/sync/scripts 上一级 = resources/sync
    const packagedDir = path.join(ROOT, 'release', 'win-unpacked', 'resources', 'sync')
    if (fs.existsSync(path.join(packagedDir, 'scripts', 'sync.js'))) {
      assert.equal(resolveSyncRoot({ moduleDir: path.join(packagedDir, 'scripts'), env: {} }), packagedDir)
      assert.ok(fs.existsSync(path.join(packagedDir, 'requirements.txt')))
      assert.ok(fs.existsSync(path.join(packagedDir, 'scripts', 'python', 'free_sources.py')))
    }

    // 运行时代码真实路径：假 PYTHON → 错误提示必须指向真实存在的 resources\sync\requirements.txt（H-1 原症状）
    process.env.MACRO_SYNC_ROOT = syncDir
    process.env.PYTHON = 'macro_factors_no_such_python_exe_12345'
    const res = await runFreeSource('gy_zjz', [], 3000)
    assert.equal(res.ok, false)
    assert.ok(res.error, '应返回错误信息')
    assert.ok(res.error!.includes(path.join(syncDir, 'requirements.txt')), `错误提示应包含打包态 requirements 路径，实际：${res.error}`)
    assert.ok(fs.existsSync(path.join(syncDir, 'requirements.txt')))
    assert.ok(res.error!.includes(path.join(syncDir, 'requirements.lock.txt')))
  } finally {
    if (oldPython === undefined) delete process.env.PYTHON
    else process.env.PYTHON = oldPython
    if (oldRoot === undefined) delete process.env.MACRO_SYNC_ROOT
    else process.env.MACRO_SYNC_ROOT = oldRoot
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
