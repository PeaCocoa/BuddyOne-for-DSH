// Client half contract: the browser module must register a side-effect-free
// factory under the package name, inject only the static 'slots' array, never
// require a Harness Client package, style with --dsw-alias-* tokens only, and
// mount the sidebar entry + keyed main page through ctx.slots.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function loadClient() {
  let captured
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (def) => { captured = def } },
      localStorage: null,
      open: () => {},
    },
    navigator: { language: 'zh-CN' },
    Date,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
  }
  vm.runInNewContext(src, sandbox)
  return { def: captured, React: fakeReact }
}

test('registers a factory whose id equals the package name', () => {
  const { def } = loadClient()
  assert.ok(def, 'load() was called')
  assert.equal(def.id, pkg.name)
  assert.equal(typeof def.factory, 'function')
})

test('factory only requires react, never a Harness Client package', () => {
  const required = []
  const { def } = loadClient()
  def.factory((name) => { required.push(name); return { createElement: () => null } })
  assert.deepEqual([...required], ['react'])
  // Check actual require calls, not prose in comments.
  assert.ok(!/require\(\s*['"][^'"]*dsh-client/.test(src), 'source must not require any dsh-client package')
})

test('factory returns inject:[slots] and an apply that registers two slots', () => {
  const { def, React } = loadClient()
  const plugin = def.factory(() => React)
  assert.ok(Array.isArray(plugin.inject))
  assert.deepEqual([...plugin.inject], ['slots'])
  const registered = []
  const injected = []
  const ctx = {
    slots: {
      inject: (name, fn) => { injected.push(name); if (typeof fn === 'function') fn() },
      register: (meta, component) => registered.push({ meta, component }),
    },
  }
  plugin.apply(ctx)
  assert.deepEqual(injected.sort(), ['main', 'sidebar.panellist'])
  const main = registered.find((r) => r.meta.name === 'main')
  const entry = registered.find((r) => r.meta.name === 'sidebar.panellist')
  assert.ok(main, 'main page registered')
  assert.ok(entry, 'sidebar entry registered')
  assert.equal(main.meta.key, pkg.name, 'page key must equal entry id')
  assert.equal(entry.meta.id, pkg.name, 'entry id must equal package name')
})

test('manifest declares dsh.client with a static inject array and ./client export', () => {
  assert.equal(pkg.exports['./client'], './client.js')
  const client = pkg.dsh?.client
  assert.ok(client, 'dsh.client present')
  assert.equal(client.platform, 'web')
  assert.equal(client.immediately, true)
  assert.ok(Array.isArray(client.inject), 'inject must be a static array')
})

test('styles use only theme tokens, no literal hex colors in layout', () => {
  assert.match(src, /--dsw-alias-/)
  // Only a single illustrative fallback colour is allowed; layout uses tokens.
  const hex = src.match(/#[0-9a-fA-F]{3,8}\b/g) || []
  assert.ok(hex.length <= 1, 'no scattered literal colours — use --dsw-alias-* tokens')
})

test('the panel reads the key-free snapshot and dispatches actions', () => {
  assert.match(src, /\/ui\/snapshot/)
  assert.match(src, /\/ui\/action/)
  assert.ok(!/config\.apiKey/.test(src), 'client must not reference the API key')
})

test('no iframe and no document.body appends', () => {
  assert.ok(!/iframe/i.test(src), 'no iframe-hosted page')
  assert.ok(!/document\.body/.test(src), 'no second app on body')
})
