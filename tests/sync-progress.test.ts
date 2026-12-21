/** 手动同步进度：解析同步脚本 stdout 行与锁占用友好提示 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { friendlyLockMessage, parseSyncLine } from '../shared/sync-progress'

test('解析运行 ID 与数据源开始/结束行（成功、警告、失败、跳过、限流）', () => {
  assert.deepEqual(parseSyncLine(' 运行 ID      : run-20261221-205609'), { type: 'run-id', runId: 'run-20261221-205609' })
  assert.deepEqual(parseSyncLine('▶ [index_daily] 指数日线行情'), { type: 'source-start', source: 'index_daily', nameZh: '指数日线行情' })
  assert.deepEqual(parseSyncLine('▶ [shibor_lpr] LPR 贷款市场报价利率（回退）'), {
    type: 'source-start',
    source: 'shibor_lpr',
    nameZh: 'LPR 贷款市场报价利率',
  })
  const ok = parseSyncLine(
    '  ✔ index_daily: 成功 | 本次 155 行（新增 0）| 有效 25362 行 | 覆盖 20050104 ~ 20261221 | 库内最新 20261221 | 校验 ok | 1.1s',
  )
  assert.deepEqual(ok, {
    type: 'source-done',
    source: 'index_daily',
    status: 'ok',
    rowCount: 155,
    inserted: 0,
    lastDate: '20261221',
    validation: 'ok',
    durationMs: 1100,
  })
  const warn = parseSyncLine(
    '  ⚠ shibor_lpr: 警告 | 本次 1545 行（新增 0）| 有效 1545 行 | 覆盖 20131025 ~ 20261221 | 库内最新 20261221 | 校验 - | 2.4s',
  )
  assert.equal(warn?.type, 'source-done')
  if (warn?.type === 'source-done') {
    assert.equal(warn.status, 'warn')
    assert.equal(warn.rowCount, 1545)
    assert.equal(warn.validation, null)
    assert.equal(warn.durationMs, 2400)
  }
  const failed = parseSyncLine(
    '  ✘ cn_gdp: 失败 | 本次 0 行（新增 0）| 有效 - 行 | 覆盖 - | 库内最新 - | 校验 fail | 0.3s',
  )
  assert.equal(failed?.type === 'source-done' ? failed.status : null, 'failed')
  assert.equal(failed?.type === 'source-done' ? failed.rowCount : null, 0)
  const skipped = parseSyncLine(
    '  ↷ daily_basic: 跳过 | 本次 0 行（新增 0）| 有效 100 行 | 覆盖 20260101 ~ 20261221 | 库内最新 20261221 | 校验 ok | 0.0s',
  )
  assert.equal(skipped?.type === 'source-done' ? skipped.status : null, 'skipped')
  const limited = parseSyncLine(
    '  ⏳ index_dailybasic: 限流 | 本次 0 行（新增 0）| 有效 100 行 | 覆盖 20260101 ~ 20261221 | 库内最新 20261221 | 校验 - | 0.1s',
  )
  assert.equal(limited?.type === 'source-done' ? limited.status : null, 'rate_limited')
  assert.equal(parseSyncLine(' 同步完成：run_id=run-1，总耗时 31.6s'), null)
  assert.equal(parseSyncLine('============================================================'), null)
})

test('锁被占用（同步脚本顶层异常）解析为 rejected + 友好提示', () => {
  const line =
    '同步异常终止: 已有同步在运行（run_id=run-20261221-123456，pid 4242，心跳 2026-12-21T12:00:00.000Z），本次不启动。若确认没有同步在跑，可删除 data 目录下的锁（app_settings.sync_lock）后重试。'
  const ev = parseSyncLine(line)
  assert.equal(ev?.type, 'rejected')
  if (ev?.type === 'rejected') {
    assert.equal(ev.runId, 'run-20261221-123456')
    assert.equal(ev.pid, '4242')
    assert.ok(ev.message.includes('已有同步在运行（run_id=run-20261221-123456，pid 4242）'))
    assert.ok(ev.message.includes('请等当前同步结束后再试'))
    assert.ok(!ev.message.includes('app_settings'))
  }
  assert.equal(friendlyLockMessage('run-x', '99'), '已有同步在运行（run_id=run-x，pid 99），本次未启动。请等当前同步结束后再试。')
  assert.ok(friendlyLockMessage(null).includes('另一个进程'))
})
