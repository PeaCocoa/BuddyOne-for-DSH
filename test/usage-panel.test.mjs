// Contract for the dedicated Usage panel: the manifest declares a second
// panel, the main panel no longer duplicates credits/check-in detail, and the
// usage panel exposes recent spend + per-model averages plus its own actions.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

const panels = pkg.dshGo?.contributes?.panels ?? []

test('manifest declares two panels: BuddyOne and Usage', () => {
  const ids = panels.map((p) => p.id).sort()
  assert.deepEqual(ids, ['usage', 'workbuddy'])
  const usage = panels.find((p) => p.id === 'usage')
  assert.equal(usage.title.zh, '用量')
  assert.ok(Array.isArray(usage.placement) && usage.placement.length > 0)
})

test('main panel is slimmed: no inline credit/check-in rows or check-in button', () => {
  const panelView = indexSrc.slice(indexSrc.indexOf('const panelView'), indexSrc.indexOf('// Usage panel:'))
  assert.ok(!/label\('剩余积分'/.test(panelView), 'credits moved out of main panel')
  assert.ok(!/label\('连续签到'/.test(panelView), 'streak moved out of main panel')
  assert.ok(!/button\(label\('签到领积分'/.test(panelView), 'check-in button moved out of main panel')
  assert.match(panelView, /button\(label\('扫码登录', 'Sign in'\), 'login'\)/, 'sign-in entry stays on main panel')
})

test('usage panel renders credits, per-model averages and recent chats', () => {
  const view = indexSrc.slice(indexSrc.indexOf('const usagePanelView'), indexSrc.indexOf('service.panel(\'workbuddy\''))
  assert.match(view, /label\('剩余积分'/, 'balance shown on usage panel')
  assert.match(view, /label\('连续签到'/, 'streak shown on usage panel')
  assert.match(view, /aggregateByModel\(ledger\.records\)/, 'per-model aggregation wired')
  assert.match(view, /creditsPerMillion/, 'per-million-token figure rendered')
  assert.match(view, /recentUsage\(ledger\.records/, 'recent chat list wired')
})

test('usage panel registers its own checkin + refresh actions', () => {
  assert.match(indexSrc, /service\.panel\('usage'/, 'usage panel registered')
  const usagePanel = indexSrc.slice(indexSrc.indexOf("service.panel('usage'"), indexSrc.indexOf('// A capsule is'))
  assert.match(usagePanel, /checkin: async/, 'check-in action on usage panel')
  assert.match(usagePanel, /'refresh-usage': async/, 'refresh action on usage panel')
  assert.match(usagePanel, /type: 'refresh', id: 'usage'/, 'refresh targets the usage panel')
})

test('gateway wires the usage tracker into chat flow', () => {
  const gw = readFileSync(new URL('../lib/gateway.js', import.meta.url), 'utf8')
  assert.match(gw, /usageTracker\.begin\(/, 'begin called before request')
  assert.match(gw, /usageTracker\.finish\(/, 'finish called after completion')
  assert.match(gw, /usageTracker\.abort\(/, 'abort called on upstream failure')
  assert.match(gw, /frame\.usage && typeof frame\.usage === 'object'/, 'usage frame captured in streaming path')
})
