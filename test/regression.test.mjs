// Regression: a successful scan must land a credential on disk through the
// gateway background poll — in every host, not just the DSH plugin. This is the
// bug that made the web login page say "signed in" while /health stayed false.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const workdir = mkdtempSync(join(tmpdir(), 'wb-regression-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { authPath } = await import('../lib/config.js')
const { createGateway } = await import('../lib/gateway.js')
const { loadAuth } = await import('../lib/auth.js')

test.after(() => rmSync(workdir, { recursive: true, force: true }))

test('gateway background poll persists the token via onAuthenticated', async () => {
  const config = loadConfig()
  let saved = 0
  const auth = {
    accessToken: 'token-from-scan',
    refreshToken: 'refresh',
    expiresAt: Date.now() + 3_600_000,
    uid: 'u-1',
    nickname: '扫码用户',
  }
  const gateway = createGateway({
    config,
    ensureAuth: async () => loadAuth(config.realm),
    getModels: () => [],
    startLogin: async () => ({ state: 'st-1', authUrl: 'https://example.invalid/qr' }),
    pollLogin: async () => ({ status: 'ok', auth }),
    onAuthenticated: (a) => { saved += 1; return a },
  })
  const port = await gateway.listen(0)
  try {
    const base = `http://127.0.0.1:${port}`
    const h = { authorization: `Bearer ${config.apiKey}` }
    // Trigger a login; the background poll fires after 2s.
    const started = await (await fetch(`${base}/admin/login`, { method: 'POST', headers: h })).json()
    assert.equal(started.state, 'st-1')
    await new Promise((r) => setTimeout(r, 2600))
    const status = await (await fetch(`${base}/admin/login/status?state=st-1`, { headers: h })).json()
    assert.equal(status.status, 'ok')
    assert.equal(status.account.uid, 'u-1')
    assert.equal(saved, 1, 'onAuthenticated must be called exactly once')
  } finally {
    await gateway.close()
  }
})

test('auth file does not exist until a credential is actually saved', () => {
  const config = loadConfig()
  assert.equal(existsSync(authPath(config.realm)), false)
})
