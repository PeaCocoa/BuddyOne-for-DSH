// Browser Client UI data plane: the original DSH Web/Desktop renders a Client
// half in the browser which cannot hold the shared API key. The gateway must
// expose a key-free snapshot and an action dispatcher, gated by loopback host
// + browser origin, with CORS so the panel can read them.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const workdir = mkdtempSync(join(tmpdir(), 'wb-ui-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { createGateway } = await import('../lib/gateway.js')
const config = loadConfig()

const SNAPSHOT = {
  plugin: 'dsh-workbuddy-bridge-go',
  endpoint: 'http://127.0.0.1:37321/v1',
  signedIn: true,
  account: 'tester',
  models: 16,
  credits: 500,
  usage: { totalRequests: 3, byModel: [], recent: [] },
}
const actions = []
let gateway
let base

test.after(async () => {
  await gateway?.close()
  rmSync(workdir, { recursive: true, force: true })
})

test('gateway starts with UI callbacks', async () => {
  gateway = createGateway({
    config,
    ensureAuth: async () => null,
    getModels: () => [],
    getUiSnapshot: () => SNAPSHOT,
    uiAction: async (action, input) => {
      actions.push({ action, input })
      if (action === 'copy-key') return { text: config.apiKey }
      if (action === 'boom') throw new Error('kaboom')
      return { ok: true }
    },
  })
  const port = await gateway.listen(0)
  base = `http://127.0.0.1:${port}`
})

test('/ui/snapshot is key-free and returns the snapshot', async () => {
  const res = await fetch(`${base}/ui/snapshot`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.account, 'tester')
  assert.equal(body.models, 16)
  assert.equal(JSON.stringify(body).includes(config.apiKey), false, 'snapshot must never leak the API key')
})

test('/ui/snapshot echoes CORS origin (loopback web)', async () => {
  const res = await fetch(`${base}/ui/snapshot`, { headers: { origin: 'http://localhost:3080' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:3080')
})

test('Electron file:// (origin null) is allowed', async () => {
  const res = await fetch(`${base}/ui/snapshot`, { headers: { origin: 'null' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('access-control-allow-origin'), 'null')
})

test('a cross-site origin is rejected', async () => {
  const res = await fetch(`${base}/ui/snapshot`, { headers: { origin: 'https://evil.example' } })
  assert.equal(res.status, 403)
})

test('OPTIONS preflight returns 204 with CORS', async () => {
  const res = await fetch(`${base}/ui/snapshot`, {
    method: 'OPTIONS',
    headers: { origin: 'http://127.0.0.1:3080' },
  })
  assert.equal(res.status, 204)
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3080')
})

test('/ui/action dispatches actions and reports errors without throwing', async () => {
  const ok = await fetch(`${base}/ui/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'checkin' }),
  })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).ok, true)

  const keyRes = await fetch(`${base}/ui/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'copy-key' }),
  })
  assert.equal((await keyRes.json()).text, config.apiKey)

  const boom = await fetch(`${base}/ui/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'boom' }),
  })
  const boomBody = await boom.json()
  assert.equal(boomBody.ok, false)
  assert.match(boomBody.error, /kaboom/)
})
