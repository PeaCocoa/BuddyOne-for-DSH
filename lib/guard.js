// Credit guard: warn before the balance runs dry, block before it hits zero.
//
// Two independent thresholds, combined with OR:
//   warn  when (used >= warnRatio of the quota) OR (remaining <= warnCredits)
//   block when (used >= blockRatio of the quota) OR (remaining <= blockCredits)
//
// Defaults: warn at 70% used / 100 remaining; block at 98% used / 20 remaining.
// A threshold of 0 disables that half of the test; `enabled: false` disables
// the whole guard. Keeping it a pure function makes the money-safety policy
// trivially testable without a network or a gateway.
//
// The ratio needs the account quota (credits.limit). When the upstream does
// not report a quota, the absolute remaining threshold still protects the
// user — percentage checks simply skip.

export function evaluateGuard(guard, credits) {
  const result = {
    blocked: false,
    warn: false,
    remaining: undefined,
    limit: undefined,
    usage: undefined,
    reason: '',
    label: '',
  }
  if (!guard || guard.enabled === false || !credits) return result

  const remaining = Number.isFinite(credits.total) ? credits.total : undefined
  const limit = Number.isFinite(credits.limit) && credits.limit > 0 ? credits.limit : undefined
  const usage = remaining !== undefined && limit !== undefined ? (limit - remaining) / limit : undefined
  result.remaining = remaining
  result.limit = limit
  result.usage = usage

  const crossed = (ratio, absCredits) => {
    if (ratio > 0 && usage !== undefined && usage >= ratio) return true
    if (absCredits > 0 && remaining !== undefined && remaining <= absCredits) return true
    return false
  }

  const pct = usage !== undefined ? `${Math.round(usage * 100)}%` : '?'
  const balance = remaining !== undefined ? `剩余 ${remaining} 积分` : '积分未知'
  result.blocked = crossed(guard.blockRatio ?? 0, guard.blockCredits ?? 0)
  result.warn = result.blocked || crossed(guard.warnRatio ?? 0, guard.warnCredits ?? 0)
  if (result.blocked) {
    result.label = '积分拦截'
    result.reason = `积分守护：${balance}（已用 ${pct}），已达拦截阈值，本次请求未发送。请到 BuddyOne 面板查看用量，或调整 config.json 的 creditGuard 后重试。`
  } else if (result.warn) {
    result.label = '积分预警'
    result.reason = `积分预警：${balance}（已用 ${pct}），请留意用量；仍在正常发送。`
  }
  return result
}

/** Compact one-line label for the panel/capsule; '' when all clear. */
export function guardBadge(guard, credits) {
  const state = evaluateGuard(guard, credits)
  if (!state.warn) return ''
  const pct = state.usage !== undefined ? `${Math.round(state.usage * 100)}%` : '?'
  return `${state.label} · 剩 ${state.remaining ?? '?'} · 用 ${pct}`
}
