/** Tushare 客户端：分页、重试、频控识别、脱敏（本地假服务，不出网） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'http'
import type { AddressInfo } from 'net'
import { RateLimitError, TushareClient, TushareError, parseRateLimitWait, rowsFrom } from '../scripts/tushare'

interface FakeServer {
  url: string
  calls: Array<{ api: string; params: Record<string, unknown>; fields: string }>
  close: () => void
}

function startServer(handler: (body: FakeServer['calls'][number], res: http.ServerResponse) => void): Promise<FakeServer> {
  const calls: FakeServer['calls'] = []
  const server = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c: Buffer) => (data += c.toString('utf8')))
    req.on('end', () => {
      const body = JSON.parse(data) as FakeServer['calls'][number]
      calls.push(body)
      handler(body, res)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ url: `http://127.0.0.1:${port}`, calls, close: () => server.close() })
    })
  })
}

function ok(res: http.ServerResponse, fields: string[], items: unknown[][]): void {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ code: 0, msg: '', data: { fields, items } }))
}

function fail(res: http.ServerResponse, code: number, msg: string): void {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ code, msg, data: null }))
}

function fastClient(url: string, token = 'tok') {
  const sleeps: number[] = []
  const client = new TushareClient({
    token,
    baseUrl: url,
    minIntervalMs: 0,
    backoffScale: 0.001,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
  })
  return { client, sleeps }
}

test('parseRateLimitWait：分钟级可等，小时级与按天配额不空等', () => {
  assert.equal(parseRateLimitWait('抱歉，您每分钟最多访问该接口1次'), 60)
  assert.equal(parseRateLimitWait('最多访问该接口200次/分钟'), 1)
  // 不带「N次/单位」格式的消息按最保守的整分钟等
  assert.equal(parseRateLimitWait('每分钟最多访问该接口200次'), 60)
  assert.equal(parseRateLimitWait('最多访问该接口5次/分钟'), 12)
  assert.equal(parseRateLimitWait('抱歉，您访问接口(shibor_lpr)频率超限(1次/小时)'), 3600)
  assert.equal(parseRateLimitWait('抱歉，您每天最多访问该接口3次'), 86400)
  assert.equal(parseRateLimitWait('最多访问该接口3次/天'), 28800)
  assert.equal(parseRateLimitWait('unknown'), null)
})

test('requestAll：按 limit/offset 翻页直到取完，行数与顺序正确', async () => {
  const total = 7
  const srv = await startServer((body, res) => {
    const limit = Number(body.params.limit)
    const offset = Number(body.params.offset)
    const items = []
    for (let i = offset; i < Math.min(offset + limit, total); i++) items.push([String(i), i * 10])
    ok(res, ['a', 'b'], items)
  })
  try {
    const { client } = fastClient(srv.url)
    const r = await client.requestAll('demo', {}, 'a,b', 3)
    assert.equal(r.items.length, total)
    assert.deepEqual(r.items.map((x) => x[0]), ['0', '1', '2', '3', '4', '5', '6'])
    assert.equal(r.pages, 3)
  } finally {
    srv.close()
  }
})

test('requestAll：接口忽略 offset 返回同一页时抛错，不会把重复页当数据写下去', async () => {
  const srv = await startServer((_body, res) => ok(res, ['a'], [['x'], ['y'], ['z']]))
  try {
    const { client } = fastClient(srv.url)
    await assert.rejects(client.requestAll('demo', {}, 'a', 3), (e: unknown) => e instanceof TushareError && /分页异常/.test(e.message))
  } finally {
    srv.close()
  }
})

test('requestAll：超过最大页数仍未结束时抛错（防止静默截断）', async () => {
  let n = 0
  const srv = await startServer((_body, res) => ok(res, ['a'], [[String(n++)], [String(n++)], [String(n++)]]))
  try {
    const { client } = fastClient(srv.url)
    await assert.rejects(client.requestAll('demo', {}, 'a', 3, { maxPages: 3 }), (e: unknown) => e instanceof TushareError && /分页超过 3 页/.test(e.message))
    assert.equal(n, 9)
  } finally {
    srv.close()
  }
})

test('重试：5xx 与非法 JSON 会退避重试，恢复后返回数据', async () => {
  let n = 0
  const srv = await startServer((_body, res) => {
    n++
    if (n === 1) {
      res.writeHead(500)
      res.end('boom')
    } else if (n === 2) {
      res.writeHead(200)
      res.end('<html>not json</html>')
    } else ok(res, ['a'], [[1]])
  })
  try {
    const { client, sleeps } = fastClient(srv.url)
    const r = await client.request('demo', {}, 'a')
    assert.deepEqual(r.items, [[1]])
    assert.equal(n, 3)
    assert.equal(sleeps.length, 2)
  } finally {
    srv.close()
  }
})

test('重试：网络错误重试到上限后抛 TushareError', async () => {
  const srv = await startServer((_body, _res) => undefined)
  const url = srv.url
  srv.close()
  await new Promise((r) => setTimeout(r, 50))
  const { client } = fastClient(url)
  await assert.rejects(client.request('demo', {}, 'a', ), (e: unknown) => e instanceof TushareError && /网络请求失败（已重试 3 次）/.test(e.message))
})

test('频控：分钟级限流等待后重试成功', async () => {
  let n = 0
  const srv = await startServer((_body, res) => {
    n++
    if (n === 1) fail(res, 40203, '抱歉，您每分钟最多访问该接口1次')
    else ok(res, ['a'], [[1]])
  })
  try {
    const { client, sleeps } = fastClient(srv.url)
    const r = await client.request('demo', {}, 'a')
    assert.deepEqual(r.items, [[1]])
    // 退避缩放 0.001：62 秒的等待被缩成 62 毫秒
    assert.deepEqual(sleeps, [62])
  } finally {
    srv.close()
  }
})

test('频控：小时级与按天配额直接抛 RateLimitError，不空等', async () => {
  for (const msg of ['抱歉，您访问接口(shibor_lpr)频率超限(1次/小时)', '抱歉，您每天最多访问该接口3次']) {
    const srv = await startServer((_body, res) => fail(res, 40203, msg))
    try {
      const { client, sleeps } = fastClient(srv.url)
      await assert.rejects(client.request('demo', {}, 'a'), (e: unknown) => e instanceof RateLimitError && (e as RateLimitError).waitSeconds > 65)
      assert.deepEqual(sleeps, [])
    } finally {
      srv.close()
    }
  }
})

test('频控重试两次仍被限则放弃；4xx 权限错误不重试且错误信息脱敏', async () => {
  const srv = await startServer((_body, res) => fail(res, 40203, '每分钟最多访问该接口1次'))
  try {
    const { client, sleeps } = fastClient(srv.url)
    await assert.rejects(client.request('demo', {}, 'a'), RateLimitError)
    assert.equal(sleeps.length, 2)
  } finally {
    srv.close()
  }
  const token = 'SECRET-TOKEN-0123456789'
  const srv2 = await startServer((_body, res) => fail(res, 40001, `token ${token} 无权限`))
  try {
    const { client, sleeps } = fastClient(srv2.url, token)
    await assert.rejects(client.request('demo', {}, 'a'), (e: unknown) => e instanceof TushareError && !e.message.includes(token) && /\*\*\*/.test(e.message))
    assert.deepEqual(sleeps, [])
  } finally {
    srv2.close()
  }
})

test('默认接口地址为 HTTPS；rowsFrom 把 fields+items 转成对象', async () => {
  const saved = process.env.TUSHARE_API_URL
  delete process.env.TUSHARE_API_URL
  try {
    const client = new TushareClient({ token: 't' })
    assert.equal((client as unknown as { baseUrl: string }).baseUrl, 'https://api.tushare.pro')
  } finally {
    if (saved !== undefined) process.env.TUSHARE_API_URL = saved
  }
  assert.deepEqual(rowsFrom(['a', 'b'], [[1, null], [undefined, 'x']]), [
    { a: 1, b: null },
    { a: null, b: 'x' },
  ])
})
