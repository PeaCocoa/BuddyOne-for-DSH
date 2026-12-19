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
 */
export async function ensureAuth(config, { skewMs = 120000 } = {}) {
  const auth = loadAuth(config.realm)
  if (!auth) return undefined
  const expiresAt = typeof auth.expiresAt === 'number' ? auth.expiresAt : 0
  if (expiresAt === 0 || expiresAt - Date.now() > skewMs) return auth
  if (!auth.refreshToken) return auth
  try {
    const refreshed = await refreshAuth(config, auth)
    return saveAuth(config.realm, refreshed)
  } catch {
    // Never delete the credential on a refresh failure. A transient network
    // error or a gateway 11128 is not a sign-out — deleting the only copy here
    // turns a blip into a permanent "signed out" with no way back except a
    // full re-scan. Keep the last-known credential; the chat path will report
    // a 401 if the token really is dead, and only then should the user sign in
    // again explicitly.
    return auth
  }
}
