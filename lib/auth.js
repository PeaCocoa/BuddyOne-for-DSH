// The credential store.
//
// One file per realm, owner-only, holding the access token, the refresh token
// and the account identity. A device-authorization login is the only way in:
// this bridge targets phones, where the WorkBuddy desktop app (and the
// encrypted credential file the official bridge reads) does not exist.

import { rmSync } from 'node:fs'
import { authPath, readJson, writeJsonAtomic } from './config.js'
import { refreshAuth } from './upstream.js'

export function loadAuth(realm) {
  const auth = readJson(authPath(realm))
  if (!auth || typeof auth.accessToken !== 'string' || auth.accessToken === '') return undefined
  return auth
}

export function saveAuth(realm, auth) {
  writeJsonAtomic(authPath(realm), auth)
  return auth
}

export function clearAuth(realm) {
  try {
    rmSync(authPath(realm), { force: true })
  } catch {
    /* nothing to remove */
  }
}

/**
 * Return a credential that is good for at least `skewMs`, refreshing it when
 * it is about to expire. Returns undefined when nobody is signed in.
 *
 * Refreshes are single-flight per realm: the credits, check-in, catalogue and
 * chat paths all call this on their own timers, so an expiring token used to
 * trigger several concurrent POST /refresh calls with the same refresh token.
 * Upstream rotates refresh tokens, so the losers of that race were rejected —
 * with retries landing on a token that had just been rotated away.
 */
const refreshInflight = new Map()

export async function ensureAuth(config, { skewMs = 120000 } = {}) {
  const auth = loadAuth(config.realm)
  if (!auth) return undefined
  const expiresAt = typeof auth.expiresAt === 'number' ? auth.expiresAt : 0
  if (expiresAt === 0 || expiresAt - Date.now() > skewMs) return auth
  if (!auth.refreshToken) return auth
  const key = config.realm
  let flight = refreshInflight.get(key)
  if (!flight) {
    flight = refreshAuth(config, auth)
      .then((refreshed) => {
        saveAuth(config.realm, refreshed)
        return refreshed
      })
      .catch((error) => {
        if (error?.needsRelogin) {
          // Upstream explicitly rejected this refresh token — the session is
          // dead (revoked, or lost a rotation race it cannot win again).
          // Keeping the credential would make every panel show a fake
          // "signed in" while every request 401s. Clear it; the user re-scans.
          clearAuth(config.realm)
          return undefined
        }
        // Network blip or server 5xx: keep the last-known credential. A
        // transient failure is not a sign-out; the next timer tick retries.
        return auth
      })
      .finally(() => refreshInflight.delete(key))
    refreshInflight.set(key, flight)
  }
  // Prefer whatever is on disk now: a concurrent flight may have refreshed
  // (or cleared) the credential after this caller loaded its snapshot.
  return flight.then(() => loadAuth(config.realm))
}
