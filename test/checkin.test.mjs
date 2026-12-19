// Buddy 加油站 (daily check-in) tests.
//
// The claim is two idempotent POSTs on the billing namespace. These tests lock:
//  - the double-level data.data unwrapping (reports disagree on nesting),
//  - the Bearer/X-User-Id wire format reusing the credits credentials,
//  - idempotent "already claimed" (code 10001) is NOT an error,
//  - real errors are surfaced with their code,
//  - the composer capsule is declared in the manifest.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-checkin-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { fetchCheckinStatus, dailyCheckin } = await import('../lib/upstream.js')

const config = loadConfig()
const auth = {
  accessToken: 'test-access-token',
  uid: 'uid-1',
  enterpriseId: 'ent-1',
  domain: 'www.codebuddy.cn',
}

test.after(() => rmSync(workdir, { recursive: true, force: true }))

test('fetchCheckinStatus unwraps data.data and maps the campaign state', async () => {
  const mock = await startMockUpstream()
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  try {
    const status = await fetchCheckinStatus(config, auth)
    assert.equal(status.active, true)
    assert.equal(status.todayCheckedIn, false)
    assert.equal(status.streakDays, 6)
    assert.equal(status.dailyCredit, 100)
    assert.equal(status.todayCredit, 100)
    assert.equal(status.activityName, 'Buddy加油站')
    // wire format reuses the credits auth headers
    const call = mock.requests.find((r) => r.path === '/v2/billing/meter/checkin-activity-status')
    assert.equal(call.headers.authorization, 'Bearer test-access-token')
    assert.equal(call.headers['x-user-id'], 'uid-1')
  } finally {
    await mock.close()
  }
})

test('fetchCheckinStatus tolerates a flat (single-level) response', async () => {
  const mock = await startMockUpstream({ checkinStatus: { today_checked_in: true, streak_days: 7 } })
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  try {
    const status = await fetchCheckinStatus(config, auth)
    assert.equal(status.todayCheckedIn, true)
    assert.equal(status.streakDays, 7)
  } finally {
    await mock.close()
  }
})

test('dailyCheckin reports a fresh claim with its credit', async () => {
  const mock = await startMockUpstream({ checkinClaimCode: 0 })
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  try {
    const result = await dailyCheckin(config, auth)
    assert.equal(result.action, 'claimed')
    assert.equal(result.credit, 100)
    assert.equal(result.streakDays, 7)
    assert.equal(mock.checkinClaimCount(), 1)
  } finally {
    await mock.close()
  }
})

test('dailyCheckin treats code 10001 (already today) as skip, not error', async () => {
  const mock = await startMockUpstream({ checkinClaimCode: 10001 })
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  try {
    const result = await dailyCheckin(config, auth)
    assert.equal(result.action, 'skip')
  } finally {
    await mock.close()
  }
})

test('dailyCheckin surfaces a real upstream failure', async () => {
  const mock = await startMockUpstream({ checkinClaimCode: 50001 })
  process.env.WORKBUDDY_BILLING_BASE_CN = mock.base
  try {
    await assert.rejects(() => dailyCheckin(config, auth), /checkin failed:.*50001/)
  } finally {
    await mock.close()
  }
})

test('the manifest declares a WB check-in composer capsule', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const actions = pkg.dshGo?.contributes?.['composer.actions'] ?? []
  const capsule = actions.find((a) => a.id === 'wb-checkin')
  assert.ok(capsule, 'wb-checkin capsule must be declared')
  assert.ok(capsule.label.zh.length <= 10, 'capsule label must fit the 10-char limit')
})
