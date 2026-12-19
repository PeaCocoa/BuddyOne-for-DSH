// End-to-end: a device login against the mock upstream, then the local
// OpenAI-compatible endpoint answering with the catalogue and a chat stream.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-bridge-go-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig, saveConfig } = await import('../lib/config.js')
const { createGateway } = await import('../lib/gateway.js')
const { ensureAuth, saveAuth } = await import('../lib/auth.js')
const { pollDeviceLogin, startDeviceLogin, prepareChatBody } = await import('../lib/upstream.js')
const { writeProviderBlock, spliceManagedBlock } = await import('../lib/patch.js')

const mock = await startMockUpstream({ pendingPolls: 1 })
process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
process.env.WORKBUDDY_BILLING_BASE_CN = mock.base

const config = loadConfig()
let gateway
let base
const models = []

test.after(async () => {
  await gateway?.close()
  await mock.close()
  rmSync(workdir, { recursive: true, force: true })
})

test('the device login hands out a state, then a token after the scan', async () => {
  const started = await startDeviceLogin(config)
  assert.equal(started.state, 'state-1')
  assert.match(started.authUrl, /^https:\/\//)

  const first = await pollDeviceLogin(config, started.state)
  assert.equal(first.status, 'pending')

  const second = await pollDeviceLogin(config, started.state)
  assert.equal(second.status, 'ok')
  assert.match(second.auth.accessToken, /^eyJ/)
  assert.equal(second.auth.uid, 'uid-1')
  assert.equal(second.auth.enterpriseId, 'ent-1')
  assert.equal(second.auth.nickname, '测试账号')
  assert.equal(second.auth.domain, 'copilot.tencent.com')
  assert.ok(second.auth.expiresAt > Date.now())

  saveAuth(config.realm, second.auth)
  const auth = await ensureAuth(config)
  assert.equal(auth.accessToken, second.auth.accessToken)
})

test('the endpoint refuses unauthenticated callers', async () => {
  gateway = createGateway({
    config,
    ensureAuth,
    getModels: () => models,
    startLogin: () => startDeviceLogin(config),
    pollLogin: (state) => pollDeviceLogin(config, state),
  })
  const port = await gateway.listen(0)
  base = `http://127.0.0.1:${port}`

  const anonymous = await fetch(`${base}/v1/models`)
  assert.equal(anonymous.status, 401)

  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).authenticated, true)
})

test('the login endpoints walk the state machine', async () => {
  const started = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiKey}` },
  })
  const payload = await started.json()
  assert.equal(payload.state, 'state-1')
  assert.match(payload.authUrl, /^https:\/\//)

  const pending = await (
    await fetch(`${base}/admin/login/poll?state=${payload.state}`, {
      headers: { authorization: `Bearer ${config.apiKey}` },
    })
  ).json()
  assert.equal(pending.status, 'pending')
})

test('the catalogue reaches /v1/models', async () => {
  const { fetchCatalog } = await import('../lib/upstream.js')
  const auth = await ensureAuth(config)
  const catalog = await fetchCatalog(config, auth)
  assert.equal(catalog.models.length, 2)
  assert.deepEqual(
    catalog.models.map((model) => model.id),
    ['model-a', 'model-b'],
  )
  assert.equal(catalog.models[0].supportsImages, true)
  // The catalogue must be read as the CLI client, not the app — the app UA
  // gets a roster with no `cli` agent and the picker ends up empty.
  const catalogCall = mock.requests.filter((entry) => entry.path === '/v3/config').at(-1)
  assert.match(catalogCall.headers['user-agent'], /^CLI\/\d+\.\d+\.\d+ CodeBuddy\//)
  models.push(...catalog.models)

  const response = await fetch(`${base}/v1/models`, {
    headers: { authorization: `Bearer ${config.apiKey}` },
  })
  const listed = await response.json()
  assert.equal(response.status, 200)
  assert.equal(listed.object, 'list')
  assert.deepEqual(listed.data.map((model) => model.id), ['model-a', 'model-b'])
})

test('a chat request streams back in the OpenAI shape', async () => {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'model-a',
      stream: true,
      messages: [
        { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.' },
        { role: 'user', content: '你好' },
      ],
    }),
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /"content":"你好"/)
  assert.match(text, /"credit":0\.51/)
  assert.match(text, /data: \[DONE\]/)

  const upstreamCall = mock.requests.filter((entry) => entry.path === '/v2/chat/completions').at(-1)
  // The gateway identifies the account from Bearer, not from X-User-Id. A chat
  // request without Authorization gets 401 even though catalog/credits (which
  // do send it) succeed — the exact "test ok, sending message 401" bug.
  assert.match(upstreamCall.headers['authorization'], /^Bearer \S+/)
  assert.equal(upstreamCall.headers['x-user-id'], 'uid-1')
  assert.equal(upstreamCall.headers['x-enterprise-id'], 'ent-1')
  assert.match(upstreamCall.headers['user-agent'], /^WorkBuddy\/\d+\.\d+\.\d+ /)
  // The product name must not reach the CN gateway, but the user's own words
  // must arrive untouched.
  const body = upstreamCall.body
  assert.doesNotMatch(JSON.stringify(body.messages[0]), /DeepSeek Harness/)
  assert.equal(body.messages[1].content, '你好')
})

test('a non-streaming request is folded into one completion', async () => {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const completion = await response.json()
  assert.equal(response.status, 200)
  assert.equal(completion.object, 'chat.completion')
  assert.equal(completion.choices[0].message.content, '你好，世界')
  assert.equal(completion.choices[0].finish_reason, 'stop')
  assert.equal(completion.usage.total_tokens, 16)
})

test('the wire normalisation drops the rejected "off" effort', () => {
  const prepared = prepareChatBody(
    {
      messages: [{ role: 'developer', content: 'x' }],
      reasoning_effort: 'off',
      tool_choice: { type: 'function', function: { name: 'lookup' } },
    },
    { realm: 'cn' },
  )
  assert.equal(prepared.reasoning_effort, undefined)
  assert.equal(prepared.messages[0].role, 'system')
  assert.equal(prepared.tool_choice, 'lookup')
})

test('the provider row lands in the profile patch, inside a managed block', () => {
  const models = [{ id: 'model-a', name: 'Model A', input: ['text'], contextWindow: 128000, maxTokens: 8000 }]
  const status = writeProviderBlock({ ...config, port: 37321 }, models)
  assert.equal(status.state, 'written')
  const patch = readFileSync(join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /# >>> generated by dsh-workbuddy-bridge-go/)
  assert.match(patch, /baseURL: "http:\/\/127\.0\.0\.1:37321\/v1"/)
  assert.match(patch, /- id: "model-a"/)

  // A second write replaces the block instead of appending a second one.
  const again = writeProviderBlock({ ...config, port: 37321 }, models)
  if (again.state !== 'in-sync') {
    const now = readFileSync(join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
    console.error('DEBUG first:', JSON.stringify(patch))
    console.error('DEBUG now :', JSON.stringify(now))
  }
  assert.equal(again.state, 'in-sync')

  // An ambiguous file is refused rather than guessed at.
  const ambiguous = spliceManagedBlock('# >>> generated by dsh-workbuddy-bridge-go — do not edit this block\n', 'x')
  assert.ok(ambiguous.error)
})

test('an existing llm-pi-ai row keeps the user\'s own providers', () => {
  const existing = [
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    '      deepseek:',
    '        apiKeyEnv: DEEPSEEK_API_KEY',
    '        api: openai-completions',
    '        baseURL: "https://api.deepseek.com/v1"',
    '        models:',
    '          - id: deepseek-chat',
    '            name: DeepSeek Chat',
    '            input:',
    '              - text',
    '            contextWindow: 128000',
    '            maxTokens: 8000',
    '',
  ].join('\n')
  const merged = spliceManagedBlock(existing, [
    '      # >>> generated by dsh-workbuddy-bridge-go — do not edit this block',
    '      workbuddy:',
    '        displayName: "WorkBuddy 国内版 (预积分计费)"',
    '        apiKeyEnv: WORKBUDDY_PROXY_KEY',
    '        api: openai-completions',
    '        baseURL: "http://127.0.0.1:37321/v1"',
    '        models:',
    '          - id: "model-a"',
    '            name: "Model A"',
    '            input:',
    '              - text',
    '            contextWindow: 128000',
    '            maxTokens: 8000',
    '      # <<< generated by dsh-workbuddy-bridge-go',
  ])
  assert.ok(!merged.error)
  // The user's provider survives, and the bridge's provider sits beside it.
  assert.match(merged.text, /deepseek:/)
  assert.match(merged.text, /DEEPSEEK_API_KEY/)
  assert.match(merged.text, /workbuddy:/)
  // Only one llm-pi-ai row: the bridge never adds a second one.
  assert.equal(merged.text.match(/^- id: llm-pi-ai$/gm).length, 1)
})

test('a profile without an llm-pi-ai row gets one', () => {
  const merged = spliceManagedBlock('- id: other\n  name: "./x.js"\n', [
    '      # >>> generated by dsh-workbuddy-bridge-go — do not edit this block',
    '      workbuddy:',
    '        baseURL: "http://127.0.0.1:37321/v1"',
    '      # <<< generated by dsh-workbuddy-bridge-go',
  ])
  assert.ok(!merged.error)
  assert.match(merged.text, /^- id: llm-pi-ai$/m)
  assert.match(merged.text, /providers:/)
  assert.match(merged.text, /workbuddy:/)
})

test('credits read the nested account structure and sum the packages', async () => {
  const { fetchCredits } = await import('../lib/upstream.js')
  const auth = await ensureAuth(config)
  // The mock token carries enterpriseId, so enterprise quota is used.
  const enterprise = await fetchCredits(config, auth)
  assert.equal(enterprise.total, 3766) // limit 5000 - used 1234

  // A personal account (no enterpriseId) uses the paged resource endpoint.
  const personal = await fetchCredits(config, { ...auth, enterpriseId: undefined })
  assert.equal(personal.total, 2767) // 2000 (monthly) + 767 (bonus)
  assert.equal(personal.accounts, 2)

  const call = mock.requests.filter((r) => r.path === '/v2/billing/meter/get-user-resource').at(-1)
  assert.equal(call.method, 'POST')
  assert.equal(call.body.ProductCode, 'p_tcaca')
  assert.deepEqual(call.body.Status, [0, 3])
})

test('parseCatalog accepts both top-level and nested agent rosters', async () => {
  const { parseCatalog } = await import('../lib/upstream.js')
  const doc = {
    models: [
      { id: 'm1', name: 'M1', maxInputTokens: 1000, maxOutputTokens: 100 },
    ],
    // nested form from the gateway's config response
    agent: { agents: [{ name: 'cli', models: ['m1'] }] },
  }
  const nested = parseCatalog(doc)
  assert.deepEqual(nested.map((m) => m.id), ['m1'])
  const top = parseCatalog({ ...doc, agents: [{ name: 'cli', models: ['m1'] }] })
  assert.deepEqual(top.map((m) => m.id), ['m1'])
})
