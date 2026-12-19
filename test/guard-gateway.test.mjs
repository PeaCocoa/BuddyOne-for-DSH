// The guard must gate the wire: a blocked balance returns 429 and never calls
// the upstream chat endpoint (a blocked request costs zero credits). A warn
// still sends the request and is echoed in the response.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-guard-gw-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { createGateway } = await import('../lib/gateway.js')
const { ensureAuth, saveAuth } = await import('../lib/auth.js')

const config = loadConfig()
const auth = {
  accessToken: 'tok', uid: 'u', enterpriseId: 'e', domain: 'www.codebuddy.cn',
  expiresAt: Date.now() + 3600_000,
}

const mock = await startMockUpstream()
process.env.WORKBUDDY_CHAT_BASE_CN = mock.base

async function withGateway(guardCheck, fn) {
  const gateway = createGateway({
    config, ensureAuth, getModels: async () => [], startLogin: async () => ({ state: 's', authUrl: 'u' }),
    pollLogin: async () => ({ status: 'pending' }), guardCheck,
  })
  const port = await gateway.listen(0)
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await gateway.close()
  }
}

const chatBody = JSON.stringify({ model: 'model-a', messages: [{ role: 'user', content: 'hi' }] })
const chatFetch = (base) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { host: '127.0.0.1', authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
  body: chatBody,
})

test('blocked guard returns 429 and does not hit upstream', async () => {
  saveAuth('cn', auth)
  const before = mock.chatCount()
  await withGateway(async () => ({ blocked: true, warn: true, reason: '积分守护：余额不足，请求未发送' }), async (base) => {
    const res = await chatFetch(base)
    assert.equal(res.status, 429)
    const body = await res.json()
    assert.equal(body.error.code, 'credit_guard_blocked')
    assert.match(body.error.message, /未发送/)
    assert.equal(mock.chatCount(), before, 'upstream chat must not be called')
  })
})

test('warn guard still sends chat and echoes credit_guard in the result', async () => {
  saveAuth('cn', auth)
  await withGateway(async () => ({ blocked: false, warn: true, label: '积分预警', reason: '快没啦', remaining: 90, usage: 0.91 }), async (base) => {
    const res = await chatFetch(base)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.credit_guard.warn, true)
    assert.equal(body.credit_guard.remaining, 90)
  })
})

test.after(async () => {
  await mock.close()
  rmSync(workdir, { recursive: true, force: true })
})
