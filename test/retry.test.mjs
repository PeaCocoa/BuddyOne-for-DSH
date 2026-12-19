// Regression: a transient upstream "Request blocked, send again" or a dropped
// connection must be absorbed by the gateway's bounded retry, not surfaced to
// DSH as a 502/500. A signed-in chat that fails twice then succeeds must return
// 200. Deterministic failures (401 dead credential, 400/403 validation such
// as code 11128) must never be retried — that only tightens upstream风控.
// Every call carries the bridge's key — the /v1/* key gate is active.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-retry-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { createGateway } = await import('../lib/gateway.js')
const { saveAuth } = await import('../lib/auth.js')

const config = loadConfig()
const auth = {
  accessToken: 'header.payload.signature',
  refreshToken: 'refresh',
  expiresAt: Date.now() + 3_600_000,
  uid: 'u-1',
  enterpriseId: 'ent-1',
  nickname: '重试测试',
  domain: 'copilot.tencent.com',
}
saveAuth(config.realm, auth)

const chatBody = { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] }

test.after(() => rmSync(workdir, { recursive: true, force: true }))

async function serve(mock, ensureAuth = async () => auth) {
  process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  const gateway = createGateway({
    config,
    ensureAuth,
    getModels: () => [],
    log: () => {},
  })
  const port = await gateway.listen(0)
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => gateway.close(),
  }
}

test('two transient upstream failures are retried and the chat succeeds', async () => {
  const mock = await startMockUpstream({ chatFailFirst: 2, chatFailStatus: 409 })
  const gw = await serve(mock)
  try {
    const res = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(chatBody),
    })
    assert.equal(res.status, 200)
    const completion = await res.json()
    assert.equal(completion.choices[0].message.content, '你好，世界')
    assert.equal(mock.chatCount(), 3, 'upstream should be hit 3 times (2 failures + 1 success)')
  } finally {
    await gw.close()
    await mock.close()
  }
})

test('an upstream 401 is never retried', async () => {
  const mock = await startMockUpstream({ chatFailFirst: 5, chatFailStatus: 401 })
  const gw = await serve(mock)
  try {
    const res = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(chatBody),
    })
    assert.equal(res.status, 401)
    assert.equal(mock.chatCount(), 1, 'a dead credential must not be retried')
  } finally {
    await gw.close()
    await mock.close()
  }
})

test('a deterministic 400 (code 11128 channel check) is never retried', async () => {
  const mock = await startMockUpstream({ chatFailFirst: 5, chatFailStatus: 400 })
  const gw = await serve(mock)
  try {
    const res = await fetch(`${gw.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(chatBody),
    })
    assert.equal(res.status, 502, 'gateway maps upstream 400 to 502')
    assert.equal(mock.chatCount(), 1, 'a validation rejection must not be retried')
  } finally {
    await gw.close()
    await mock.close()
  }
})
