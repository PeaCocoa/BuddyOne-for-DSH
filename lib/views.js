// DSH-Go native views.
//
// The bridge reads plain JSON view nodes, so these are hand-written builders
// rather than a dependency on the plugin kit: the plugin must install on a
// phone without a build step and without pulling a package that the DSH-Go
// repository merely hosts.
//
// Node shape (view format v1): { type, children? , text?, items?, value?, … }

export function stack(children, props = {}) {
  return { type: 'stack', children: children.filter(Boolean), ...props }
}

export function row(children, props = {}) {
  return { type: 'row', children: children.filter(Boolean), ...props }
}

export function text(value, props = {}) {
  return { type: 'text', text: String(value), ...props }
}

export function metric(props) {
  return { type: 'metric', ...props }
}

export function callout(value, props = {}) {
  return { type: 'callout', text: String(value), ...props }
}

export function keyValue(items, props = {}) {
  return { type: 'keyValue', items, ...props }
}

export function list(items, props = {}) {
  return { type: 'list', items, ...props }
}

export function progress(value, props = {}) {
  return { type: 'progress', value, ...props }
}

/** A key/value row: `{ label, value }`. */
export function kv(label, value) {
  return { label: String(label), value: String(value) }
}

/** A button that runs one of the plugin's actions: `{ label, action: { id } }`. */
export function button(label, id, props = {}) {
  return { label: String(label), action: { id }, ...props }
}

export function actions(items, props = {}) {
  return { type: 'actions', items, ...props }
}

/**
 * Clipboard text for DSH-Go's "Settings > Models > Add channel" form. Kept here
 * as a pure function so the exact fields can be regression-tested without
 * booting the gateway. The key never enters a panel view — it goes straight
 * from here to the clipboard.
 */
export function channelConfigText(endpoint, apiKey, locale = 'zh') {
  const zh = locale === 'zh'
  return [
    `${zh ? '协议' : 'Protocol'}: OpenAI`,
    `Base URL: ${endpoint}`,
    `${zh ? 'API Key' : 'API Key'}: ${apiKey}`,
    zh ? '模型: 点「获取模型」自动拉取' : 'Models: tap "Fetch models"',
  ].join('\n')
}

/** Pick the localized string out of a `{ zh, en }` map. */
export function localize(text, locale) {
  if (typeof text === 'string') return text
  if (!text || typeof text !== 'object') return ''
  const wanted = (locale ?? 'zh').toLowerCase()
  const exact = Object.keys(text).find((key) => key.toLowerCase() === wanted)
  if (exact) return text[exact]
  const language = wanted.split('-')[0]
  const sameLanguage = Object.keys(text).find((key) => key.toLowerCase().split('-')[0] === language)
  if (sameLanguage) return text[sameLanguage]
  return text.zh ?? text.en ?? Object.values(text)[0] ?? ''
}
