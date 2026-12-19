import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsageTracker, aggregateByModel, recentUsage, loadUsage, saveUsage } from '../lib/usage.js'
const { prepareChatBody } = await import('../lib/upstream.js')

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'wb-usage-'))
  return join(dir, 'usage.json')
}

const usageFrame = (p, c) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c })

test('single request records the balance delta', async () => {
  const file = tempFile()
  let balance = 1000
  const tracker = createUsageTracker({
    file,
    readBalance: async () => balance,
    now: () => 1700000000000,
  })
  const handle = await tracker.begin('model-a')
  balance = 998.5 // upstream billed 1.5 credits during the request
  const rec = await tracker.finish(handle, { model: 'model-a', usage: usageFrame(100, 50) })

  assert.equal(rec.creditsUsed, 1.5)
  assert.equal(rec.creditsBefore, 1000)
  assert.equal(rec.creditsAfter, 998.5)
  assert.equal(rec.totalTokens, 150)
  assert.equal(rec.concurrent, false)
  const persisted = loadUsage(file)
  assert.equal(persisted.records.length, 1)
  assert.equal(persisted.records[0].creditsUsed, 1.5)
})

test('failed balance read keeps token counts but omits credit delta', async () => {
  const file = tempFile()
  const tracker = createUsageTracker({ file, readBalance: async () => { throw new Error('billing down') } })
  const handle = await tracker.begin('model-b')
  const rec = await tracker.finish(handle, { model: 'model-b', usage: usageFrame(200, 20) })
  assert.equal(rec.totalTokens, 220)
  assert.equal(rec.creditsUsed, undefined)
})

test('concurrent requests in a window suppress the credit delta', async () => {
  const file = tempFile()
  let balance = 1000
  const tracker = createUsageTracker({ file, readBalance: async () => balance })
  const h1 = await tracker.begin('model-a')
  const h2 = await tracker.begin('model-b') // joins the window -> tainted
  balance = 995
  await tracker.finish(h2, { model: 'model-b', usage: usageFrame(10, 10) }) // not sole; active still >0
  await tracker.finish(h1, { model: 'model-a', usage: usageFrame(10, 10) }) // last one, but tainted
  const records = loadUsage(file).records
  // The tainted window is not credited to either request; at most token-only
  // bookkeeping, never a fabricated per-request delta.
  for (const r of records) assert.equal(r.creditsUsed, undefined)
})

test('sequential windows each record their own delta', async () => {
  const file = tempFile()
  let balance = 1000
  const tracker = createUsageTracker({ file, readBalance: async () => balance })
  let h = await tracker.begin('m1')
  balance -= 2
  await tracker.finish(h, { model: 'm1', usage: usageFrame(100, 0) })
  h = await tracker.begin('m2')
  balance -= 4
  await tracker.finish(h, { model: 'm2', usage: usageFrame(100, 0) })
  const recs = loadUsage(file).records
  assert.equal(recs.length, 2)
  assert.deepEqual(recs.map((r) => r.creditsUsed), [2, 4])
})

test('aggregateByModel computes credits per million tokens', () => {
  const rows = [
    { model: 'm1', promptTokens: 1000, completionTokens: 0, totalTokens: 1000, creditsUsed: 0.5 },
    { model: 'm1', promptTokens: 1000, completionTokens: 0, totalTokens: 1000, creditsUsed: 0.5 },
    { model: 'm2', promptTokens: 2000, completionTokens: 0, totalTokens: 2000, creditsUsed: 2 },
    { model: 'm3', promptTokens: 500, completionTokens: 0, totalTokens: 500, creditsUsed: undefined },
  ]
  const agg = aggregateByModel(rows)
  const m1 = agg.find((g) => g.model === 'm1')
  const m2 = agg.find((g) => g.model === 'm2')
  const m3 = agg.find((g) => g.model === 'm3')
  assert.equal(m1.requests, 2)
  assert.equal(m1.totalTokens, 2000)
  assert.equal(m1.creditsPerMillion, 500) // 1.0 / 2000 * 1e6
  assert.equal(m2.creditsPerMillion, 1000) // 2 / 2000 * 1e6
  assert.equal(m3.creditsPerMillion, undefined)
  assert.equal(agg[0].model, 'm1') // sorted by request count desc
})

test('recentUsage is newest-first and capped', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ model: 'm', at: i }))
  assert.equal(recentUsage(rows, 5).length, 5)
  assert.equal(recentUsage(rows, 5)[0].at, 29)
})

test('saveUsage caps records at 200', () => {
  const file = tempFile()
  const rows = Array.from({ length: 260 }, (_, i) => ({ model: 'm', at: i }))
  saveUsage({ records: rows }, file)
  const stored = loadUsage(file)
  assert.equal(stored.records.length, 200)
  assert.equal(stored.records[0].at, 60) // oldest 60 dropped
})

test('prepareChatBody injects stream_options.include_usage for token accounting', () => {
  const body = prepareChatBody({ messages: [], stream: true }, { realm: 'cn' })
  assert.equal(body.stream_options?.include_usage, true)
})

test('prepareChatBody preserves other stream_options and an explicit include_usage', () => {
  const body = prepareChatBody(
    { messages: [], stream_options: { include_usage: false, foo: 1 } },
    { realm: 'cn' },
  )
  assert.equal(body.stream_options.include_usage, false) // explicit client value wins
  assert.equal(body.stream_options.foo, 1)
})
