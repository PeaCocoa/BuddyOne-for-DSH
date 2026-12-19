// Per-request usage ledger.
//
// The upstream chat SSE carries token counts in its `usage` frame, but NOT the
// per-call credit charge (that number only exists inside the CLI's own usage
// record, not in what the gateway receives). To give a real — not estimated —
// credit figure we read the account balance immediately before and after a
// single request and use the difference. Concurrent requests would taint that
// difference (two balances interleaving), so a window with more than one
// in-flight chat is recorded with tokens but no credit delta.
//
// Everything is local and best-effort: a failed billing read or a corrupt file
// never breaks chat. The ledger caps its size so a phone never grows it without
// bound.

import { usagePath, readJson, writeJsonAtomic } from './config.js'

const MAX_RECORDS = 200

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Read the ledger, tolerating a missing/corrupt file. */
export function loadUsage(file = usagePath()) {
  const data = readJson(file)
  if (!data || typeof data !== 'object' || !Array.isArray(data.records)) {
    return { version: 1, records: [] }
  }
  return { version: 1, records: data.records.filter((r) => r && typeof r === 'object').slice(-MAX_RECORDS) }
}

/** Replace the ledger atomically. */
export function saveUsage(data, file = usagePath()) {
  const records = Array.isArray(data?.records) ? data.records.slice(-MAX_RECORDS) : []
  writeJsonAtomic(file, { version: 1, records })
  return { version: 1, records }
}

/**
 * Create a usage tracker. `readBalance` is an async () => number|undefined that
 * reads the current remaining credits (wired to fetchCredits by the caller).
 * `file` defaults to the on-disk ledger; pass a temp path in tests.
 */
export function createUsageTracker({ file = usagePath(), readBalance = async () => undefined, now = () => Date.now() } = {}) {
  let ledger = loadUsage(file)
  let active = 0
  let tainted = false
  let windowId = 0
  let before = undefined
  let windowModel = undefined

  async function refreshBalance() {
    try {
      const value = await readBalance()
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  return {
    /** Mark a chat as starting. Returns a handle to pass to `finish`. */
    async begin(model) {
      active += 1
      windowId += 1
      const id = windowId
      if (active === 1) {
        tainted = false
        windowModel = model
        before = await refreshBalance()
      } else {
        // A second request joined this window: the balance delta can no longer
        // be attributed to either, so suppress the credit figure for the whole
        // window. Token counts are still recorded.
        tainted = true
      }
      return { id, sole: active === 1 }
    },

    /**
     * Mark a chat as finished and append a record when this was the only
     * in-flight request in its window. `usage` is the folded SSE usage object.
     */
    async finish(handle, { model, usage } = {}) {
      active = Math.max(0, active - 1)
      if (!handle || handle.id !== windowId) return undefined
      if (active > 0 || tainted) {
        // Still overlapping, or the window was tainted by a concurrent request:
        // record tokens only, no credit delta. Wait until the window is empty.
        if (active === 0) {
          ledger = saveUsage(ledger, file)
          tainted = false
          before = undefined
          windowModel = undefined
        }
        return undefined
      }

      const after = await refreshBalance()
      const promptTokens = num(usage?.prompt_tokens ?? usage?.input_tokens)
      const completionTokens = num(usage?.completion_tokens ?? usage?.output_tokens)
      const totalTokens = num(usage?.total_tokens) || promptTokens + completionTokens
      const creditsUsed = before !== undefined && after !== undefined
        ? Math.max(0, Math.round((before - after) * 100) / 100)
        : undefined

      const record = {
        at: now(),
        model: model || windowModel || '',
        promptTokens,
        completionTokens,
        totalTokens,
        creditsBefore: before,
        creditsAfter: after,
        creditsUsed,
        concurrent: false,
      }
      ledger.records.push(record)
      if (ledger.records.length > MAX_RECORDS) ledger.records = ledger.records.slice(-MAX_RECORDS)
      saveUsage(ledger, file)
      before = undefined
      windowModel = undefined
      return record
    },

    /** End a window whose request failed: release concurrency, record nothing. */
    abort(handle) {
      active = Math.max(0, active - 1)
      if (handle && handle.id === windowId && active === 0) {
        tainted = false
        before = undefined
        windowModel = undefined
      }
    },

    /** Snapshot of the in-memory ledger (oldest first). */
    snapshot() {
      return { version: 1, records: [...ledger.records] }
    },
  }
}

/**
 * Aggregate records by model: total tokens, total credits, and the average
 * credit cost per one million tokens. Records without a credit delta are
 * excluded from the credit math (but counted in the token totals).
 */
export function aggregateByModel(records) {
  const groups = new Map()
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    const model = String(record.model ?? '') || '(unknown)'
    const g = groups.get(model) ?? {
      model,
      requests: 0,
      totalTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      creditsUsed: 0,
      creditSamples: 0,
    }
    g.requests += 1
    g.promptTokens += num(record.promptTokens)
    g.completionTokens += num(record.completionTokens)
    g.totalTokens += num(record.totalTokens)
    if (typeof record.creditsUsed === 'number' && Number.isFinite(record.creditsUsed)) {
      g.creditsUsed += record.creditsUsed
      g.creditSamples += 1
    }
    groups.set(model, g)
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      creditsPerMillion: g.totalTokens > 0 && g.creditSamples > 0
        ? Math.round((g.creditsUsed / g.totalTokens) * 1e6 * 100) / 100
        : undefined,
    }))
    .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model))
}

/** Most recent records first, capped. */
export function recentUsage(records, limit = 20) {
  return [...records].reverse().slice(0, Math.max(0, limit))
}
