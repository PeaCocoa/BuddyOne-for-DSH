// Login-expiry behaviour tests.
//
// Locks the three behaviours added after the "signed in but everything 401s"
// incident:
//  - concurrent ensureAuth calls share ONE refresh (single-flight), because
//    upstream rotates refresh tokens and parallel refreshes race each other;
//  - an explicit 4xx rejection clears the dead credential instead of keeping
//    a fake "signed in";
//  - a 5xx (or any non-rejection failure) keeps the credential on disk.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-authexp-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { ensureAuth, loadAuth, saveAuth, clearAuth } = await import('../lib/auth.js')

const config = loadConfig()

function saveExpiredAuth() {
  saveAuth(config.realm, {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    uid: 'uid-1',
    nickname: 'tester',
    expiresAt: Date.now() - 60_000, // already expired
  })
}

test.after(() => rmSync(workdir, { recursive: true, force: true }))

test('concurrent ensureAuth shares one refresh request', async () => {
  const mock = await startMockUpstream()
  process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
  try {
    saveExpiredAuth()
    const results = await Promise.all([
      ensureAuth(config),
      ensureAuth(config),
      ensureAuth(config),
      ensureAuth(config),
      ensureAuth(config),
    ])
    assert.equal(mock.refreshCount(), 1, 'exactly one refresh despite 5 concurrent callers')
    for (const r of results) {
      assert.equal(r?.accessToken, 'access-2', 'every caller sees the rotated token')
    }
    assert.equal(loadAuth(config.realm)?.refreshToken, 'refresh-2', 'rotated token persisted')
  } finally {
    clearAuth(config.realm)
    await mock.close()
  }
})

test('an explicit 4xx rejection clears the dead credential', async () => {
  const mock = await startMockUpstream({ refreshFailStatus: 400 })
  process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
  try {
    saveExpiredAuth()
    const auth = await ensureAuth(config)
    assert.equal(auth, undefined, 'ensureAuth reports signed out')
    assert.equal(loadAuth(config.realm), undefined, 'credential file removed')
    assert.ok(mock.refreshCount() >= 1)
  } finally {
    clearAuth(config.realm)
    await mock.close()
  }
})

test('a 5xx keeps the credential for the next tick', async () => {
  const mock = await startMockUpstream({ refreshFailStatus: 503 })
  process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
  try {
    saveExpiredAuth()
    const auth = await ensureAuth(config)
    assert.equal(auth?.accessToken, 'access-old', 'last-known credential returned')
    assert.equal(loadAuth(config.realm)?.refreshToken, 'refresh-old', 'credential kept on disk')
  } finally {
    clearAuth(config.realm)
    await mock.close()
  }
})

test('a network failure keeps the credential too', async () => {
  // Point the refresh endpoint at a port with nothing listening.
  process.env.WORKBUDDY_CHAT_BASE_CN = 'http://127.0.0.1:1'
  saveExpiredAuth()
  try {
    const auth = await ensureAuth(config)
    assert.equal(auth?.refreshToken, 'refresh-old', 'credential survives unreachable upstream')
    assert.equal(loadAuth(config.realm)?.refreshToken, 'refresh-old')
  } finally {
    clearAuth(config.realm)
    delete process.env.WORKBUDDY_CHAT_BASE_CN
  }
})
