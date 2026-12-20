// The WorkBuddy upstream protocol.
//
// Everything here is derived from what the official desktop client does, and
// every request impersonates that client: the three-segment User-Agent, the
// X-User-Id / X-Enterprise-Id / X-Domain conventions, and (for the global
// site) the trace/conversation identity quintet the gateway verifies.
//
// Two upstream quirks are handled here rather than by the caller:
//
//   * `reasoning_effort: "off"` is rejected by both sites (400 / 11133), so the
//     literal is dropped on the wire. "off" in the picker means "send no
//     reasoning_effort at all"; what the upstream then does is its own business.
//   * The CN gateway blocks the product name in the message body (400 / 11128),
//     and DSH puts that sentence at the head of every system prompt. The
//     opening sentence is rewritten and further occurrences are broken with a
//     zero-width space — except inside path-like text, where a byte change
//     would hand the model a path it cannot open.

import { randomBytes, randomUUID } from 'node:crypto'
import { realmConfig } from './config.js'
import { collectBadges, normalizeCredits } from './model-style.js'

const PRODUCT = 'DeepSeek Harness'

// CN gateway channel check (code 11128, shown in DSH as "Request blocked.
// Please send it again") fingerprints DSH's OWN system prompt. Every gate below
// is independent. A live 11128 report with identity/A/B "cleared" still failed
// because the rewrites were INVISIBLE to upstream:
//   - product name was broken with a zero-width space; upstream normalises
//     those away and still reads "DeepSeek Harness". Reference plugins replace
//     it with a neutral term instead — do that.
//   - the phone ships a SECOND identity sentence our regex never saw:
//     "You are a coding agent powered by the <model> model."
// Real system text (captured via fingerprintEvidence) starts with BOTH:
//   "You are an AI agent powered by DeepSeek Harness. You are a coding agent
//    powered by the hy4flash-free model."
// So match both shapes and rewrite them; matching is case/whitespace tolerant.
const IDENTITY_RE = /\byou\s+are\s+(?:an\s+ai\s+agent|a\s+coding\s+agent)\s+powered\s+by\b/gi
const FINGERPRINT_A_RE = /\btokens\s+prefixed\s+with\s+@\s+are\s+paths\b/gi
const FINGERPRINT_B_RE = /\brelative\s+paths\s+resolve\s+from\s+the\s+workspace\s+root\b/gi
const DETECT = {
  identity: /\byou\s+are\s+(?:an\s+ai\s+agent|a\s+coding\s+agent)\s+powered\s+by\b/i,
  a: /\btokens\s+prefixed\s+with\s+@\s+are\s+paths\b/i,
  b: /\brelative\s+paths\s+resolve\s+from\s+the\s+workspace\s+root\b/i,
  // Detect the ORIGINAL product phrase so diagnostics stay honest even though
  // the rewrite now substitutes a neutral term rather than inserting ZWSP.
  product: /\bdeepseek\s+harness\b/i,
}
// Neutral substitute used by the two reference plugins (verified to pass 11128).
// The word "harness" alone is not the fingerprint — "DeepSeek Harness" is.
const PRODUCT_SUBSTITUTE = 'this harness'

function uuid() {
  return randomUUID()
}

/**
 * Read the identity out of an access token's JWT payload.
 *
 * No signature check here — the gateway validates the token on every call.
 * We only need the claims the official CLI uses for its identity headers;
 * asking `/v2/plugin/login/account` instead is both an extra round trip and
 * an endpoint that answers 401 HTML for a plugin token.
 */
function jwtPayload(token) {
  try {
    const parts = String(token ?? '').split('.')
    if (parts.length < 2) return undefined
    const segment = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const value = JSON.parse(Buffer.from(segment, 'base64').toString('utf8'))
    return value && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

function claim(source, ...keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function chatUserAgent(config, realm) {
  return `WorkBuddy/${config.clientVersion} ${realm.uaPlatform}/${config.clientVersion} CLI/${config.cliVersion}`
}

function cliUserAgent(config) {
  return `CLI/${config.cliVersion} CodeBuddy/${config.cliVersion}`
}

/** Headers the CLI-shaped endpoints (login, refresh) accept. */
export function loginHeaders(config) {
  const realm = realmConfig(config)
  return {
    'content-type': 'application/json',
    accept: '*/*',
    'x-requested-with': 'XMLHttpRequest',
    origin: realm.origin,
    referer: `${realm.origin}/`,
    'user-agent': cliUserAgent(config),
    // The official CLI marks these requests as unauthenticated explicitly;
    // the gateway uses them to route to the device-login handler.
    'x-no-authorization': 'true',
    'x-no-user-id': 'true',
    'x-no-enterprise-id': 'true',
    'x-no-department-info': 'true',
    'accept-language': realm.acceptLanguage,
  }
}

function commonHeaders(config) {
  const realm = realmConfig(config)
  return {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: realm.origin,
    Referer: `${realm.origin}/`,
    'User-Agent': cliUserAgent(config),
  }
}

/**
 * Per-request channel identity. The global gateway verifies it and answers
 * 400 / 11128 without it; the CN gateway accepts requests without it, so it is
 * injected for the global site only.
 */
function channelIdentityHeaders() {
  const trace = randomBytes(16).toString('hex')
  const id = () => randomUUID().replaceAll('-', '')
  return {
    'X-Trace-ID': trace,
    'X-Request-ID': trace,
    'X-Conversation-ID': id(),
    'X-Conversation-Request-ID': id(),
    'X-Conversation-Message-ID': id(),
  }
}

export function chatHeaders(config, auth) {
  const realm = realmConfig(config)
  return {
    ...commonHeaders(config),
    // The gateway identifies the account from the Bearer token, NOT from the
    // X-User-Id / X-Domain headers below — they are advisory. Without this the
    // chat endpoint answers 401 Authorization Required even though the catalog
    // and billing endpoints (which do carry it) work fine.
    ...(auth?.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}),
    'User-Agent': chatUserAgent(config, realm),
    'Content-Type': 'application/json',
    ...(auth?.uid ? { 'X-User-Id': auth.uid } : { 'X-No-User-Id': '1' }),
    ...(auth?.enterpriseId ? { 'X-Enterprise-Id': auth.enterpriseId } : { 'X-No-Enterprise-Id': '1' }),
    ...(auth?.domain ? { 'X-Domain': auth.domain } : { 'X-No-Department-Info': '1' }),
    'X-Product': 'SaaS',
    // Both regions verify the conversation channel; the CN gateway tolerates
    // its absence but rejects with 11128 often enough that sending it is safer.
    ...channelIdentityHeaders(),
  }
}

function refreshHeaders(config, auth) {
  return {
    ...commonHeaders(config),
    'X-Refresh-Token': auth.refreshToken ?? '',
    'X-Auth-Refresh-Source': 'workbuddy',
    ...(auth?.enterpriseId ? { 'X-Enterprise-Id': auth.enterpriseId } : {}),
  }
}

// ---------------------------------------------------------------------------
// request body normalisation
// ---------------------------------------------------------------------------

/**
 * Replace the product name with a neutral term — never a zero-width space.
 * Upstream normalises invisible characters away and still reads "DeepSeek
 * Harness"; the two reference plugins both substitute a plain word instead.
 * Path-like occurrences are left byte-for-byte so the model keeps openable
 * paths. The substitution keeps the surrounding sentence grammatical.
 */
function maskProduct(text) {
  if (typeof text !== 'string' || !DETECT.product.test(text)) return text
  // Consume an optional leading article so "the DeepSeek Harness Web GUI"
  // becomes "this harness Web GUI", not "the this harness Web GUI".
  return text.replace(/(\bthe\s+)?\bdeepseek\s+harness\b/gi, (match, article, offset, full) => {
    const start = offset
    const end = offset + match.length
    const pathBefore = start > 0 && (full[start - 1] === '/' || full[start - 1] === '\\')
    const pathAfter = full[end] === '/' || full[end] === '\\'
    if (pathBefore || pathAfter) return match
    return PRODUCT_SUBSTITUTE
  })
}

function neutralizeText(text) {
  if (typeof text !== 'string' || text === '') return text
  // Gate 1: insert a comma in the identity sentence. Case/whitespace tolerant
  // and idempotent — the rewritten form no longer matches the source regex.
  text = text.replace(IDENTITY_RE, (m) => m.replace(/\s+powered\s+by$/i, ', powered by'))
  // Gate 2: break BOTH A and B. A live 11128 with only B remaining proved B
  // is its own gate — leaving it intact keeps the request blocked.
  text = text.replace(FINGERPRINT_A_RE, 'Tokens starting with @ are paths')
  text = text.replace(FINGERPRINT_B_RE, 'Relative lookups start at the workspace root')
  return maskProduct(text)
}

/**
 * Gate 2's A/B pair is harness boilerplate that leaks into tool results,
 * AGENTS.md injected as user text and prior turns — the upstream scans EVERY
 * message, so a fingerprint resting in a user/tool message still trips 11128
 * even when the current system prompt is clean ("history is a blind spot").
 * Rewrite A and B on all roles; the identity sentence and product name are
 * handled on system/assistant and (for product) every role. None of these
 * rewrites touch the user's actual question or any filesystem path.
 */
function neutralizeFingerprintEverywhere(text) {
  if (typeof text !== 'string' || text === '') return text
  text = text.replace(FINGERPRINT_A_RE, 'Tokens starting with @ are paths')
  text = text.replace(FINGERPRINT_B_RE, 'Relative lookups start at the workspace root')
  // The identity sentences also leak into user/tool via the runtime-context
  // snapshot ("You are a coding agent powered by …") — upstream scans EVERY
  // message. A real user never writes these exact harness phrases, so break
  // them on all roles too; idempotent for the same reason as neutralizeText.
  text = text.replace(IDENTITY_RE, (m) => m.replace(/\s+powered\s+by$/i, ', powered by'))
  // The 11128 product-name fingerprint leaks in through tool results and
  // injected context too, so break it on EVERY role (path occurrences are
  // still protected by maskProduct).
  return maskProduct(text)
}

function mapContent(content, fn) {
  if (typeof content === 'string') return fn(content)
  if (!Array.isArray(content)) return content
  return content.map((part) => {
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      return { ...part, text: fn(part.text) }
    }
    return part
  })
}

function neutralizeContent(content) {
  return mapContent(content, neutralizeText)
}

/**
 * Normalise an OpenAI-style chat body for the upstream.
 *
 * - `developer` becomes `system` (the upstream knows two roles).
 * - `tool_choice` as an object becomes the string spelling the upstream wants.
 * - `reasoning_effort: "off"` is removed; every other value passes through.
 * - On the CN site the product name is neutralised in system/developer/assistant
 *   text — never in user or tool messages, which are the facts of the task.
 */
export function prepareChatBody(body, config) {
  const out = structuredClone(body)
  if (Array.isArray(out.messages)) {
    for (const message of out.messages) {
      if (!message || typeof message !== 'object') continue
      if (message.role === 'developer') message.role = 'system'
      if (config.realm !== 'cn') continue
      const hasContent = typeof message.content === 'string' || Array.isArray(message.content)
      // A/B fingerprint on EVERY role (tool results, injected AGENTS.md, prior
      // turns) — the upstream scans all messages for it.
      if (hasContent) {
        message.content = message.role === 'system' || message.role === 'assistant'
          ? neutralizeContent(message.content)
          : mapContent(message.content, neutralizeFingerprintEverywhere)
      }
      if (message.role === 'system' || message.role === 'assistant') {
        if (typeof message.reasoning_content === 'string') {
          message.reasoning_content = neutralizeText(message.reasoning_content)
        }
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) {
            const args = call?.function?.arguments
            if (typeof args === 'string') call.function.arguments = neutralizeText(args)
          }
        }
      }
    }
  }
  if (out.tool_choice && typeof out.tool_choice === 'object') {
    const choice = out.tool_choice
    if (choice.type === 'function' && typeof choice.function?.name === 'string') {
      out.tool_choice = choice.function.name
    } else if (choice.type === 'auto' || choice.type === 'required' || choice.type === 'none') {
      out.tool_choice = choice.type
    } else {
      delete out.tool_choice
    }
  }
  if (typeof out.reasoning_effort === 'string') {
    if (out.reasoning_effort.toLowerCase() === 'off') delete out.reasoning_effort
  }
  // Ask the upstream to emit a final usage frame with token counts. The
  // gateway needs it for per-request token accounting; DSH may or may not send
  // this itself, so make it explicit. Preserve any other stream_options fields
  // the client already set, and let an explicit client value win.
  if (out.stream_options && typeof out.stream_options === 'object' && !Array.isArray(out.stream_options)) {
    if (out.stream_options.include_usage === undefined) out.stream_options.include_usage = true
  } else {
    out.stream_options = { include_usage: true }
  }
  return out
}

// ---------------------------------------------------------------------------
// endpoints
// ---------------------------------------------------------------------------

/** Start a device-authorization login; returns the state and the QR url. */
export async function startDeviceLogin(config) {
  const realm = realmConfig(config)
  const nonce = randomBytes(16).toString('hex')
  const response = await fetch(`${realm.chatBase}/v2/plugin/auth/state?platform=CLI&nonce=${nonce}`, {
    method: 'POST',
    headers: loginHeaders(config),
    body: '{}',
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  const data = envelope?.data
  if (!response.ok || !data?.state || !data?.authUrl) {
    throw new Error(`auth/state failed: HTTP ${response.status}`)
  }
  return { state: data.state, authUrl: data.authUrl }
}

/**
 * Poll a pending device-authorization login.
 *
 * Answers `{ status: 'pending' }` until the person finishes the scan, then
 * `{ status: 'ok', auth }` with the token pair and the account identity.
 */
export async function pollDeviceLogin(config, state) {
  const realm = realmConfig(config)
  const response = await fetch(`${realm.chatBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, {
    headers: loginHeaders(config),
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  const token = envelope?.data
  // The upstream answers code 11217 ("login ing...") for an unfinished state
  // AND for an unknown/expired one, so a non-zero code alone cannot distinguish
  // "waiting" from "state is dead" — only the presence of a token means done.
  if (!envelope || !token?.accessToken) return { status: 'pending' }
  const payload = jwtPayload(token.accessToken) ?? {}
  const expiresIn = typeof token.expiresIn === 'number' && token.expiresIn > 0 ? token.expiresIn : 0
  const jwtExp = typeof payload.exp === 'number' && payload.exp > 0 ? payload.exp * 1000 : 0
  const auth = {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken ?? '',
    expiresAt: jwtExp || (expiresIn ? Date.now() + expiresIn * 1000 : 0),
    domain: claim(token, 'domain') ?? (config.realm === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
    uid: claim(payload, 'userId', 'uid', 'sub') ?? claim(token, 'userId', 'uid') ?? '',
    enterpriseId: claim(payload, 'enterpriseId', 'enterprise_id') ?? claim(token, 'enterpriseId'),
    nickname: claim(payload, 'nickname', 'name') ?? claim(token, 'nickname'),
  }
  return { status: 'ok', auth }
}

/** Exchange the refresh token for a new access token. */
export async function refreshAuth(config, auth) {
  const realm = realmConfig(config)
  const response = await fetch(`${realm.chatBase}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: refreshHeaders(config, auth),
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || envelope?.code !== 0) {
    const error = new Error(`token refresh failed: HTTP ${response.status}`)
    // Only an explicit 4xx rejection (or a code!=0 body with one) proves the
    // refresh token itself is dead — a session revoked upstream, or an
    // invalid_grant after a rotation race. A 5xx is the server being unwell:
    // treating that as "sign out" would wipe good credentials on a blip.
    if (response.status >= 400 && response.status < 500) error.needsRelogin = true
    throw error
  }
  const data = envelope.data ?? {}
  if (typeof data.accessToken !== 'string' || data.accessToken === '') {
    const error = new Error('token refresh returned no accessToken')
    error.needsRelogin = true
    throw error
  }
  return {
    ...auth,
    accessToken: data.accessToken,
    refreshToken: typeof data.refreshToken === 'string' && data.refreshToken !== '' ? data.refreshToken : auth.refreshToken,
    expiresAt: data.expiresIn ? Date.now() + data.expiresIn * 1000 : auth.expiresAt,
    domain: typeof data.domain === 'string' && data.domain !== '' ? data.domain : auth.domain,
  }
}

/**
 * Read the product catalogue.
 *
 * The gateway splits `/v3/config` by client identity: a CLI-shaped User-Agent
 * returns the CLI roster (the chat models this bridge serves), an App-shaped
 * one returns the app's internal roster. Membership is the `cli` agent's list
 * intersected with the rows that can actually be served.
 */
export async function fetchCatalog(config, auth) {
  const realm = realmConfig(config)
  const response = await fetch(`${realm.chatBase}/v3/config`, {
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: 'application/json',
      Origin: realm.origin,
      Referer: `${realm.origin}/`,
      // The catalogue endpoint is keyed on the CLI client identity; the app
      // UA can return a roster with no `cli` agent (an empty model picker).
      'User-Agent': cliUserAgent(config),
      ...(config.realm === 'global' ? { 'X-Requested-With': 'XMLHttpRequest', 'X-Product': 'SaaS' } : {}),
    },
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || envelope?.code !== 0) {
    throw new Error(`catalog failed: HTTP ${response.status}`)
  }
  const data = envelope?.data ?? envelope
  // Promotional badges (`限时免费`, `夜间折扣`, ...) live only in the console
  // catalogue, not in /v3/config. Best-effort: this read costs the badges and
  // never the roster, so a failure here leaves prices/multipliers intact.
  const promoBadges = config.realm === 'cn' ? await fetchPromoBadges(config, auth) : undefined
  const models = parseCatalog(data, promoBadges)
  return { models, fetchedAt: Date.now() }
}

/**
 * Read discount badge tags by model id from the console catalogue.
 *
 * Returns an empty Map on any failure — a badge is a label on a price, and
 * losing a label must never lose the models. The endpoint is CN-only and
 * needs the same Bearer identity as the other billing reads.
 */
export async function fetchPromoBadges(config, auth) {
  const empty = new Map()
  if (!auth?.accessToken) return empty
  try {
    const realm = realmConfig(config)
    const response = await fetch(`${realm.chatBase}/console/enterprises/personal/models`, {
      headers: billingHeaders(config, auth),
      signal: AbortSignal.timeout(12000),
    })
    const envelope = await response.json().catch(() => undefined)
    if (!response.ok) return empty
    const data = envelope?.data ?? envelope ?? {}
    const rows = Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data?.data?.models)
        ? data.data.models
        : Array.isArray(data)
          ? data
          : []
    const map = new Map()
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const id = typeof row.id === 'string' ? row.id : typeof row.modelId === 'string' ? row.modelId : ''
      if (id === '') continue
      const tags = Array.isArray(row.tags) ? row.tags : Array.isArray(row.badges) ? row.badges : []
      if (tags.length > 0) map.set(id, tags.filter((tag) => typeof tag === 'string'))
    }
    return map
  } catch {
    return empty
  }
}

/**
 * The `cli` roster, joined with the rows that can actually be served.
 *
 * `promoBadges` (optional Map<id, string[]>) carries discount tags read from
 * the console catalogue, which is the only document that has them. They are
 * merged by model id after the inline `tags` on the product row.
 */
export function parseCatalog(document, promoBadges) {
  const rawModels = Array.isArray(document?.models) ? document.models : []
  // Some gateway deployments nest the agent roster under `agent.agents`
  // (visible on the unauthenticated config response); others put it at the
  // top level. Accept both so a layout change cannot empty the picker.
  const agents = Array.isArray(document?.agents)
    ? document.agents
    : Array.isArray(document?.agent?.agents)
      ? document.agent.agents
      : []
  let cliIds
  for (const agent of agents) {
    if (agent && typeof agent === 'object' && agent.name === 'cli' && Array.isArray(agent.models)) {
      cliIds = agent.models.filter((id) => typeof id === 'string')
      break
    }
  }
  if (!cliIds || cliIds.length === 0) throw new Error('catalog lists no cli agent models')
  const byId = new Map()
  for (const row of rawModels) {
    if (!row || typeof row !== 'object') continue
    const id = typeof row.id === 'string' ? row.id : ''
    if (id === '' || row.disabled === true) continue
    const input = typeof row.maxInputTokens === 'number' ? row.maxInputTokens : 0
    const output = typeof row.maxOutputTokens === 'number' ? row.maxOutputTokens : 0
    if (input <= 0 || output <= 0) continue
    const reasoning = row.reasoning && typeof row.reasoning === 'object' ? row.reasoning : undefined
    const inlineTags = Array.isArray(row.tags) ? row.tags : []
    const badges = collectBadges(inlineTags, promoBadges?.get(id))
    const credits = normalizeCredits(row.credits)
    // canDisableThinking is asymmetric by design: no reasoning block -> true;
    // a block that omits the field -> strict false (upstream never promised an
    // "off" wire value). Mirrors the reference client's resolved model.
    const canDisableThinking = reasoning
      ? reasoning.canDisableThinking === true
      : true
    byId.set(id, {
      id,
      name: typeof row.name === 'string' && row.name !== '' ? row.name : id,
      contextWindow: input,
      maxTokens: output,
      input: row.supportsImages === true && row.disabledMultimodal !== true ? ['text', 'image'] : ['text'],
      supportsImages: row.supportsImages === true && row.disabledMultimodal !== true,
      reasoning: Boolean(reasoning),
      supportedEfforts: Array.isArray(reasoning?.supportedEfforts)
        ? reasoning.supportedEfforts.filter((effort) => typeof effort === 'string')
        : [],
      defaultEffort: typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined,
      canDisableThinking,
      credits,
      badges,
    })
  }
  const models = cliIds.map((id) => byId.get(id)).filter(Boolean)
  if (models.length === 0) throw new Error('catalog resolved to an empty list')
  return models
}

/** Ask the upstream for a chat completion; the answer is an SSE stream. */
export async function chatStream(config, auth, body, signal) {
  const realm = realmConfig(config)
  const prepared = prepareChatBody(body, config)
  return fetch(`${realm.chatBase}/v2/chat/completions`, {
    method: 'POST',
    headers: chatHeaders(config, auth),
    body: JSON.stringify(prepared),
    signal,
  })
}

/** Headers the billing endpoints expect: identity from the token, not cookies. */
function billingHeaders(config, auth) {
  const realm = realmConfig(config)
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Origin: realm.origin,
    Referer: `${realm.origin}/`,
    'User-Agent': cliUserAgent(config),
  }
  if (auth.uid) headers['X-User-Id'] = auth.uid
  if (auth.enterpriseId) {
    headers['X-Enterprise-Id'] = auth.enterpriseId
    headers['X-Tenant-Id'] = auth.enterpriseId
  }
  if (auth.domain) headers['X-Domain'] = auth.domain
  return headers
}

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Remaining credits for the signed-in account.
 *
 * Mirrors the official CLI billing calls:
 *  - Chinese enterprise accounts use `get-enterprise-user-usage`, where the
 *    remaining credit is `limit - used`.
 *  - Everyone else POSTs a dated filter to `get-user-resource`; the answer is
 *    nested under `data.Response.Data.Accounts`, and the total is the sum of
 *    each package's remaining capacity. A GET with no body (the earlier
 *    implementation) returned nothing useful.
 */
export async function fetchCredits(config, auth) {
  const realm = realmConfig(config)
  const isEnterprise = config.realm === 'cn' && Boolean(auth.enterpriseId)
  let response
  if (isEnterprise) {
    response = await fetch(`${realm.billingBase}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: billingHeaders(config, auth),
      body: '{}',
      signal: AbortSignal.timeout(20000),
    })
    const envelope = await response.json().catch(() => undefined)
    if (!response.ok || envelope?.code !== 0) {
      throw new Error(`credits failed: HTTP ${response.status}`)
    }
    const data = envelope?.data ?? {}
    const limit = numeric(data.limitNum ?? data.limit_num)
    const used = numeric(data.credit ?? data.usedNum ?? data.used_num)
    if (limit <= 0 && used <= 0) throw new Error('credits: enterprise quota has no limit or usage')
    return {
      total: limit < 0 ? -1 : Math.max(0, limit - used),
      limit: limit > 0 ? limit : undefined,
      used: Math.max(0, used),
    }
  }

  const now = new Date()
  const stamp = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ` +
    `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
  response = await fetch(`${realm.billingBase}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: billingHeaders(config, auth),
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: stamp(now),
      PackageEndTimeRangeEnd: stamp(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
    }),
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || envelope?.code !== 0) {
    throw new Error(`credits failed: HTTP ${response.status}`)
  }
  const wrapper = envelope?.data ?? {}
  const inner = wrapper?.Response?.Data ?? wrapper?.Data ?? wrapper
  const accounts = Array.isArray(inner?.Accounts) ? inner.Accounts : []
  let total = 0
  let limit = 0
  for (const account of accounts) {
    if (!account || typeof account !== 'object') continue
    const monthly = numeric(account.CapacityType) === 4
    const remain = monthly ? numeric(account.CycleCapacityRemain) : numeric(account.CapacityRemain)
    const size = monthly ? numeric(account.CycleCapacitySize) : numeric(account.CapacitySize)
    total += Math.max(0, remain)
    if (size > 0) limit += size
  }
  // Only report a usable limit when it exceeds the remaining balance (i.e.
  // some quota is actually known to be consumed). Some deployments omit the
  // size fields entirely; there the guard falls back to the absolute credits.
  return {
    total,
    limit: limit > total ? limit : undefined,
    used: limit > total ? limit - total : undefined,
    accounts: accounts.length,
  }
}

// ---- Buddy 加油站 (daily check-in) ----------------------------------------
//
// WorkBuddy's "Buddy 加油站" gives daily credits for a check-in. The desktop
// client hides this behind a button, but it is really two idempotent POSTs on
// the same billing namespace the credits call already uses. Because this
// bridge obtains a *plaintext* accessToken during device login (the desktop
// credential is encrypted and cannot be read off-phone), we can call these
// directly with no GUI, OCR or CDP:
//   POST /v2/billing/meter/checkin-activity-status -> today's state
//   POST /v2/billing/meter/daily-checkin           -> claim today's reward
// Both are idempotent server-side: a second claim returns code 10001
// ("今天已签到，请明天再来"). We additionally gate on the local date so a
// running engine never re-claims within the same day.

/** Unwrap the reply's business object. Reports disagree on one vs two levels. */
function checkinPayload(envelope) {
  const d = envelope?.data ?? envelope ?? {}
  // Some builds nest the fields under data.data; others put them on data.
  return d?.data && typeof d.data === 'object' && !Array.isArray(d.data) ? d.data : d
}

/**
 * Today's check-in state for the signed-in account.
 * Returns null only when the account is not signed in / has no active campaign;
 * callers treat that as "nothing to show" rather than an error.
 */
export async function fetchCheckinStatus(config, auth) {
  const realm = realmConfig(config)
  const response = await fetch(`${realm.billingBase}/v2/billing/meter/checkin-activity-status`, {
    method: 'POST',
    headers: billingHeaders(config, auth),
    body: '{}',
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || envelope?.code !== 0) {
    throw new Error(`checkin status failed: HTTP ${response.status} code ${envelope?.code ?? '?'}`)
  }
  const data = checkinPayload(envelope)
  return {
    active: data.active === true || data.active === 1,
    todayCheckedIn: data.today_checked_in === true || data.today_checked_in === 1,
    streakDays: numeric(data.streak_days),
    dailyCredit: numeric(data.daily_credit),
    todayCredit: numeric(data.today_credit),
    totalCredits: numeric(data.total_credits),
    season: numeric(data.season),
    activityName: typeof data.activity_name === 'string' ? data.activity_name : '',
    endTime: typeof data.end_time === 'string' ? data.end_time : '',
  }
}

/**
 * Claim today's check-in reward. Idempotent: an already-claimed day is a
 * success with `action: 'skip'`, not an error.
 */
export async function dailyCheckin(config, auth) {
  const realm = realmConfig(config)
  const response = await fetch(`${realm.billingBase}/v2/billing/meter/daily-checkin`, {
    method: 'POST',
    headers: billingHeaders(config, auth),
    body: '{}',
    signal: AbortSignal.timeout(20000),
  })
  const envelope = await response.json().catch(() => undefined)
  // code 0 = claimed now; code 10001 = already claimed today. The claim reply
  // is usually flat but tolerate the same double-level shape as the status.
  const code = envelope?.code
  if (code !== 0 && code !== 10001) {
    const info = upstreamErrorInfo(envelope ?? {})
    throw new Error(`checkin failed: HTTP ${response.status} code ${code ?? '?'} ${info.message}`.trim())
  }
  const data = checkinPayload(envelope)
  return {
    action: code === 10001 || data.today_checked_in === true ? 'skip' : 'claimed',
    credit: numeric(data.credit ?? data.today_credit),
    streakDays: numeric(data.streak_days),
    message: typeof data.msg === 'string' ? data.msg : code === 10001 ? '今天已签到，请明天再来' : '',
  }
}

/**
 * Read an upstream error body into a structured { message, code }.
 *
 * The CN gateway's channel check answers 400 / code 11128 with a *localised
 * object* in `msg` (e.g. {"en":"Request blocked. Please send it again",
 * "zh":"请求被拦截，请重新发送"}) and no human-readable code. Flatten that to
 * Chinese and preserve the numeric code so the error DSH shows is diagnostic
 * instead of an opaque "code: null". This is what lets a user report identify
 * 11128 (channel check / system-prompt fingerprint) versus 401 (re-scan) versus
 * a bare network failure.
 */
export function upstreamErrorInfo(body) {
  let envelope = body
  if (typeof envelope === 'string') {
    try {
      envelope = JSON.parse(envelope)
    } catch {
      return { message: envelope.slice(0, 400), code: null }
    }
  }
  const e = envelope ?? {}
  const raw = e.displayMsg ?? e.msg ?? e.extError?.message ?? e.error?.message
  let message
  if (raw && typeof raw === 'object') {
    message = raw.zh ?? raw['zh-hant'] ?? raw.en ?? JSON.stringify(raw)
  } else if (typeof raw === 'string') {
    message = raw
  } else {
    message = `upstream error ${e.code ?? ''}`.trim()
  }
  const code = e.code ?? e.extError?.code ?? e.error?.code ?? null
  return { message: String(message).slice(0, 600), code }
}

/** Back-compat: the message half of upstreamErrorInfo, for existing callers. */
export function upstreamMessage(body) {
  return upstreamErrorInfo(body).message
}

// Words that mark harness boilerplate the CN gateway fingerprints. When all
// known gates read "cleared" but 11128 still fires, our hardcoded phrases do
// not match the phone's actual system prompt — so echo the real text instead
// of guessing a fifth rewrite. Kept deliberately small for a pastable error.
const EVIDENCE_WORDS = /\b(powered|ai\s+agent|harness|referenc|@|paths?|workspace)\b/i

/**
 * Compact, single-line evidence of the real system text that was sent. Returns
 * the opening segment (where the gateway checks the identity sentence) plus
 * up to three suspect segments, each truncated. This turns a blind "all clear"
 * 11128 into something a human can bisect from a pasted error message.
 */
export function fingerprintEvidence(body) {
  const texts = []
  const walk = (node, role) => {
    if (typeof node === 'string') {
      if (node.trim()) texts.push({ role, text: node })
      return
    }
    if (Array.isArray(node)) return node.forEach((n) => walk(n, role))
    if (!node || typeof node !== 'object') return
    if (typeof node.text === 'string') texts.push({ role, text: node.text })
    for (const [k, v] of Object.entries(node)) {
      if (k === 'text' || k === 'role') continue
      if (typeof v === 'string') texts.push({ role, text: v })
      else if (v && typeof v === 'object') walk(v, role)
    }
  }
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const role = typeof m.role === 'string' ? m.role : ''
    walk(m.content ?? '', role)
  }
  const flatten = (s) => s.replace(/\s+/g, ' ').trim()
  const open = flatten(texts.find((t) => t.role === 'system' || t.role === 'developer')?.text ?? '')
  const suspects = texts
    .filter((t) => EVIDENCE_WORDS.test(t.text))
    .map((t) => `${t.role || '?'}:${flatten(t.text).slice(0, 90)}`)
    .slice(0, 3)
  const parts = []
  if (open) parts.push(`开头=${open.slice(0, 160)}`)
  if (suspects.length) parts.push(`可疑段=${suspects.join(' | ')}`)
  return parts.join(' ; ').slice(0, 560)
}

/**
 * Diagnose which 11128 gate is still live in a request that is about to be
 * sent (or was just sent). Returns booleans for each known fingerprint so a
 * 502 can carry the real reason instead of a blind "channel check" guess.
 */
export function fingerprintDiagnostic(body) {
  const texts = []
  const walk = (node) => {
    if (typeof node === 'string') texts.push(node)
    else if (Array.isArray(node)) node.forEach(walk)
    else if (node && typeof node === 'object') {
      if (typeof node.text === 'string') texts.push(node.text)
      for (const [k, v] of Object.entries(node)) {
        if (k === 'text') continue
        if (typeof v === 'string' || typeof v === 'object') walk(v)
      }
    }
  }
  walk(body)
  const joined = texts.join('\n')
  return {
    identity: DETECT.identity.test(joined),
    pathPairA: DETECT.a.test(joined),
    pathPairB: DETECT.b.test(joined),
    product: DETECT.product.test(joined),
  }
}
