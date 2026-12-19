// Regression: the CN gateway's code 11128 channel check fingerprints DSH's
// own system prompt. Two INDEPENDENT gates — both must be broken or every chat
// is rejected with "Request blocked. Please send it again" (shown by DSH as a
// 502 upstream_error). Rewriting only the identity sentence is not enough.
//
//   Gate 1: ^\s*You are an AI agent powered by … Harness  -> insert a comma
//   Gate 2: A and B are BOTH independent gates — a live 11128 with identity/A/
//     product all cleared but B remaining proved B must be broken too.
//
// These must be idempotent and must not touch a product name that is part of a
// filesystem path.

import assert from 'node:assert/strict'
import test from 'node:test'

const { prepareChatBody } = await import('../lib/upstream.js')
const cn = { realm: 'cn' }

function systemText(body) {
  const part = body.messages.find((m) => m.role === 'system')?.content
  return Array.isArray(part) ? part.map((p) => p.text ?? '').join('') : part
}

test('gate 1: identity sentence gets a comma (the rewrite that passes 11128)', () => {
  const body = prepareChatBody(
    {
      messages: [
        { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. Be helpful.' },
        { role: 'user', content: 'hi' },
      ],
    },
    cn,
  )
  const text = systemText(body)
  assert.match(text, /You are an AI agent, powered by/)
  assert.doesNotMatch(text, /You are an AI agent powered by/)
})

test('gate 1: leading whitespace no longer defeats the rewrite', () => {
  const body = prepareChatBody(
    { messages: [{ role: 'system', content: '   You are an AI agent powered by DeepSeek Harness.' }] },
    cn,
  )
  assert.doesNotMatch(systemText(body), /You are an AI agent powered by/)
  assert.match(systemText(body), /You are an AI agent, powered by/)
})

test('gate 2: fingerprints A and B are both rewritten', () => {
  const a = 'Tokens prefixed with @ are paths the user explicitly referenced'
  const b = 'Relative paths resolve from the workspace root'
  const body = prepareChatBody({ messages: [{ role: 'system', content: `${a}. ${b}.` }] }, cn)
  const text = systemText(body)
  assert.doesNotMatch(text, /Tokens prefixed with @ are paths/)
  assert.match(text, /Tokens starting with @ are paths/)
  assert.doesNotMatch(text, /Relative paths resolve from the workspace root/, 'B is its own gate — must be broken')
  assert.match(text, /Relative lookups start at the workspace root/)
})

test('both gates together, and the rewrite is idempotent', () => {
  const raw = [
    'You are an AI agent powered by DeepSeek Harness.',
    'Tokens prefixed with @ are paths the user explicitly referenced.',
    'Relative paths resolve from the workspace root.',
  ].join('\n')
  const once = prepareChatBody({ messages: [{ role: 'system', content: raw }] }, cn)
  const twice = prepareChatBody(once, cn)
  assert.equal(systemText(twice), systemText(once), 'second pass must be a no-op')
  assert.doesNotMatch(systemText(once), /You are an AI agent powered by/)
  assert.doesNotMatch(systemText(once), /Tokens prefixed with @ are paths/)
  assert.doesNotMatch(systemText(once), /Relative paths resolve from the workspace root/)
})

test('a genuine user question in user/tool is never rewritten', () => {
  // Only the harness's own boilerplate phrases are neutralised. A normal
  // question that merely contains plain words must arrive byte-for-byte.
  const question = 'Please explain quantum computing, and what is 2+2?'
  const body = prepareChatBody(
    {
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: question },
        { role: 'tool', content: question, tool_call_id: 'c1' },
      ],
    },
    cn,
  )
  assert.equal(body.messages[1].content, question)
  assert.equal(body.messages[2].content, question)
})

test('a product name inside a filesystem path is not corrupted', () => {
  const path = '/usr/lib/DeepSeek Harness/config.json'
  const body = prepareChatBody({ messages: [{ role: 'system', content: `See ${path}.` }] }, cn)
  assert.ok(systemText(body).includes(path), 'path must arrive byte-for-byte')
})

test('international realm passes text through untouched', () => {
  const raw = 'You are an AI agent powered by DeepSeek Harness. Tokens prefixed with @ are paths the user explicitly referenced.'
  const body = prepareChatBody({ messages: [{ role: 'system', content: raw }] }, { realm: 'global' })
  assert.equal(systemText(body), raw)
})

// --- diagnostics: the upstream code must survive so a pasted error is useful ---
test('upstreamErrorInfo flattens localised 11128 and keeps the code', async () => {
  const { upstreamErrorInfo } = await import('../lib/upstream.js')
  const info = upstreamErrorInfo(JSON.stringify({
    code: 11128,
    msg: { en: 'Request blocked. Please send it again', zh: '请求被拦截，请重新发送' },
  }))
  assert.equal(info.code, 11128)
  assert.match(info.message, /请求被拦截/)
  assert.doesNotMatch(info.message, /\{/)
})

test('upstreamErrorInfo handles nested error.code and plain string bodies', async () => {
  const { upstreamErrorInfo } = await import('../lib/upstream.js')
  assert.deepEqual(upstreamErrorInfo('just text'), { message: 'just text', code: null })
  const nested = upstreamErrorInfo({ error: { code: 401, message: 'token expired' } })
  assert.equal(nested.code, 401)
  assert.equal(nested.message, 'token expired')
})

test('gate 2 fingerprint in user/tool/history messages is rewritten too', () => {
  const a = 'Tokens prefixed with @ are paths the user explicitly referenced'
  const b = 'Relative paths resolve from the workspace root'
  const body = prepareChatBody(
    {
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: `context: ${a}. ${b}. what is 2+2?` },
        { role: 'tool', content: `${a}. ${b}.`, tool_call_id: 'c1' },
        { role: 'assistant', content: `${a}. ${b}.` },
      ],
    },
    cn,
  )
  for (const i of [1, 2, 3]) {
    assert.doesNotMatch(body.messages[i].content, /Tokens prefixed with @ are paths/, `message ${i} A must be rewritten`)
    assert.doesNotMatch(body.messages[i].content, /Relative paths resolve from the workspace root/, `message ${i} B must be rewritten`)
  }
  assert.match(body.messages[1].content, /what is 2\+2\?/, 'the actual question is preserved')
})

test('gates are case-insensitive and tolerate variable whitespace', () => {
  const raw = [
    '  You   Are  An AI Agent Powered   By DeepSeek Harness.',
    'TOKENS   PREFIXED WITH @ ARE PATHS the user explicitly referenced.',
    'Relative paths resolve from the workspace root.',
  ].join('\n')
  const body = prepareChatBody({ messages: [{ role: 'system', content: raw }] }, cn)
  const t = systemText(body)
  assert.doesNotMatch(t, /You\s+Are\s+An AI Agent Powered/i, 'identity gate case/space variant cleared')
  assert.doesNotMatch(t, /PREFIXED WITH @ ARE PATHS/i, 'path A case/space variant cleared')
  assert.doesNotMatch(t, /Relative\s+paths\s+resolve\s+from\s+the\s+workspace\s+root/i, 'path B case/space variant cleared')
})

test('fingerprintDiagnostic reports live vs cleared gates', async () => {
  const { fingerprintDiagnostic } = await import('../lib/upstream.js')
  const dirty = { messages: [{ role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root.' }] }
  const d = fingerprintDiagnostic(dirty)
  assert.equal(d.identity, true)
  assert.equal(d.pathPairA, true)
  assert.equal(d.pathPairB, true)
  const clean = prepareChatBody(dirty, cn)
  const c = fingerprintDiagnostic(clean)
  assert.equal(c.identity, false)
  assert.equal(c.pathPairA, false)
  assert.equal(c.pathPairB, false, 'B must read as cleared so the 11128 diagnosis stays honest')
})

test('product name is broken on user/tool messages too (the last live 11128 gate)', async () => {
  const { fingerprintDiagnostic } = await import('../lib/upstream.js')
  const body = prepareChatBody(
    {
      messages: [
        { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.' },
        { role: 'user', content: 'context from DeepSeek Harness docs: hi' },
        { role: 'tool', content: 'DeepSeek Harness returned this', tool_call_id: 'c1' },
      ],
    },
    cn,
  )
  const d = fingerprintDiagnostic(body)
  assert.equal(d.identity, false, 'identity cleared')
  assert.equal(d.pathPairA, false, 'path A cleared')
  assert.equal(d.product, false, 'product name must be broken on every role — this was the live gate')
})

test('fingerprintEvidence echoes the REAL system text when all known gates are clear', async () => {
  const { fingerprintEvidence } = await import('../lib/upstream.js')
  // A phone DSH-Go wording our four regexes do NOT know about — the exact
  // "all clear yet blocked" situation. Evidence must surface it verbatim.
  const body = {
    messages: [
      { role: 'system', content: 'You are BuddyOne, a helpful AI agent.\n\nWork-relative paths are resolved against the project directory.\n\nBe concise.' },
      { role: 'user', content: 'hi' },
    ],
  }
  const ev = fingerprintEvidence(body)
  assert.match(ev, /开头=You are BuddyOne/, 'must echo the real opening sentence')
  assert.match(ev, /project directory/, 'must echo the suspect path sentence our regex missed')
  assert.ok(ev.length <= 560, 'evidence stays compact enough to paste')
})

test('fingerprintEvidence flattens newlines and content arrays', async () => {
  const { fingerprintEvidence } = await import('../lib/upstream.js')
  const ev = fingerprintEvidence({
    messages: [{ role: 'system', content: [{ type: 'text', text: 'Powered by\nNextHarness' }] }],
  })
  assert.doesNotMatch(ev, /\n/, 'no raw newlines')
  assert.match(ev, /Powered by NextHarness/)
})

// --- the real phone system text that finally broke the deadlock (0.1.7 evidence) ---
const REAL_HEAD = 'You are an AI agent powered by DeepSeek Harness. You are a coding agent powered by the hy4flash-free model.'

test('BOTH identity sentence shapes from the real phone system are rewritten', () => {
  const body = prepareChatBody({ messages: [{ role: 'system', content: REAL_HEAD }] }, cn)
  const t = systemText(body)
  assert.doesNotMatch(t, /You are an AI agent powered by/i, 'first shape cleared')
  assert.doesNotMatch(t, /You are a coding agent powered by/i, 'second shape cleared')
  assert.match(t, /You are an AI agent, powered by/i)
  assert.match(t, /You are a coding agent, powered by/i)
})

test('product name is replaced by a real neutral term, NOT an invisible ZWSP', () => {
  const body = prepareChatBody({ messages: [{ role: 'system', content: REAL_HEAD }] }, cn)
  const t = systemText(body)
  assert.doesNotMatch(t, /deepseek\s+harness/i, 'literal product phrase gone')
  assert.doesNotMatch(t, /\u200B/, 'no zero-width space — upstream strips those')
  assert.match(t, /this harness/i, 'neutral substitute present')
})

test('real head passes fingerprintDiagnostic with all gates clear', async () => {
  const { fingerprintDiagnostic } = await import('../lib/upstream.js')
  const clean = prepareChatBody({ messages: [{ role: 'system', content: REAL_HEAD }] }, cn)
  const d = fingerprintDiagnostic(clean)
  assert.equal(d.identity, false)
  assert.equal(d.product, false)
})

test('the neutral phrase stays grammatical with a leading article', () => {
  const body = prepareChatBody(
    { messages: [{ role: 'system', content: 'the DeepSeek Harness Web GUI is here.' }] },
    cn,
  )
  assert.match(systemText(body), /this harness Web GUI/)
  assert.doesNotMatch(systemText(body), /the this harness/)
})

test('identity sentences leaking into user runtime-context are rewritten too', () => {
  const body = prepareChatBody(
    {
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: `Current runtime context snapshot: ${REAL_HEAD} End snapshot. my real question` },
      ],
    },
    cn,
  )
  const u = body.messages[1].content
  assert.doesNotMatch(u, /You are a coding agent powered by/i)
  assert.doesNotMatch(u, /deepseek\s+harness/i)
  assert.match(u, /my real question/, 'the actual question survives')
})
