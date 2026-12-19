// Paths, defaults and the small on-disk store.
//
// Everything lives under the DSH home so a phone install (PRoot/Ubuntu) and a
// desktop install behave the same: the plugin owns `~/.dsh/workbuddy-bridge-go/`
// and nothing else. The only file outside it that we touch is the profile's own
// patch (`~/.dsh/profiles/<profile>/cordis.patch.yml`), and only inside a
// marked managed block — the same file the web Models page edits.

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** The two WorkBuddy products. Same protocol, different site and catalogue. */
export const REALMS = {
  cn: {
    chatBase: 'https://copilot.tencent.com',
    billingBase: 'https://www.codebuddy.cn',
    origin: 'https://www.codebuddy.cn',
    acceptLanguage: 'zh-CN',
    uaPlatform: 'WorkBuddy',
    label: { zh: '国内版', en: 'China' },
  },
  global: {
    chatBase: 'https://www.workbuddy.ai',
    billingBase: 'https://www.workbuddy.ai',
    origin: 'https://www.workbuddy.ai',
    acceptLanguage: 'en-US',
    uaPlatform: 'WorkBuddy AI',
    label: { zh: '国际版', en: 'Global' },
  },
}

export const DEFAULTS = {
  realm: 'cn',
  port: 37321,
  clientVersion: '5.7.6',
  cliVersion: '2.137.1',
  dailyCreditBudget: 3000,
  perRequestCreditBudget: 1000,
  // Credit guard: warn at 70% used or 100 remaining; block at 98% used or 20
  // remaining. Any threshold set to 0 disables that check; enabled:false
  // disables the guard entirely. See lib/guard.js.
  creditGuard: {
    enabled: true,
    warnRatio: 0.7,
    warnCredits: 100,
    blockRatio: 0.98,
    blockCredits: 20,
  },
}

export function dshHome() {
  const fromEnv = process.env.DSH_HOME?.trim()
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

export function stateDir() {
  const fromEnv = process.env.WORKBUDDY_BRIDGE_GO_HOME?.trim()
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(dshHome(), 'workbuddy-bridge-go')
}

export function configPath() {
  return join(stateDir(), 'config.json')
}

export function authPath(realm) {
  return join(stateDir(), `auth-${realm}.json`)
}

export function catalogPath(realm) {
  return join(stateDir(), `catalog-${realm}.json`)
}

/** Per-request credit/token usage ledger (local, best-effort). */
export function usagePath() {
  return join(stateDir(), 'usage.json')
}

/**
 * The harness patch that declares the provider row.
 *
 * Provider profiles live in the profile's own patch layer (`providers` under
 * the `llm-pi-ai` row) — that is what the web Models page edits. Writing a
 * second `llm-pi-ai` row would *replace* the user's own profiles, so the
 * bridge merges one provider into the row that is already there.
 */
export function harnessPatchPath() {
  const profile = process.env.DSH_PROFILE?.trim() || 'web'
  return join(dshHome(), 'profiles', profile, 'cordis.patch.yml')
}

/** Write JSON atomically with owner-only permissions (tokens live here). */
export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    /* best effort: some filesystems refuse chmod */
  }
}

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function normalize(disk) {
  const cfg = { ...DEFAULTS, ...(disk ?? {}) }
  if (!REALMS[cfg.realm]) cfg.realm = DEFAULTS.realm
  if (!Number.isInteger(cfg.port) || cfg.port < 1024 || cfg.port > 65535) cfg.port = DEFAULTS.port
  if (typeof cfg.apiKey !== 'string' || cfg.apiKey.length < 16) cfg.apiKey = randomBytes(24).toString('base64url')
  //creditGuard: merge per-field so a partial override keeps sane defaults.
  const rawGuard = disk?.creditGuard && typeof disk.creditGuard === 'object' ? disk.creditGuard : {}
  const guard = { ...DEFAULTS.creditGuard, ...rawGuard }
  guard.enabled = guard.enabled !== false
  for (const key of ['warnRatio', 'warnCredits', 'blockRatio', 'blockCredits']) {
    const value = Number(guard[key])
    guard[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULTS.creditGuard[key]
  }
  cfg.creditGuard = guard
  return cfg
}

/**
 * Read the effective configuration, minting an API key on first run.
 *
 * The key is what the local OpenAI-compatible endpoint expects from its
 * clients (DSH itself, and any phone client pointed at the gateway).
 */
export function loadConfig() {
  const disk = readJson(configPath()) ?? {}
  const cfg = normalize(disk)
  if (disk.apiKey !== cfg.apiKey || disk.realm !== cfg.realm || disk.port !== cfg.port) {
    writeJsonAtomic(configPath(), { ...disk, ...cfg })
  }
  return cfg
}

export function saveConfig(patch) {
  const next = normalize({ ...loadConfig(), ...patch })
  writeJsonAtomic(configPath(), next)
  return next
}

/**
 * The effective site for a realm.
 *
 * The base URLs can be overridden through the environment, which is what the
 * test suite points at a mock upstream — and what anyone behind a corporate
 * proxy would use.
 */
export function realmConfig(config) {
  const realm = REALMS[config.realm] ?? REALMS.cn
  const override = (name, fallback) => {
    const value = process.env[name]?.trim()
    return value && value.length > 0 ? value.replace(/\/$/, '') : fallback
  }
  const both = override('WORKBUDDY_CHAT_BASE', undefined)
  return {
    ...realm,
    chatBase:
      config.realm === 'global'
        ? override('WORKBUDDY_CHAT_BASE_GLOBAL', both ?? realm.chatBase)
        : override('WORKBUDDY_CHAT_BASE_CN', both ?? realm.chatBase),
    billingBase:
      config.realm === 'global'
        ? override('WORKBUDDY_BILLING_BASE_GLOBAL', both ?? realm.billingBase)
        : override('WORKBUDDY_BILLING_BASE_CN', both ?? realm.billingBase),
  }
}

export function stateExists() {
  return existsSync(stateDir())
}
