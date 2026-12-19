// Model display styling: price multiplier, promotional badges, DeepSeek
// shorthand and reasoning-effort mapping.
//
// All of these are *display* concerns for the DSH model picker. They never
// touch the model `id` (which is what the OpenAI gateway and the upstream use
// to route a request). Keeping the id intact while decorating only `name` is
// what lets a user see "DS-R1 ×0.03【夜】" in the picker yet still have the
// request arrive as the upstream's real model id.
//
// The values come straight from the upstream product document:
//   - `/v3/config` rows carry `credits` (e.g. "x0.79", "x0.00" for free) and
//     sometimes inline `tags` (`badge:夜间折扣:#RRGGBB`).
//   - `/console/enterprises/personal/models` carries the promotional badges
//     the desktop cards render (`限时免费`, `夜间折扣`, ...). Those are read in
//     a best-effort second request and merged by id.
// `credits` is already the price AFTER any active promotion, so we mirror it
// verbatim instead of maintaining a local price table that goes stale (the
// reason a hand-labelled name "expires" the moment the catalog refreshes).

// DSH's thinking levels and the upstream's wire values share these spellings.
const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max']

// Promotional badge -> the short Chinese mark the user wants on the label.
// The upstream spells badges like `badge:限时免费:#FF0000`; we strip the colour
// suffix and match by keyword so a rename (`限时免费` -> `限免`) still lands.
const BADGE_MARKS = [
  { test: /夜|night/i, mark: '夜' },
  { test: /免费|限免|free/i, mark: '免' },
]

/** Strip the "credits" unit and whitespace; keep the bare multiplier. */
export function normalizeCredits(credits) {
  if (typeof credits !== 'string') return undefined
  const trimmed = credits.trim()
  if (trimmed === '' || /^credits?$/iu.test(trimmed)) return undefined
  const bare = trimmed.replace(/\s+credits?$/iu, '').trim()
  return bare === '' ? undefined : bare
}

/** True only for an explicit x0.00 (x0, x0.000, "0.00 credits", ...). */
export function isFreeCredits(credits) {
  const bare = normalizeCredits(credits)
  if (bare === undefined) return false
  return /^x?0(?:\.0+)?$/iu.test(bare)
}

/**
 * Turn an upstream multiplier into the short display form the user asked for:
 * `x0.03` / `0.03 credits` -> `×0.03`. Free rows return undefined (a free
 * model carries the 【免】 badge instead of a multiplier).
 */
export function priceMark(credits) {
  if (isFreeCredits(credits)) return undefined
  const bare = normalizeCredits(credits)
  if (bare === undefined) return undefined
  return `×${bare.replace(/^x/iu, '')}`
}

/** Map one upstream badge tag (`badge:限时免费:#FF0000`) to its short mark. */
export function badgeMark(tag) {
  if (typeof tag !== 'string') return undefined
  const lowered = tag.toLowerCase()
  if (!lowered.startsWith('badge:')) return undefined
  const label = tag.slice('badge:'.length).split(':')[0] ?? ''
  for (const { test, mark } of BADGE_MARKS) {
    if (test.test(label)) return mark
  }
  // Unknown promotional tag: keep a short form of the original label rather
  // than silently dropping the information. Cap the length for the tiny pills.
  return label.trim() === '' ? undefined : label.trim().slice(0, 4)
}

/** Collect ordered, de-duplicated short marks from inline tags + promo map. */
export function collectBadges(tags, promoTags) {
  const marks = []
  const add = (value) => {
    const mark = badgeMark(value)
    if (mark && !marks.includes(mark)) marks.push(mark)
  }
  if (Array.isArray(tags)) tags.forEach(add)
  if (Array.isArray(promoTags)) promoTags.forEach(add)
  // Deterministic order: 免 first, then 夜, then anything else.
  const rank = (m) => (m === '免' ? 0 : m === '夜' ? 1 : 2)
  return marks.sort((a, b) => rank(a) - rank(b))
}

/** DeepSeek -> DS in a display name, case-insensitive; id is never touched. */
export function shortenDeepSeek(name) {
  if (typeof name !== 'string') return name
  return name.replace(/deepseek/gi, 'DS')
}

/**
 * The name shown in the DSH model picker:
 *   DeepSeek-R1 + x0.03 + [夜间折扣] -> "DS-R1 ×0.03【夜】"
 * Free models skip the multiplier: "DS-V3 【免】".
 */
export function decorateModelName(name, { credits, badges = [] } = {}) {
  const base = shortenDeepSeek(name)
  // The suffix (multiplier + badges) is one block, separated from the name by
  // a single space. Badges hug the multiplier with no spaces — tiny pills, so
  // the picker label stays short (e.g. "DS-R1 ×0.03【夜】", "DS-R1 【免】").
  let suffix = priceMark(credits) ?? ''
  const marks = [...badges]
  // A free row (x0.00) always gets 【免】 even if the console badge read
  // failed — "free" is the one label worth never losing.
  if (isFreeCredits(credits) && !marks.includes('免')) marks.unshift('免')
  for (const mark of marks) suffix += `【${mark}】`
  return suffix === '' ? base : `${base} ${suffix}`
}

/**
 * Map a parsed model's upstream efforts to DSH's `reasoningEfforts` dict.
 *
 * The wire values equal the DSH thinking levels we offer, so each supported
 * effort maps to itself. `off` is a picker level (not a wire spelling) and maps
 * to null, which means "send no reasoning_effort" — the gateway already drops
 * that literal on the wire. A model with no declared efforts disables the
 * reasoning control entirely (`false`) so its picker shows no depth selector.
 */
export function reasoningEffortsFor(model) {
  const efforts = Array.isArray(model?.supportedEfforts)
    ? model.supportedEfforts.filter((e) => EFFORT_VALUES.includes(e))
    : []
  if (efforts.length === 0) return false
  const map = {}
  if (model.canDisableThinking !== false) map.off = null
  for (const effort of EFFORT_VALUES) {
    if (efforts.includes(effort)) map[effort] = effort
  }
  return map
}
