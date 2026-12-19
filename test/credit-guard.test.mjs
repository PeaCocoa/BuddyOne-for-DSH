// Credit guard tests: the money-safety policy must be exact.
//  - warn at 70% used OR <=100 remaining
//  - block at 98% used OR <=20 remaining
//  - OR semantics, fail-open when disabled / no data / no quota.

import assert from 'node:assert/strict'
import test from 'node:test'

import { evaluateGuard, guardBadge } from '../lib/guard.js'

const GUARD = { enabled: true, warnRatio: 0.7, warnCredits: 100, blockRatio: 0.98, blockCredits: 20 }

test('healthy balance: no warn, no block', () => {
  const g = evaluateGuard(GUARD, { total: 500, limit: 1000 })
  assert.equal(g.warn, false)
  assert.equal(g.blocked, false)
  assert.equal(g.usage, 0.5)
})

test('70% used triggers warn but not block', () => {
  const g = evaluateGuard(GUARD, { total: 300, limit: 1000 })
  assert.equal(g.warn, true)
  assert.equal(g.blocked, false)
  assert.equal(Math.round(g.usage * 100), 70)
})

test('absolute remaining <=100 warns even when usage ratio is low', () => {
  // Unknown quota: only the absolute threshold can fire.
  const g = evaluateGuard(GUARD, { total: 100 })
  assert.equal(g.usage, undefined)
  assert.equal(g.warn, true)
  assert.equal(g.blocked, false)
  const justAbove = evaluateGuard(GUARD, { total: 101 })
  assert.equal(justAbove.warn, false)
})

test('98% used and <=20 remaining block; 19 blocks via absolute too', () => {
  assert.equal(evaluateGuard(GUARD, { total: 20, limit: 1000 }).blocked, true)
  assert.equal(evaluateGuard(GUARD, { total: 19 }).blocked, true)
  assert.equal(evaluateGuard(GUARD, { total: 21 }).blocked, false)
})

test('block implies warn; reason is human-readable Chinese', () => {
  const g = evaluateGuard(GUARD, { total: 15, limit: 1000 })
  assert.equal(g.blocked, true)
  assert.equal(g.warn, true)
  assert.match(g.reason, /积分守护/)
  assert.match(g.reason, /未发送/)
})

test('guard disabled or missing data fails open', () => {
  assert.equal(evaluateGuard({ ...GUARD, enabled: false }, { total: 1, limit: 1000 }).blocked, false)
  assert.equal(evaluateGuard(GUARD, undefined).blocked, false)
  assert.equal(evaluateGuard(undefined, { total: 1, limit: 1000 }).blocked, false)
})

test('zero thresholds disable only that check', () => {
  // warn checks off: even at 95% used, no warn; block still active at <=20.
  const noWarn = evaluateGuard({ ...GUARD, warnRatio: 0, warnCredits: 0 }, { total: 10, limit: 1000 })
  assert.equal(noWarn.warn, true) // blocked implies warn
  assert.equal(noWarn.blocked, true) // block check still active
  const healthy = evaluateGuard({ ...GUARD, warnRatio: 0, warnCredits: 0 }, { total: 500, limit: 1000 })
  assert.equal(healthy.warn, false) // 50% used, warn disabled
  assert.equal(healthy.blocked, false)
})

test('guardBadge gives a compact label or empty when all clear', () => {
  assert.equal(guardBadge(GUARD, { total: 500, limit: 1000 }), '')
  assert.match(guardBadge(GUARD, { total: 90, limit: 1000 }), /积分预警/)
  assert.match(guardBadge(GUARD, { total: 10, limit: 1000 }), /积分拦截/)
})
