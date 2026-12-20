// The local OpenAI-compatible endpoint.
//
// It binds 127.0.0.1 only and answers with the OpenAI shapes clients expect
// (`/v1/models`, `/v1/chat/completions`), so the same endpoint serves DSH's
// built-in OpenAI route, a phone chat client, or any OpenAI SDK.
//
// Inbound hardening: a loopback bind is not a trust boundary (any local
// process, or a DNS-rebinding page, can reach 127.0.0.1), so every request
// must name the loopback host, browser-originated requests must be loopback
// too, and the data endpoints require the shared API key.

import { createServer } from 'node:http'
import { chatStream, fetchCredits, pollDeviceLogin, startDeviceLogin, prepareChatBody, upstreamErrorInfo, upstreamMessage, fingerprintDiagnostic, fingerprintEvidence } from './upstream.js'

const BODY_LIMIT = 32 * 1024 * 1024

function hostIsLoopback(host) {
  const name = (host ?? '').split(':')[0].replace(/^\[|\]$/g, '')
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

// A browser-hosted plugin page reaches this loopback gateway from an origin
// that is either `null` (Electron loading a file:// UI) or a loopback web
// origin (dsh web). Both are local and trusted; echo the origin so the browser
// lets the Client panel read /ui/* without leaking the shared API key.
function browserOriginAllowed(originHeader) {
  if (!originHeader) return true // non-browser clients (curl, node) send none
  if (originHeader === 'null') return true // Electron file:// pages
  const name = originHeader.replace(/^https?:\/\//, '').split('/')[0]
  return hostIsLoopback(name)
}

function withCors(req, res) {
  const origin = req.headers.origin
  if (origin && browserOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Headers', 'content-type')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Vary', 'Origin')
  }
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

function openAiError(res, status, message, type = 'invalid_request_error', code = null) {
  json(res, status, { error: { message, type, code, param: null } })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The sign-in page.
 *
 * The DSH-Go capsule and the plugin panel only exist where the `dshGo` bridge
 * runs; a plain web session has neither. This page is the third way in: open
 * it on the machine that runs the engine, scan the code with WeChat, and the
 * catalogue follows. It carries the bridge's own key so the page can call the
 * login endpoints; it is served on loopback only, like every other route.
 */
export function loginPage(config) {
  const key = config.apiKey
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WorkBuddy 登录</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.6 system-ui, -apple-system, "PingFang SC", sans-serif; margin: 0; padding: 24px; max-width: 560px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p { margin: 0 0 16px; opacity: .8; }
  button { font: inherit; padding: 12px 18px; border-radius: 10px; border: 1px solid #8884; background: #2f6feb; color: #fff; cursor: pointer; width: 100%; margin: 6px 0; }
  button.ghost { background: transparent; color: #2f6feb; }
  button[disabled] { opacity: .5; cursor: default; }
  .box { margin-top: 16px; padding: 14px; border: 1px solid #8884; border-radius: 10px; }
</style>
</head>
<body>
<h1>WorkBuddy 登录</h1>
<p>点下面的按钮直接打开扫码页，用微信扫码确认。<b>页面跳走也没关系</b>，登录会在后台自动完成，扫完回 DSH-Go 即可。</p>
<button id="open">打开扫码页面</button>
<button id="copy" class="ghost">复制扫码链接（备用）</button>
<div class="box" id="box" hidden>
  <div id="hint">扫码页已打开。若没反应，点上面的「复制扫码链接」用微信或浏览器打开。</div>
  <div id="state">等待扫码…</div>
</div>
<script>
const key = ${JSON.stringify(key)}
const box = document.getElementById('box')
const stateEl = document.getElementById('state')
const openBtn = document.getElementById('open')
const copyBtn = document.getElementById('copy')
let authUrl = ''
function launch(url) {
  const w = window.open(url, '_blank', 'noopener')
  if (!w) location.href = url
}
openBtn.onclick = async () => {
  openBtn.disabled = true
  try {
    const res = await fetch('/admin/login', { method: 'POST', headers: { authorization: 'Bearer ' + key } })
    const data = await res.json()
    if (!res.ok) throw new Error(data?.error?.message || res.status)
    authUrl = data.authUrl
    box.hidden = false
    launch(data.authUrl)
    watch(data.state)
  } catch (error) {
    stateEl.textContent = '失败：' + error.message
    openBtn.disabled = false
  }
}
copyBtn.onclick = async () => {
  if (!authUrl) { stateEl.textContent = '请先点「打开扫码页面」'; return }
  try {
    await navigator.clipboard.writeText(authUrl)
    stateEl.textContent = '链接已复制，去微信或浏览器打开'
  } catch {
    box.hidden = false
    stateEl.textContent = '复制失败，请点「打开扫码页面」'
  }
}
async function watch(id) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000))
    try {
      const res = await fetch('/admin/login/status?state=' + encodeURIComponent(id), { headers: { authorization: 'Bearer ' + key } })
      const data = await res.json()
      if (data.status === 'ok') {
        stateEl.textContent = '已登录：' + (data.account?.nickname || data.account?.uid || '账号')
        return
      }
      if (data.status === 'error') { stateEl.textContent = '失败：' + (data.error || '未知错误'); return }
    } catch {}
  }
}
</script>
</body>
</html>
`
}

/** Fold an OpenAI SSE stream into a single completion object. */
export function foldSseToCompletion(frames) {
  const completion = {
    id: 'cmb-unknown',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: '',
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: null }],
  }
  const toolCalls = new Map()
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue
    if (typeof frame.id === 'string' && frame.id !== '') completion.id = frame.id
    if (typeof frame.model === 'string' && frame.model !== '') completion.model = frame.model
    if (typeof frame.created === 'number') completion.created = frame.created
    if (frame.usage && typeof frame.usage === 'object') completion.usage = frame.usage
    const choice = frame.choices?.[0]
    if (!choice) continue
    const delta = choice.delta ?? choice.message ?? {}
    if (typeof delta.content === 'string') {
      completion.choices[0].message.content += delta.content
    }
    if (typeof delta.reasoning_content === 'string') {
      completion.choices[0].message.reasoning_content =
        (completion.choices[0].message.reasoning_content ?? '') + delta.reasoning_content
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = typeof call.index === 'number' ? call.index : 0
        const existing = toolCalls.get(index) ?? {
          id: call.id ?? `call_${index}`,
          type: 'function',
          function: { name: '', arguments: '' },
        }
        if (typeof call.id === 'string' && call.id !== '') existing.id = call.id
        if (typeof call.function?.name === 'string') existing.function.name += call.function.name
        if (typeof call.function?.arguments === 'string') existing.function.arguments += call.function.arguments
        toolCalls.set(index, existing)
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
      completion.choices[0].finish_reason = choice.finish_reason
    }
  }
  if (toolCalls.size > 0) {
    completion.choices[0].message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
  }
  if (completion.choices[0].finish_reason === null) completion.choices[0].finish_reason = 'stop'
  return completion
}

/**
 * Parse an SSE byte stream into frames.
 *
 * Upstream frames are already OpenAI-shaped; they are forwarded verbatim for
 * streaming clients. Only error frames are rewritten into the OpenAI error
 * shape, because the upstream's own error body is not one.
 */
export async function* readSseFrames(stream) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let index
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n')
      if (data === '' || data === '[DONE]') continue
      try {
        yield JSON.parse(data)
      } catch {
        /* a frame we cannot read is not worth failing the whole answer over */
      }
    }
  }
}

/**
 * Build the gateway.
 *
 * `deps` carries everything the endpoint needs, so the host half can swap the
 * credential store, the catalogue and the login flow without this file
 * knowing about them.
 */
export function createGateway(deps) {
  const { config, ensureAuth, getModels, log = () => {}, startLogin, pollLogin, onAuthenticated, guardCheck, usageTracker, getUiSnapshot, uiAction } = deps
  // state -> { at, status, account?, error? }. The browser page only reads
  // status; a background poll drives the actual login so it survives the page
  // navigating away to the QR URL (which is the whole point of one-tap jump).
  const pendingLogins = new Map()
  const LOGIN_TTL = 10 * 60 * 1000

  function backgroundPoll(state) {
    const timer = setInterval(async () => {
      const entry = pendingLogins.get(state)
      if (!entry || entry.status !== 'pending') {
        clearInterval(timer)
        return
      }
      if (Date.now() - entry.at > LOGIN_TTL) {
        entry.status = 'error'
        entry.error = 'login expired'
        clearInterval(timer)
        return
      }
      try {
        const result = await pollLogin(config, state)
        if (result.status === 'ok') {
          // Persist here, not in the poll callback: every host (the DSH plugin,
          // the standalone CLI, tests) must land the token on disk, otherwise
          // the scan "succeeds" on screen while /health still says signed out.
          if (onAuthenticated) await onAuthenticated(result.auth)
          entry.status = 'ok'
          entry.account = { uid: result.auth.uid, nickname: result.auth.nickname }
          clearInterval(timer)
        } else if (result.status === 'error') {
          entry.status = 'error'
          entry.error = result.error || 'login failed'
          clearInterval(timer)
        }
      } catch (error) {
        entry.status = 'error'
        entry.error = String(error?.message ?? error)
        clearInterval(timer)
      }
    }, 2000)
    timer.unref?.()
  }

  // Upstream WorkBuddy occasionally answers with a transient "Request blocked.
  // Please send it again" (a 4xx/5xx风控) or drops the connection entirely
  // ("fetch failed"). Both are safe to retry: a blocked/dropped request never
  // reaches the model, so retrying costs no credits. A 401 means the credential
  // is dead and must be re-scanned, so it is never retried. Streams are only
  // consumed after a 200, so retrying here cannot duplicate a half-sent answer.
  const CHAT_ATTEMPTS = 3
  async function chatWithRetry(body, signal) {
    let last
    for (let attempt = 1; attempt <= CHAT_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) break
      try {
        const upstream = await chatStream(config, await ensureAuth(config), body, signal)
        if (upstream.ok) return { upstream }
        const status = upstream.status
        const text = await upstream.text().catch(() => '')
        last = { status, text }
        // Deterministic rejections never improve on retry and only tighten
        // the upstream风控: 401 dead credential (re-scan), 400/403 validation
        // (e.g. code 11128 channel check — retrying a bad system prompt is
        // pointless). Only transient statuses are worth backing off for.
        if (status === 401 || status === 400 || status === 403) return last
        if (attempt < CHAT_ATTEMPTS) {
          const delay = status === 429 ? 1200 * attempt : 350 * attempt
          log({ event: 'chat_retry', attempt, status, delay })
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      } catch (error) {
        last = { status: 0, error }
        if (signal?.aborted) break
        if (attempt < CHAT_ATTEMPTS) {
          const delay = 350 * attempt
          log({ event: 'chat_retry', attempt, status: 'fetch_failed', delay })
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    }
    return last
  }

  const server = createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0]
    const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
    try {
      if (!hostIsLoopback(req.headers.host)) {
        openAiError(res, 403, 'loopback only')
        return
      }
      const origin = req.headers.origin
      if (!browserOriginAllowed(origin)) {
        openAiError(res, 403, 'cross-site requests are not allowed')
        return
      }
      withCors(req, res)

      // CORS preflight for the browser-hosted Client panel.
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      // Browser UI endpoints (no API key, but loopback + origin gated). These
      // are deliberately key-free because a browser cannot safely hold the
      // shared key; the key itself is never returned in a snapshot.
      if (url === '/ui/snapshot' && getUiSnapshot) {
        json(res, 200, await getUiSnapshot())
        return
      }
      if (url === '/ui/action' && req.method === 'POST' && uiAction) {
        const input = JSON.parse(await readBody(req) || '{}')
        try {
          const result = await uiAction(input?.action, input ?? {})
          json(res, 200, { ok: true, ...(result ?? {}) })
        } catch (error) {
          json(res, 200, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }

      if (url === '/health') {
        json(res, 200, {
          ok: true,
          plugin: 'dsh-workbuddy-bridge-go',
          realm: config.realm,
          authenticated: Boolean(await ensureAuth(config)),
          models: (await getModels()).length,
        })
        return
      }

      if (req.method === 'GET' && url === '/admin/login') {
        const page = loginPage(config)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(page),
          'cache-control': 'no-store',
        })
        res.end(page)
        return
      }

      const header = req.headers.authorization ?? ''
      const token = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]
      if (token !== config.apiKey) {
        openAiError(res, 401, 'unauthorized: send Authorization: Bearer <apiKey from config.json>', 'authentication_error')
        return
      }

      if (req.method === 'GET' && url === '/v1/models') {
        const models = await getModels()
        json(res, 200, {
          object: 'list',
          data: models.map((model) => ({
            id: model.id,
            object: 'model',
            owned_by: 'workbuddy',
            context_window: model.contextWindow,
            max_tokens: model.maxTokens,
            capabilities: { vision: Boolean(model.supportsImages) },
          })),
        })
        return
      }

      if (req.method === 'GET' && url === '/v1/balance') {
        const auth = await ensureAuth(config)
        if (!auth) {
          openAiError(res, 401, 'not signed in', 'authentication_error')
          return
        }
        try {
          json(res, 200, await fetchCredits(config, auth))
        } catch (error) {
          openAiError(res, 502, String(error?.message ?? error))
        }
        return
      }

      if (req.method === 'POST' && url === '/admin/login') {
        try {
          const started = await startLogin(config)
          pendingLogins.set(started.state, { at: Date.now(), status: 'pending' })
          backgroundPoll(started.state)
          json(res, 200, { authUrl: started.authUrl, state: started.state })
        } catch (error) {
          openAiError(res, 502, String(error?.message ?? error))
        }
        return
      }

      // The page only reads this. Keeping the poll on the server means a
      // one-tap jump to the QR URL can navigate away without cancelling login.
      if (req.method === 'GET' && url === '/admin/login/status') {
        const state = query.get('state') ?? ''
        const entry = pendingLogins.get(state)
        if (!entry) {
          openAiError(res, 400, 'no pending login')
          return
        }
        if (entry.status === 'ok' || entry.status === 'error') {
          json(res, 200, { status: entry.status, account: entry.account, error: entry.error })
          return
        }
        json(res, 200, { status: 'pending' })
        return
      }

      // Kept for compatibility with existing callers/tests.
      if (req.method === 'GET' && url === '/admin/login/poll') {
        const state = query.get('state') ?? ''
        const entry = pendingLogins.get(state)
        if (!state || !entry) {
          openAiError(res, 400, 'no pending login')
          return
        }
        if (Date.now() - entry.at > LOGIN_TTL) {
          pendingLogins.delete(state)
          openAiError(res, 400, 'login expired')
          return
        }
        try {
          const result = await pollLogin(config, state)
          if (result.status === 'ok') {
            if (onAuthenticated) await onAuthenticated(result.auth)
            entry.status = 'ok'
            entry.account = { uid: result.auth.uid, nickname: result.auth.nickname }
            json(res, 200, { status: 'ok', account: entry.account })
          } else if (result.status === 'error') {
            entry.status = 'error'
            entry.error = result.error
            json(res, 200, { status: 'error', error: result.error })
          } else {
            json(res, 200, { status: 'pending' })
          }
        } catch (error) {
          openAiError(res, 502, String(error?.message ?? error))
        }
        return
      }

      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = JSON.parse(await readBody(req))
        const auth = await ensureAuth(config)
        if (!auth) {
          openAiError(res, 401, 'not signed in: run a device login first', 'authentication_error')
          return
        }
        // Credit guard runs before the request is sent: a blocked request
        // costs nothing, so this is the cheapest possible protection against
        // burning the last of the balance. A warning still sends the request.
        let guardWarn = null
        if (guardCheck) {
          try {
            const guard = await guardCheck()
            if (guard?.blocked) {
              log({ event: 'credit_guard_block', reason: guard.reason })
              openAiError(res, 429, guard.reason, 'credit_guard', 'credit_guard_blocked')
              return
            }
            if (guard?.warn) guardWarn = guard
          } catch (error) {
            // A guard error must never block chat: fail open, log, continue.
            log({ event: 'credit_guard_error', message: String(error?.message ?? error) })
          }
        }
        // Usage tracking: mark this request as in-flight before sending. The
        // tracker snapshots the balance and detects overlapping chats so the
        // credit delta is attributed only to a single request. Never let a
        // tracking failure break the chat itself.
        let usageHandle = null
        if (usageTracker) {
          try {
            usageHandle = await usageTracker.begin(body?.model)
          } catch (error) {
            log({ event: 'usage_begin_error', message: String(error?.message ?? error) })
          }
        }
        const controller = new AbortController()
        req.on('aborted', () => controller.abort())
        const result = await chatWithRetry(body, controller.signal)
        const upstream = result?.upstream
        if (!upstream) {
          const text = result?.text
          // Prefer the upstream's own code over the status we invented, so the
          // report the user pastes is actually diagnostic. 11128 is the CN
          // channel check (system-prompt fingerprint); 401 means re-scan; a
          // status of 0 is a transport failure (phone network / DNS / TLS).
          const info = text !== undefined
            ? upstreamErrorInfo(text)
            : { message: String(result?.error?.message ?? result?.error ?? 'upstream failed'), code: null }
          const upStatus = result?.status
          let message = info.message
          let code = info.code
          if (upStatus === 0) {
            message = `无法连接 WorkBuddy 上游（手机网络/DNS/TLS）：${message}`
          } else if (code === 11128) {
            // Show which fingerprint is still live after our rewrite, so the
            // next report pinpoints the exact phrase instead of another guess.
            let diag = ''
            try {
              const prepared = prepareChatBody(body, config)
              const d = fingerprintDiagnostic(prepared)
              diag = ` [诊断: 身份句${d.identity ? '仍残留' : '已清'}/路径A${d.pathPairA ? '仍残留' : '已清'}/路径B${d.pathPairB ? '仍残留' : '已清'}/产品名${d.product ? '仍残留' : '已清'}]`
              // When every known gate reads "cleared" yet upstream still blocks,
              // our phrases don't match this client's real system text. Echo the
              // real opening/suspect segments so it can be bisected by hand.
              if (!d.identity && !d.pathPairA && !d.pathPairB && !d.product) {
                const ev = fingerprintEvidence(body)
                if (ev) diag += ` [取证: ${ev}]`
              }
            } catch { /* diagnostic must never break the error path */ }
            message = `渠道校验 11128（system 提示指纹）：${message}${diag}`
          } else if (upStatus === 401) {
            message = `登录态失效，请重新扫码：${message}`
          }
          const status = upStatus === 429 ? 429 : upStatus === 401 ? 401 : upStatus === 0 ? 500 : 502
          log({ event: 'upstream_error', status: upStatus, code, message })
          if (usageHandle) {
            try { await usageTracker.abort(usageHandle) } catch { /* best effort */ }
          }
          openAiError(res, status, message, 'upstream_error', code)
          return
        }
        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          let lastUsage
          for await (const frame of readSseFrames(upstream.body)) {
            if (frame.usage && typeof frame.usage === 'object') lastUsage = frame.usage
            if (frame.error) {
              // The upstream nests the business error under `error:{code,msg}`;
              // unwrap one level so the message survives the rewrite.
              res.write(`data: ${JSON.stringify({ error: { message: upstreamMessage(frame.error ?? frame) } })}\n\n`)
              continue
            }
            res.write(`data: ${JSON.stringify(frame)}\n\n`)
          }
          if (guardWarn) {
            res.write(`data: ${JSON.stringify({ credit_guard: { warn: true, label: guardWarn.label, reason: guardWarn.reason, remaining: guardWarn.remaining, usage: guardWarn.usage } })}\n\n`)
          }
          res.write('data: [DONE]\n\n')
          res.end()
          if (usageHandle) {
            try {
              await usageTracker.finish(usageHandle, { model: body?.model ?? lastUsage?.model, usage: lastUsage })
            } catch (error) {
              log({ event: 'usage_finish_error', message: String(error?.message ?? error) })
            }
          }
          return
        }
        const frames = []
        for await (const frame of readSseFrames(upstream.body)) frames.push(frame)
        const completion = foldSseToCompletion(frames)
        if (guardWarn) completion.credit_guard = { warn: true, label: guardWarn.label, reason: guardWarn.reason, remaining: guardWarn.remaining, usage: guardWarn.usage }
        if (usageHandle) {
          try {
            await usageTracker.finish(usageHandle, { model: body?.model ?? completion.model, usage: completion.usage })
          } catch (error) {
            log({ event: 'usage_finish_error', message: String(error?.message ?? error) })
          }
        }
        json(res, 200, completion)
        return
      }

      openAiError(res, 404, `no route: ${req.method} ${url}`)
    } catch (error) {
      log({ event: 'gateway_error', message: String(error?.message ?? error) })
      if (!res.headersSent) openAiError(res, 500, String(error?.message ?? error))
      else res.end()
    }
  })

  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          const address = server.address()
          resolve(typeof address === 'object' && address ? address.port : port)
        })
      })
    },
    close() {
      // undici's fetch keeps connections alive; without this, server.close()
      // waits for that idle socket and the process never exits (notably in
      // tests and on a fast shutdown).
      server.closeAllConnections?.()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
