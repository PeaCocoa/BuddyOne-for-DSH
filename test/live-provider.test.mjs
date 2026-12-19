// Regression: llm-pi-ai mounts dormant. Its provider routes come from the
// `llm-pi-ai` settings section (what the web Models page edits), not from a
// cordis.patch.yml file alone. Writing only the patch file leaves the composer
// picker empty even though the panel shows a full catalogue — the
// "面板16个、选择器没有" symptom. This test checks that the live registration
// builds the exact settings mutation llm-pi-ai's schema expects.

import assert from 'node:assert/strict'
import test from 'node:test'

const { providerProfile, registerLiveProvider } = await import('../lib/patch.js')

const MODELS = [
  { id: 'model-a', name: 'Model A', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192 },
  { id: 'model-b', name: 'Model B', input: ['text'], contextWindow: 64000, maxTokens: 4096 },
]
const CONFIG = { port: 37321, realm: 'cn' }

function mockSettings() {
  const calls = []
  return {
    calls,
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: {} } }],
    mutate: async (ns, ops) => { calls.push({ ns, ops }) },
  }
}

test('providerProfile matches the llm-pi-ai provider schema', () => {
  const profile = providerProfile(CONFIG, MODELS)
  assert.equal(profile.api, 'openai-completions')
  assert.equal(profile.apiKeyEnv, 'WORKBUDDY_PROXY_KEY')
  assert.equal(profile.baseURL, 'http://127.0.0.1:37321/v1')
  assert.ok(profile.displayName.length > 0)
  assert.equal(profile.models.length, 2)
  for (const m of profile.models) {
    assert.ok(Number.isInteger(m.contextWindow) && m.contextWindow >= 1)
    assert.ok(Number.isInteger(m.maxTokens) && m.maxTokens >= 1)
    assert.ok(Array.isArray(m.input) && m.input.length >= 1)
    for (const modality of m.input) assert.ok(['text', 'image'].includes(modality))
  }
})

test('providerProfile clamps bad budgets so schemastery min(1) never rejects the route', () => {
  const profile = providerProfile(CONFIG, [{ id: 'm', contextWindow: 0, maxTokens: -5, input: [] }])
  assert.ok(profile.models[0].contextWindow >= 1)
  assert.ok(profile.models[0].maxTokens >= 1)
  assert.deepEqual(profile.models[0].input, ['text'])
})

test('registerLiveProvider writes providers.workbuddy into the llm-pi-ai section', async () => {
  const settings = mockSettings()
  const result = await registerLiveProvider(settings, CONFIG, MODELS)
  assert.equal(result, 'live')
  assert.equal(settings.calls.length, 1)
  const call = settings.calls[0]
  assert.equal(call.ns, 'llm-pi-ai')
  const op = call.ops[0]
  assert.equal(op.op, 'set')
  assert.deepEqual(op.path, ['providers', 'workbuddy'])
  assert.equal(op.value.baseURL, 'http://127.0.0.1:37321/v1')
  assert.equal(op.value.models.length, 2)
})

test('registerLiveProvider honors the exact ns reported by describe()', async () => {
  const settings = mockSettings()
  settings.describe = () => [{ ns: 'llm-pi-ai@1', value: {} }]
  await registerLiveProvider(settings, CONFIG, MODELS)
  assert.equal(settings.calls[0].ns, 'llm-pi-ai@1')
})

test('registerLiveProvider is a no-op with no settings or no models', async () => {
  assert.equal(await registerLiveProvider(undefined, CONFIG, MODELS), 'no-settings')
  const settings = mockSettings()
  assert.equal(await registerLiveProvider(settings, CONFIG, []), 'no-settings')
  assert.equal(settings.calls.length, 0)
})

test('registerLiveProvider reports failures without throwing', async () => {
  const settings = mockSettings()
  settings.mutate = async () => { throw new Error('boom') }
  const result = await registerLiveProvider(settings, CONFIG, MODELS)
  assert.match(result, /^failed:/)
})

test('plugin declares settings inject so ctx.settings is readable', async () => {
  // Cordis throws `cannot get property "settings" without inject` when a plugin
  // reads ctx.settings without declaring it. That error is what surfaced in the
  // panel. The declaration must stay in place for registerLiveProvider to run.
  const mod = await import('../lib/index.js')
  assert.ok(
    Array.isArray(mod.inject) && mod.inject.includes('settings'),
    'index.js must export inject = [... "settings" ...]',
  )
})

test('channelConfigText carries endpoint and key for the copy button', async () => {
  const { channelConfigText } = await import('../lib/views.js')
  const text = channelConfigText('http://127.0.0.1:37321/v1', 'SECRET-KEY-123', 'zh')
  assert.match(text, /协议: OpenAI/)
  assert.match(text, /Base URL: http:\/\/127\.0\.0\.1:37321\/v1/)
  assert.match(text, /API Key: SECRET-KEY-123/)
  assert.match(text, /获取模型/)
  // Endpoint must end at /v1 — DSH appends /chat/completions itself.
  assert.ok(!/\/chat\/completions/.test(text))
})
