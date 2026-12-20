// A mock WorkBuddy upstream.
//
// It speaks the three endpoints this bridge depends on — the plugin auth state
// machine, the product catalogue and the chat stream — and records what it was
// sent, so the test can assert on the wire format rather than on internals.

import { createServer } from 'node:http'

function mockJwt(claims) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.mock-signature`
}

export async function startMockUpstream({ pendingPolls = 1, chatFailFirst = 0, chatFailStatus = 409, checkinStatus = {}, checkinClaimCode = 0, catalogRows, consoleModels, refreshFailStatus, chatErrorFrame } = {}) {
  const requests = []
  const polls = new Map()
  let tokens = 0
  let chatCalls = 0
  let checkinClaimCalls = 0
  // Default: campaign active, not yet checked in today.
  const statusState = {
    active: true,
    today_checked_in: false,
    streak_days: 6,
    daily_credit: 100,
    today_credit: 100,
    total_credits: 700,
    season: 10,
    activity_name: 'Buddy加油站',
    end_time: '2026-12-31 23:59:59',
    ...checkinStatus,
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body
    try {
      body = raw === '' ? undefined : JSON.parse(raw)
    } catch {
      body = raw
    }
    requests.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body })

    const json = (status, payload) => {
      const text = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(text)
    }

    // 1. device authorization: hand out a state and the QR url
    if (req.method === 'POST' && url.pathname === '/v2/plugin/auth/state') {
      json(200, { code: 0, data: { state: 'state-1', authUrl: 'https://example.invalid/qr/state-1' } })
      return
    }

    // 2. poll the state: pending until the person scanned, then the token
    if (req.method === 'GET' && url.pathname === '/v2/plugin/auth/token') {
      const state = url.searchParams.get('state') ?? ''
      polls.set(state, (polls.get(state) ?? 0) + 1)
      if (polls.get(state) <= pendingPolls) {
        json(200, { code: 1, msg: 'pending' })
        return
      }
      json(200, {
        code: 0,
        data: {
          accessToken: mockJwt({
            userId: 'uid-1',
            enterpriseId: 'ent-1',
            nickname: '测试账号',
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
          refreshToken: 'refresh-1',
          expiresIn: 3600,
          domain: 'copilot.tencent.com',
        },
      })
      return
    }

    // 3. the account behind that token
    if (req.method === 'GET' && url.pathname === '/v2/plugin/login/account') {
      json(200, { code: 0, data: { uid: 'uid-1', enterpriseId: 'ent-1', nickname: '测试账号' } })
      return
    }

    // 4. refresh
    if (req.method === 'POST' && url.pathname === '/v2/plugin/auth/token/refresh') {
      tokens += 1
      if (refreshFailStatus) {
        json(refreshFailStatus, { code: refreshFailStatus, message: 'refresh rejected by mock' })
        return
      }
      json(200, { code: 0, data: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 3600 } })
      return
    }

    // 5. the product catalogue
    if (req.method === 'GET' && url.pathname === '/v3/config') {
      const defaultRows = [
        { id: 'model-a', name: 'Model A', maxInputTokens: 128000, maxOutputTokens: 8000, supportsImages: true },
        { id: 'model-b', name: 'Model B', maxInputTokens: 64000, maxOutputTokens: 4000, supportsImages: false },
        { id: 'model-retired', name: 'Retired', maxInputTokens: 1000, maxOutputTokens: 100, disabled: true },
      ]
      json(200, {
        code: 0,
        data: {
          models: Array.isArray(catalogRows) ? catalogRows : defaultRows,
          agents: [{ name: 'cli', models: ['model-a', 'model-b', 'model-retired'] }],
        },
      })
      return
    }

    // 5b. the console catalogue — the only document carrying promo badges.
    if (req.method === 'GET' && url.pathname === '/console/enterprises/personal/models') {
      json(200, {
        code: 0,
        data: {
          models: Array.isArray(consoleModels)
            ? consoleModels
            : [{ id: 'model-a', tags: ['badge:夜间折扣:#FF0000'] }],
        },
      })
      return
    }

    // 6. credits — POST with a dated filter, answer nested under Response.Data.Accounts
    if (req.method === 'POST' && url.pathname === '/v2/billing/meter/get-user-resource') {
      json(200, {
        code: 0,
        data: {
          Response: {
            Data: {
              Accounts: [
                { PackageName: '月度套餐', CapacityType: 4, CycleCapacitySize: 3000, CycleCapacityRemain: 2000 },
                { PackageName: '奖励积分', CapacityType: 1, CapacitySize: 1000, CapacityRemain: 767 },
              ],
            },
          },
        },
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v2/billing/meter/get-enterprise-user-usage') {
      json(200, { code: 0, data: { limitNum: 5000, credit: 1234 } })
      return
    }

    // 6b. Buddy 加油站 check-in — status and claim. The status result is nested
    // under data.data in real builds; keep that shape to test the unwrapping.
    if (req.method === 'POST' && url.pathname === '/v2/billing/meter/checkin-activity-status') {
      json(200, { code: 0, data: { data: { ...statusState } } })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v2/billing/meter/daily-checkin') {
      checkinClaimCalls += 1
      const claimed = checkinClaimCode === 0
      const reply = claimed
        ? { code: 0, msg: 'OK', credit: 100, streak_days: 7 }
        : { code: checkinClaimCode, msg: checkinClaimCode === 10001 ? '今天已签到，请明天再来' : '签到失败' }
      json(200, claimed ? { code: 0, data: reply } : reply)
      return
    }

    // 7. chat
    if (req.method === 'POST' && url.pathname === '/v2/chat/completions') {
      chatCalls += 1
      // Simulate the upstream's transient "Request blocked, send again":
      // fail the first N calls, then succeed. Retry should absorb these.
      if (chatCalls <= chatFailFirst) {
        json(chatFailStatus, { code: 1, msg: 'Request blocked. Please send it again' })
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'cmb-1', object: 'chat.completion.chunk', model: body?.model, choices: [{ index: 0, delta: { role: 'assistant', content: '你好' } }] })}\n\n`)
      // Mid-stream error frame (the upstream does emit these): the gateway must
      // rewrite it into the OpenAI error shape and keep the stream alive.
      if (chatErrorFrame) {
        res.write(`data: ${JSON.stringify({ error: { code: chatErrorFrame.code ?? 50001, msg: chatErrorFrame.msg ?? '上游业务错误' } })}\n\n`)
      }
      res.write(`data: ${JSON.stringify({ id: 'cmb-1', object: 'chat.completion.chunk', model: body?.model, choices: [{ index: 0, delta: { content: '，世界' }, finish_reason: 'stop' }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'cmb-1', object: 'chat.completion.chunk', model: body?.model, choices: [], usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, credit: 0.51 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    json(404, { code: 404, msg: `no mock route ${req.method} ${url.pathname}` })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    refreshCount: () => tokens,
    chatCount: () => chatCalls,
    checkinClaimCount: () => checkinClaimCalls,
    close: () => {
      server.closeAllConnections?.()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}
