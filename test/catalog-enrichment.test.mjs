// End-to-end: upstream catalog rows (credits / tags / reasoning) are parsed,
// merged with the console promo badges, and rendered into the provider block
// with DS shorthand, price/badge labels and reasoningEfforts.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startMockUpstream } from './mock-upstream.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'wb-catalog-'))
process.env.DSH_HOME = join(workdir, 'dsh')
process.env.WORKBUDDY_BRIDGE_GO_HOME = join(workdir, 'state')

const { loadConfig } = await import('../lib/config.js')
const { fetchCatalog } = await import('../lib/upstream.js')
const { renderProviderBlock, providerProfile } = await import('../lib/patch.js')

const config = loadConfig()
const auth = { accessToken: 'tok', uid: 'u', domain: 'www.codebuddy.cn' }

test.after(() => rmSync(workdir, { recursive: true, force: true }))

test('catalog rows + console badges become styled names and reasoning maps', async () => {
  const catalogRows = [
    { id: 'model-a', name: 'DeepSeek-V3.2', maxInputTokens: 65536, maxOutputTokens: 8192,
      credits: 'x0.03', tags: ['badge:限时免费:#0f0'],
      reasoning: { supportedEfforts: ['low', 'medium', 'high'], canDisableThinking: true } },
    { id: 'model-b', name: 'DeepSeek-R1', maxInputTokens: 65536, maxOutputTokens: 8192,
      credits: 'x0.00', reasoning: { supportedEfforts: [], canDisableThinking: false } },
  ]
  const consoleModels = [
    { id: 'model-a', tags: ['badge:夜间折扣:#f00'] },
  ]
  const mock = await startMockUpstream({ catalogRows, consoleModels })
  process.env.WORKBUDDY_CHAT_BASE_CN = mock.base
  try {
    const { models } = await fetchCatalog(config, auth)
    const a = models.find((m) => m.id === 'model-a')
    const b = models.find((m) => m.id === 'model-b')
    assert.equal(a.credits, 'x0.03')
    assert.deepEqual(a.badges, ['免', '夜']) // inline 免 + console 夜, ordered
    assert.deepEqual(a.supportedEfforts, ['low', 'medium', 'high'])

    const yaml = renderProviderBlock(config, models).join('\n')
    assert.match(yaml, /name: "DS-V3\.2 ×0\.03【免】【夜】"/)
    assert.match(yaml, /reasoningEfforts:/)
    assert.match(yaml, /off:\s*$/m) // YAML null for off
    assert.match(yaml, /high: "high"/)
    assert.match(yaml, /name: "DS-R1 【免】"/)
    assert.match(yaml, /reasoningEfforts: false/)

    const profile = providerProfile(config, models)
    const pa = profile.models.find((m) => m.id === 'model-a')
    assert.equal(pa.name, 'DS-V3.2 ×0.03【免】【夜】')
    assert.deepEqual(pa.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
    const pb = profile.models.find((m) => m.id === 'model-b')
    assert.equal(pb.reasoningEfforts, false)
  } finally {
    await mock.close()
    delete process.env.WORKBUDDY_CHAT_BASE_CN
  }
})
