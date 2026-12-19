// Composer capsule contract: a plugin may expose at most TWO composer capsules,
// and DSH-Go decides each capsule's `ready` state purely from whether an
// on(id) handler is registered. This plugin shows the credits + check-in
// capsules ONLY while signed in (they are useless before login, whose entry
// lives in the panel). The two are registered together on sign-in and removed
// together on sign-out/dispose, so at most two are ever live.
//
// These are cheap static regressions — the real gateway needs a live upstream.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
const actions = pkg.dshGo?.contributes?.['composer.actions'] ?? []

test('manifest declares exactly the two signed-in capsules, no static effect', () => {
  assert.equal(actions.length, 2, 'DSH hard-caps composer.actions at 2; a third is ignored')
  const ids = actions.map((a) => a.id).sort()
  assert.deepEqual(ids, ['wb-checkin', 'wb-credits'])
  for (const a of actions) {
    assert.equal(a.effect, undefined, `${a.id}: a static effect would pin the capsule visible`)
  }
})

test('composer action labels fit the 10-character capsule limit (no clipping)', () => {
  for (const a of actions) {
    for (const loc of ['zh', 'en']) {
      assert.ok(a.label[loc].length <= 10, `${a.id}/${loc} "${a.label[loc]}" exceeds 10 chars — DSH clips it`)
    }
  }
})

test('both capsules are driven by live handlers registered on sign-in', () => {
  assert.match(indexSrc, /service\.on\('wb-credits', creditsHandler\)/, 'credits capsule uses a live handler')
  assert.match(indexSrc, /service\.on\('wb-checkin', checkinHandler\)/, 'check-in capsule uses a live handler')
  assert.match(indexSrc, /syncCapsules\(Boolean\(currentIdentity\(\)\)\)/, 'initial state follows the credential')
  assert.match(indexSrc, /syncCapsules\(signedIn\)/, 'panel tick follows sign-in transitions')
  assert.match(indexSrc, /syncCapsules\(false\)/, 'capsules removed on sign-out and dispose')
  assert.match(indexSrc, /unregisterCapsules\(\)/, 'handlers are actually unregistered')
})

test('the panel always keeps a sign-in entry independent of the capsules', () => {
  assert.match(indexSrc, /button\(label\('扫码登录', 'Sign in'\), 'login'\)/, 'panel sign-in button must remain')
})
