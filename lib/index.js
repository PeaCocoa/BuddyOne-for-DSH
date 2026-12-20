// dsh-workbuddy-bridge-go — host half.
//
// What it does, in one paragraph: it signs in to WorkBuddy with a device
// authorization (a QR code the person scans with WeChat), reads the account's
// live model catalogue, serves those models from a local OpenAI-compatible
// endpoint on 127.0.0.1, and declares that endpoint to DeepSeek Harness as
// the `workbuddy` provider — so the models show up in the model picker without
// anybody configuring a provider by hand.
//
// Why device authorization and not the desktop app's credential file (which is
// what the official bridge reads): this plugin is built for DSH-Go, where the
// engine runs on the phone inside its own Ubuntu image. There is no WorkBuddy
// desktop app there, so the desktop credential file does not exist and its
// at-rest key cannot be derived.
//
// The DSH-Go native surface (a panel, two composer capsules) is optional: when
// the host has no `dshGo` bridge — a plain DSH install — the plugin still
// serves the endpoint and still declares the provider.

import { clearAuth, ensureAuth, loadAuth, saveAuth } from './auth.js'
import { DEFAULTS, loadConfig, realmConfig, saveConfig } from './config.js'
import { evaluateGuard, guardBadge } from './guard.js'
import { createGateway } from './gateway.js'
import { clearProviderBlock, registerLiveProvider, writeProviderBlock } from './patch.js'
import { dailyCheckin, fetchCatalog, fetchCheckinStatus, fetchCredits, pollDeviceLogin, startDeviceLogin } from './upstream.js'
import { aggregateByModel, createUsageTracker, recentUsage } from './usage.js'
import { actions, button, callout, channelConfigText, keyValue, kv, localize, stack, text } from './views.js'

export const name = 'dsh-workbuddy-bridge-go'

// Cordis gates every service behind an inject declaration: reading `ctx.settings`
// without it throws `cannot get property "settings" without inject`. The settings
// service is part of DSH's base bundle, so it is always present in a normal
// profile. `llm` is declared too so a future adapter-based registration can be
// added without another reload; neither is used before boot.
export const inject = ['settings']

const CATALOG_INTERVAL_MS = 15 * 60 * 1000
const CREDITS_INTERVAL_MS = 5 * 60 * 1000
const CHECKIN_INTERVAL_MS = 30 * 60 * 1000

export function apply(ctx) {
  let config = loadConfig()
  const state = {
    models: [],
    account: undefined,
    credits: undefined,
    checkin: undefined,
    checkinBusy: false,
    lastCheckinDate: undefined,
    catalogError: undefined,
    pendingLogin: undefined,
    authExpired: undefined,
    providerSync: { state: 'pending' },
    port: config.port,
  }
  const timers = []
  const logger = ctx?.logger ?? console

  // Credits and check-in capsules are only meaningful once signed in, and a
  // plugin may expose at most two composer capsules. We register exactly those
  // two handlers while a credential exists and unregister them on sign-out, so
  // before login the capsules stay hidden (sign-in lives in the panel). A
  // side-effect of `on()` registration is how DSH decides a capsule is `ready`.
  // Assigned by the dshGo injection below; a no-op until that runs.
  let syncCapsules = () => {}

  const log = (entry) => {
    try {
      logger.info?.(`[dsh-workbuddy-bridge-go] ${JSON.stringify(entry)}`)
    } catch {
      /* logging must never break the bridge */
    }
  }

  // ---- catalogue ---------------------------------------------------------

  const getModels = () => state.models

  // Wrapper around ensureAuth that notices when a refresh has just cleared a
  // dead credential, so the panels can say "your sign-in expired, scan again"
  // instead of silently flipping to "signed out" with no explanation.
  async function ensureAuthTracked() {
    const before = loadAuth(config.realm)
    const auth = await ensureAuthTracked()
    if (before && !auth) {
      state.authExpired = { nickname: before.nickname, uid: before.uid, at: Date.now() }
      logger.info?.({
        event: 'auth_expired',
        account: before.nickname ?? before.uid ?? null,
        note: 'refresh rejected by upstream; credential cleared, re-scan required',
      })
    } else if (auth && state.authExpired) {
      state.authExpired = undefined
    }
    return auth
  }

  // Sign-in state comes from the credential on disk, never from a successful
  // catalogue fetch. The web login page may run in a different process from
  // the panel (e.g. a leftover CLI gateway), and a catalogue fetch can fail on
  // a phone for network/upstream reasons; neither should ever make a signed-in
  // account look "signed out". Reading the shared file keeps every view honest.
  function currentIdentity() {
    const auth = loadAuth(config.realm)
    return auth ? { uid: auth.uid, nickname: auth.nickname } : undefined
  }

  // Push the provider into llm-pi-ai's volatile settings so the routes register
  // in the running process. `ctx.settings` is the settings service (same object
  // the web Models page calls); its `mutate` writes the `llm-pi-ai` section and
  // updates the live config without a restart. Returns a short status for logs.
  async function syncLiveProvider() {
    const result = await registerLiveProvider(ctx?.settings, config, state.models)
    if (result.startsWith('failed')) log({ event: 'live_provider_failed', message: result })
    return result
  }

  async function refreshCatalog({ announce = false } = {}) {
    const auth = await ensureAuthTracked()
    if (!auth) {
      state.models = []
      state.account = undefined
      state.catalogError = 'not signed in'
      return
    }
    // The credential exists: the account is signed in regardless of what the
    // catalogue fetch does below.
    state.account = { uid: auth.uid, nickname: auth.nickname }
    try {
      const catalog = await fetchCatalog(config, auth)
      state.models = catalog.models
      state.catalogError = undefined
      // Two writes, both required:
      //  - the patch file persists the provider across a restart;
      //  - the settings service updates llm-pi-ai's LIVE volatile config, which
      //    is what actually registers the routes and fills the model picker.
      //    llm-pi-ai is mounted dormant until a `llm-pi-ai` settings section
      //    names providers — this is the same path the web Models page uses.
      state.providerSync = writeProviderBlock(config, state.models)
      state.providerLive = await syncLiveProvider()
      log({
        event: 'catalog',
        models: state.models.length,
        provider: state.providerSync.state,
        live: state.providerLive,
      })
    } catch (error) {
      const raw = String(error?.message ?? error)
      state.catalogError = /HTTP 401/.test(raw)
        ? `${raw}（登录已失效，请重新扫码）`
        : raw
      log({ event: 'catalog_failed', message: state.catalogError })
    }
  }

  async function refreshCredits() {
    const auth = await ensureAuthTracked()
    if (!auth) return
    try {
      const credits = await fetchCredits(config, auth)
      state.credits = credits
    } catch (error) {
      log({ event: 'credits_failed', message: String(error?.message ?? error) })
    }
  }

  // ---- Buddy 加油站 / daily check-in -------------------------------------

  // Local calendar day in the phone's own timezone. Used only as an idempotency
  // guard so a long-running engine does not re-POST the claim endpoint every
  // tick. The server is idempotent too (code 10001); this just avoids needless
  // traffic. Keyed by realm so switching site can claim each once.
  const todayKey = () => {
    const d = new Date()
    return `${config.realm}:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  async function refreshCheckin() {
    const auth = await ensureAuthTracked()
    if (!auth) {
      state.checkin = undefined
      return
    }
    try {
      state.checkin = await fetchCheckinStatus(config, auth)
    } catch (error) {
      log({ event: 'checkin_status_failed', message: String(error?.message ?? error) })
    }
  }

  // One shared claim routine for the capsule, the panel button and the daily
  // auto-run. `auto` suppresses toasts (the background run must be silent).
  async function claimCheckin({ auto = false } = {}) {
    const auth = await ensureAuthTracked()
    if (!auth) return { ok: false, reason: 'not signed in' }
    if (state.checkinBusy) return { ok: false, reason: 'busy' }
    const key = todayKey()
    if (state.lastCheckinDate === key) {
      return { ok: true, reason: 'already-claimed-today', credit: 0 }
    }
    state.checkinBusy = true
    try {
      const result = await dailyCheckin(config, auth)
      state.lastCheckinDate = key
      // A claim updates both the check-in state and the balance.
      await Promise.allSettled([refreshCheckin(), refreshCredits()])
      log({ event: 'checkin', action: result.action, credit: result.credit, auto })
      return { ok: true, ...result }
    } catch (error) {
      const message = String(error?.message ?? error)
      log({ event: 'checkin_failed', message, auto })
      return { ok: false, reason: message }
    } finally {
      state.checkinBusy = false
    }
  }

  // Best-effort daily auto check-in. Fires shortly after sign-in and then on a
  // slow tick; the local-date guard makes repeated calls free. Never throws.
  async function autoCheckin() {
    const auth = await ensureAuthTracked()
    if (!auth) return
    if (state.lastCheckinDate === todayKey()) return
    if (state.checkin?.todayCheckedIn) {
      // Already claimed today (e.g. in the desktop client) — don't double-post.
      state.lastCheckinDate = todayKey()
      return
    }
    await claimCheckin({ auto: true })
  }

  // ---- login -------------------------------------------------------------

  async function beginLogin() {
    const started = await startDeviceLogin(config)
    state.pendingLogin = started
    return started
  }

  async function finishLogin(stateId) {
    const result = await pollDeviceLogin(config, stateId)
    if (result.status === 'ok') await onAuthenticated(result.auth)
    return result
  }

  // One place that commits a successful scan. Called both by the gateway's
  // background poll (web login page) and by the panel's own poll loop; the
  // plugin panel must not be the only path that can save a credential.
  async function onAuthenticated(auth) {
    saveAuth(config.realm, auth)
    state.pendingLogin = undefined
    syncCapsules(true) // signed in: show the credits + check-in capsules
    await refreshCatalog({ announce: true })
    await refreshCredits()
    await refreshCheckin()
    await autoCheckin()
  }

  // The panel action hands the authUrl to DSH-Go (a link, a custom tab, ...).
  // Nothing else polls that state — the gateway only polls states created by
  // its own /admin/login — so the panel needs its own background poll or the
  // scan can never land a credential. One shared loop serves both panel entry
  // points; a new login replaces the old one.
  let panelPoll = null
  function watchPanelLogin(stateId) {
    if (panelPoll) clearInterval(panelPoll)
    panelPoll = setInterval(async () => {
      try {
        const result = await pollDeviceLogin(config, stateId)
        if (result.status === 'ok') {
          clearInterval(panelPoll)
          panelPoll = null
          await onAuthenticated(result.auth)
        }
      } catch (error) {
        log({ event: 'panel_login_poll_failed', message: String(error?.message ?? error) })
      }
    }, 2000)
    panelPoll.unref?.()
    timers.push(panelPoll)
  }

  // ---- per-request usage ledger ------------------------------------------
  // Reads the live balance for a before/after delta; overlapping chats are
  // recorded with tokens but no credit delta. All local and best-effort.
  const usageTracker = createUsageTracker({
    readBalance: async () => {
      const auth = await ensureAuthTracked()
      if (!auth) return undefined
      const credits = await fetchCredits(config, auth)
      return credits?.total
    },
  })

  // ---- browser Client UI data plane --------------------------------------
  // The original DSH Web/Desktop renders a Client half in the browser, which
  // cannot hold the shared API key. These callbacks give the gateway a key-free
  // read-only snapshot and an action dispatcher for that panel. No key is ever
  // included in a snapshot; the copy action returns it only to the local page.
  function getUiSnapshot() {
    const account = currentIdentity() ?? state.account
    const guard = evaluateGuard(config.creditGuard, state.credits)
    const ledger = usageTracker.snapshot()
    const agg = aggregateByModel(ledger.records)
    return {
      plugin: 'dsh-workbuddy-bridge-go',
      version: '0.2.1',
      endpoint: `http://127.0.0.1:${state.port}/v1`,
      realm: config.realm,
      signedIn: Boolean(account),
      account: account?.nickname ?? account?.uid ?? null,
      models: state.models.length,
      credits: state.credits?.total,
      creditLimit: state.credits?.limit,
      creditUsage: guard.usage,
      creditGuard: config.creditGuard?.enabled === false
        ? 'off'
        : guard.blocked ? 'block' : guard.warn ? 'warn' : 'ok',
      guardReason: guard.blocked || guard.warn ? guard.reason : null,
      checkin: state.checkin
        ? {
            active: state.checkin.active,
            todayCheckedIn: Boolean(state.checkin.todayCheckedIn),
            streakDays: state.checkin.streakDays ?? 0,
            todayCredit: state.checkin.todayCredit ?? 0,
            dailyCredit: state.checkin.dailyCredit ?? 0,
          }
        : null,
      usage: {
        totalRequests: ledger.records.length,
        byModel: agg.map((g) => ({
          model: g.model,
          requests: g.requests,
          totalTokens: g.totalTokens,
          creditsUsed: g.creditsUsed,
          creditsPerMillion: g.creditsPerMillion ?? null,
        })),
        recent: recentUsage(ledger.records, 20).map((r) => ({
          at: r.at,
          model: r.model,
          totalTokens: r.totalTokens,
          creditsUsed: r.creditsUsed ?? null,
        })),
      },
    }
  }

  async function uiAction(action, input) {
    switch (action) {
      case 'login': {
        const started = await beginLogin()
        return { authUrl: started.authUrl, state: started.state }
      }
      case 'login-status': {
        const auth = await ensureAuthTracked()
        return { signedIn: Boolean(auth), account: auth?.nickname ?? auth?.uid ?? null }
      }
      case 'checkin': {
        const result = await claimCheckin()
        return { ok: result.ok, credit: result.credit ?? 0, reason: result.reason ?? null }
      }
      case 'refresh':
        await Promise.allSettled([refreshCatalog({ announce: false }), refreshCredits(), refreshCheckin()])
        return { ok: true }
      case 'copy-config':
        return { text: channelConfigText(`http://127.0.0.1:${state.port}/v1`, config.apiKey) }
      case 'copy-key':
        return { text: config.apiKey }
      case 'switch-site': {
        config = saveConfig({ realm: config.realm === 'cn' ? 'global' : 'cn' })
        state.models = []
        await refreshCatalog({ announce: false })
        return { ok: true, realm: config.realm }
      }
      default:
        throw new Error(`unknown ui action: ${String(action)}`)
    }
  }

  // ---- the local OpenAI-compatible endpoint -------------------------------

  const gateway = createGateway({
    config,
    ensureAuth: ensureAuthTracked,
    getModels,
    log,
    startLogin: beginLogin,
    pollLogin: finishLogin,
    onAuthenticated,
    // Guard reads the cached balance (refreshed every 5 min and on sign-in),
    // so a chat never pays an extra billing round trip just to be checked.
    guardCheck: async () => evaluateGuard(config.creditGuard, state.credits),
    usageTracker,
    getUiSnapshot,
    uiAction,
  })

  // The harness route authenticates with a bearer token. The bridge owns that
  // token, so it is published through the environment the route reads; the
  // harness credential store is the durable copy.
  process.env.WORKBUDDY_PROXY_KEY = config.apiKey

  let disposed = false

  async function boot() {
    try {
      state.port = await gateway.listen(config.port)
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
      state.port = await gateway.listen(0)
      config = saveConfig({ port: state.port })
      log({ event: 'port_fallback', port: state.port })
    }
    process.env.WORKBUDDY_PROXY_KEY = config.apiKey
    log({
      event: 'listening',
      port: state.port,
      base: `http://127.0.0.1:${state.port}/v1`,
      realm: config.realm,
      apiKey: config.apiKey,
    })
    await refreshCatalog()
    await refreshCredits()
    await refreshCheckin()
    await autoCheckin()
    // The context may have been disposed while those awaits were in flight
    // (fast unload, or a test). Never leave timers behind after disposal.
    if (disposed) {
      void gateway.close()
      return
    }
    timers.push(setInterval(() => void refreshCatalog(), CATALOG_INTERVAL_MS))
    timers.push(setInterval(() => void refreshCredits(), CREDITS_INTERVAL_MS))
    // Check-in: refresh availability on the slow tick and attempt a claim once
    // a day. The local-date guard keeps this idempotent across ticks/restarts.
    timers.push(setInterval(() => void autoCheckin(), CHECKIN_INTERVAL_MS))
  }

  void boot().catch((error) => log({ event: 'boot_failed', message: String(error?.message ?? error) }))

  // ---- DSH-Go native surface ---------------------------------------------

  ctx.inject?.(['dshGo'], (scoped) => {
    const service = scoped.dshGo
    if (!service) return

    const panelView = (locale) => {
      const realm = realmConfig(config)
      const account = currentIdentity() ?? state.account
      const label = (zh, en) => localize({ zh, en }, locale)
      const endpoint = `http://127.0.0.1:${state.port}/v1`
      const rows = [
        kv(label('站点', 'Site'), localize(realm.label, locale)),
        kv(
          label('账号', 'Account'),
          state.authExpired
            ? label(
                `登录已失效（${state.authExpired.nickname ?? state.authExpired.uid ?? '原账号'}）`,
                `sign-in expired (${state.authExpired.nickname ?? state.authExpired.uid ?? 'previous account'})`,
              )
            : account?.nickname ?? account?.uid ?? label('未登录', 'signed out'),
        ),
        kv(label('模型数', 'Models'), String(state.models.length)),
        kv(label('接口', 'Endpoint'), endpoint),
      ]
      // Credits, credit guard and Buddy-station check-in now live in the
      // dedicated "Usage" panel. Keep this panel about account/channel setup.
      const children = [
        keyValue(rows),
        state.authExpired
          ? callout(
              label(
                '登录已失效：上游已拒绝续期（常见原因是会话被吊销，如在别处重新登录）。请点「扫码登录」重新登录，积分与模型会自动恢复。',
                'Sign-in expired: upstream rejected the token refresh (often because the session was revoked by signing in elsewhere). Tap "Sign in" to scan again — models and credits recover automatically.',
              ),
              { tone: 'error' },
            )
          : null,
        callout(
          label(
            '在 DSH「设置 › 模型 › 添加渠道」里选 OpenAI，Base URL 填上面接口，API Key 用「复制地址+Key」填入。网关会校验 Key，别留空。发消息偶发「请求被拦截」时会自动重试。',
            'In DSH Settings > Models > Add channel, pick OpenAI, use the endpoint above as Base URL, and fill the API Key via "Copy URL+Key". The key is checked — do not leave it empty. Transient "request blocked" errors are retried automatically.',
          ),
          { tone: 'info' },
        ),
        state.catalogError ? callout(state.catalogError, { tone: 'warn' }) : null,
        actions([
          button(label('复制地址+Key', 'Copy URL+Key'), 'copy-config'),
          button(label('仅复制 Key', 'Copy key'), 'copy-key'),
          button(label('扫码登录', 'Sign in'), 'login'),
          button(label('刷新', 'Refresh'), 'refresh'),
          button(label('切换站点', 'Switch site'), 'switch-site'),
        ]),
      ]
      return stack(children.filter(Boolean))
    }

    // Usage panel: credits, check-in, recent per-request spend and the average
    // credit cost per million tokens by model. All figures are local, recorded
    // on a best-effort basis by the usage ledger.
    const usagePanelView = (locale) => {
      const label = (zh, en) => localize({ zh, en }, locale)
      const account = currentIdentity() ?? state.account
      const rows = [
        kv(label('账号', 'Account'), account?.nickname ?? account?.uid ?? label('未登录', 'signed out')),
      ]
      if (state.credits?.total !== undefined) {
        const balance = String(state.credits.total)
        const guard = evaluateGuard(config.creditGuard, state.credits)
        rows.push(
          kv(
            label('剩余积分', 'Credits'),
            guard.usage !== undefined
              ? `${balance} / ${state.credits.limit ?? '?'}（已用 ${Math.round(guard.usage * 100)}%）`
              : balance,
          ),
        )
        if (config.creditGuard?.enabled !== false) {
          rows.push(
            kv(label('积分守护', 'Credit guard'), guardBadge(config.creditGuard, state.credits) || label('正常', 'ok')),
          )
        }
      }
      if (state.checkin) {
        if (!state.checkin.active) {
          rows.push(kv(label('签到', 'Check-in'), label('当前未开放', 'not active')))
        } else {
          rows.push(
            kv(label('今日签到', 'Check-in today'), state.checkin.todayCheckedIn ? label('已签到', 'done') : label('未签到', 'not yet')),
          )
          rows.push(kv(label('连续签到', 'Streak'), `${state.checkin.streakDays} ${label('天', 'days')}`))
          rows.push(kv(label('今日积分', 'Today credit'), `+${state.checkin.todayCredit}`))
        }
      }

      const children = [keyValue(rows)]

      // Per-model cost per million tokens.
      const ledger = usageTracker.snapshot()
      const agg = aggregateByModel(ledger.records)
      if (agg.length > 0) {
        const perModel = agg
          .filter((g) => g.creditsPerMillion !== undefined)
          .map((g) => kv(g.model, `${g.creditsPerMillion} ${label('积分/百万Token', 'cr/MTok')} · ${g.requests} ${label('次', 'req')}`))
        if (perModel.length > 0) {
          children.push(text(label('各模型每百万 Token 消耗（本地实测余额差均值）', 'Cost per million tokens by model (local balance-delta average)')))
          children.push(keyValue(perModel))
        }
      } else {
        children.push(callout(label('还没有用量记录。完成一次对话后，这里会显示各模型的每百万 Token 积分消耗。', 'No usage yet. After one chat, per-model cost per million tokens appears here.'), { tone: 'info' }))
      }

      // Recent conversations.
      const recent = recentUsage(ledger.records, 20)
      if (recent.length > 0) {
        children.push(text(label('最近对话消耗（并发时不记积分）', 'Recent chats (credits skipped while concurrent)')))
        const recentRows = recent.map((r) => {
          const when = new Date(r.at).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', { hour12: false })
          const credits = typeof r.creditsUsed === 'number' ? `${r.creditsUsed}` : label('未计', 'n/a')
          const tokens = r.totalTokens || (r.promptTokens ?? 0) + (r.completionTokens ?? 0)
          return kv(`${when} · ${r.model || '?'}`, `${tokens} tok · ${credits} ${label('积分', 'cr')}`)
        })
        children.push(keyValue(recentRows))
      }

      const g = evaluateGuard(config.creditGuard, state.credits)
      if (g.blocked) children.push(callout(g.reason, { tone: 'error' }))
      else if (g.warn) children.push(callout(g.reason, { tone: 'warn' }))

      children.push(
        actions([
          button(label('签到领积分', 'Check in'), 'checkin'),
          button(label('刷新', 'Refresh'), 'refresh-usage'),
        ]),
      )
      return stack(children.filter(Boolean))
    }

    service.panel('workbuddy', {
      view: (scope, caps) => panelView(caps?.locale ?? 'zh'),
      data: (scope, emit) => {
        let lastSignedIn = Boolean(currentIdentity())
        const publish = () => {
          // Read the credential file, not the in-memory copy: a CLI `login` in
          // a separate process writes the token without touching our state.
          const identity = currentIdentity()
          const signedIn = Boolean(identity)
          // Keep the composer capsules in sync with the on-disk credential so a
          // CLI login/logout in another process also shows/hides them.
          syncCapsules(signedIn)
          const guard = evaluateGuard(config.creditGuard, state.credits)
          emit({
            models: state.models.length,
            signedIn,
            account: identity?.nickname ?? identity?.uid ?? '',
            realm: config.realm,
            checkedIn: Boolean(state.checkin?.todayCheckedIn),
            streak: state.checkin?.streakDays ?? 0,
            credits: state.credits?.total,
            creditGuard: config.creditGuard?.enabled === false ? 'off' : guard.blocked ? 'block' : guard.warn ? 'warn' : 'ok',
          })
        }
        const tick = async () => {
          const signedIn = Boolean(currentIdentity())
          // The standalone CLI login saves a credential but never tells this
          // process, so the catalogue and credits would stay empty until the
          // 15-minute timer. Detect the signed-out -> signed-in transition and
          // pull both now, so models and balance appear within seconds.
          if (signedIn && !lastSignedIn) {
            lastSignedIn = true
            try {
              await refreshCatalog({ announce: true })
              await refreshCredits()
              await refreshCheckin()
              await autoCheckin()
            } catch (error) {
              log({ event: 'post_login_refresh_failed', message: String(error?.message ?? error) })
            }
          } else if (!signedIn) {
            lastSignedIn = false
          }
          publish()
        }
        publish()
        const timer = setInterval(() => void tick(), 5000)
        return () => clearInterval(timer)
      },
      actions: {
        login: async () => {
          try {
            const started = await beginLogin()
            watchPanelLogin(started.state)
            return { type: 'link', url: started.authUrl }
          } catch (error) {
            return { type: 'toast', text: String(error?.message ?? error).slice(0, 40) }
          }
        },
        'copy-config': async () => {
          // Copy the exact fields the DSH-Go "Add channel" form needs. The key
          // is never rendered into the view (so it cannot be screenshotted or
          // cached in panel state) — it only travels to the clipboard, once.
          const endpoint = `http://127.0.0.1:${state.port}/v1`
          return { type: 'copy', text: channelConfigText(endpoint, config.apiKey) }
        },
        'copy-key': async () => {
          return { type: 'copy', text: config.apiKey }
        },
        checkin: async () => {
          const result = await claimCheckin()
          if (!result.ok) {
            return { type: 'toast', text: String(result.reason ?? '签到失败').slice(0, 40) }
          }
          if (result.action === 'claimed') {
            return { type: 'toast', text: `签到成功 +${result.credit} 积分` }
          }
          if (result.reason === 'already-claimed-today' || result.action === 'skip') {
            return { type: 'toast', text: '今天已签到' }
          }
          return { type: 'refresh', id: 'workbuddy' }
        },
        refresh: async () => {
          await refreshCatalog({ announce: true })
          await refreshCredits()
          await refreshCheckin()
          return { type: 'refresh', id: 'workbuddy' }
        },
        'switch-site': async () => {
          const next = config.realm === 'cn' ? 'global' : 'cn'
          config = saveConfig({ realm: next })
          state.models = []
          await refreshCatalog({ announce: true })
          return { type: 'refresh', id: 'workbuddy' }
        },
      },
    })

    // The dedicated Usage panel: credits, check-in and per-request spend.
    service.panel('usage', {
      view: (scope, caps) => usagePanelView(caps?.locale ?? 'zh'),
      data: (scope, emit) => {
        const publish = () => {
          const ledger = usageTracker.snapshot()
          emit({
            records: ledger.records.length,
            credits: state.credits?.total,
            checkedIn: Boolean(state.checkin?.todayCheckedIn),
            streak: state.checkin?.streakDays ?? 0,
          })
        }
        publish()
        const timer = setInterval(publish, 5000)
        return () => clearInterval(timer)
      },
      actions: {
        checkin: async () => {
          if (!currentIdentity()) {
            return { type: 'toast', text: localize({ zh: '请先扫码登录', en: 'sign in first' }, 'zh') }
          }
          const result = await claimCheckin()
          if (result.action === 'claimed') return { type: 'toast', text: `签到成功 +${result.credit} 积分` }
          if (result.ok && (result.action === 'skip' || result.reason === 'already-claimed-today')) {
            return { type: 'toast', text: '今天已签到' }
          }
          return { type: 'toast', text: String(result.reason ?? '签到失败').slice(0, 40) }
        },
        'refresh-usage': async () => {
          await Promise.allSettled([refreshCredits(), refreshCheckin()])
          return { type: 'refresh', id: 'usage' }
        },
      },
    })

    // A capsule is `ready` only while its on() handler is registered. The two
    // capsules (credits + check-in) are registered together while signed in and
    // removed together on sign-out; before login neither is useful, so both
    // stay hidden and sign-in is reached from the panel. This also respects the
    // hard limit of two composer capsules per plugin.
    const creditsHandler = async () => {
      await refreshCredits()
      const total = state.credits?.total
      return {
        type: 'toast',
        text:
          total === undefined
            ? localize({ zh: '积分读取失败', en: 'credits unavailable' }, 'zh')
            : `${total}`,
      }
    }

    // One-tap daily check-in. Reports the claimed/already-claimed state; the
    // panel keeps the richer streak/credit detail.
    const checkinHandler = async () => {
      if (!currentIdentity()) {
        return { type: 'toast', text: localize({ zh: '请先扫码登录', en: 'sign in first' }, 'zh') }
      }
      const result = await claimCheckin()
      if (result.action === 'claimed') {
        return { type: 'toast', text: `签到成功 +${result.credit} 积分` }
      }
      if (result.ok && (result.action === 'skip' || result.reason === 'already-claimed-today')) {
        return { type: 'toast', text: '今天已签到' }
      }
      return { type: 'toast', text: String(result.reason ?? '签到失败').slice(0, 40) }
    }

    let unregisterCapsules = null
    syncCapsules = (show) => {
      if (show && !unregisterCapsules) {
        const offCredits = service.on('wb-credits', creditsHandler)
        const offCheckin = service.on('wb-checkin', checkinHandler)
        unregisterCapsules = () => {
          offCredits?.()
          offCheckin?.()
        }
      } else if (!show && unregisterCapsules) {
        unregisterCapsules()
        unregisterCapsules = null
      }
    }
    syncCapsules(Boolean(currentIdentity()))
  })

  // ---- teardown ----------------------------------------------------------

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of timers) clearInterval(timer)
    syncCapsules(false)
    void gateway.close()
    // The live settings route disappears on the next engine restart; only the
    // patch file is cleared here, since `settings.mutate` has no confirmed
    // remove op and a wrong one could corrupt the user's provider dict.
    clearProviderBlock()
  }

  try {
    ctx.effect?.(() => dispose)
  } catch {
    /* the context may already be disposed; dispose by hand below */
    dispose()
  }
}

/** Exposed for the CLI and for tests: the pieces a caller may want to poke. */
export { clearAuth, ensureAuth, loadAuth, saveAuth, loadConfig, saveConfig, DEFAULTS }
