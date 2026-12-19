// Model display styling tests: price multiplier, promo badges, DeepSeek
// shorthand and reasoning-effort mapping. These are pure functions — the whole
// point is to lock the label format the user sees in the DSH picker without a
// network or gateway.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  badgeMark,
  collectBadges,
  decorateModelName,
  isFreeCredits,
  normalizeCredits,
  priceMark,
  reasoningEffortsFor,
  shortenDeepSeek,
} from '../lib/model-style.js'

test('normalizeCredits strips the credits unit but keeps the multiplier', () => {
  assert.equal(normalizeCredits('x0.79'), 'x0.79')
  assert.equal(normalizeCredits('0.03 credits'), '0.03')
  assert.equal(normalizeCredits(' x0.03 '), 'x0.03')
  assert.equal(normalizeCredits('credits'), undefined)
  assert.equal(normalizeCredits(''), undefined)
  assert.equal(normalizeCredits(undefined), undefined)
})

test('isFreeCredits only treats explicit zero as free', () => {
  assert.equal(isFreeCredits('x0.00'), true)
  assert.equal(isFreeCredits('0 credits'), true)
  assert.equal(isFreeCredits('x0.000'), true)
  assert.equal(isFreeCredits('x0.79'), false)
  assert.equal(isFreeCredits(undefined), false) // absence is NOT free
})

test('priceMark uses the × form and skips free models', () => {
  assert.equal(priceMark('x0.03'), '×0.03')
  assert.equal(priceMark('0.79 credits'), '×0.79')
  assert.equal(priceMark('x0.00'), undefined)
})

test('badgeMark maps night/free tags to the short marks', () => {
  assert.equal(badgeMark('badge:夜间折扣:#FF0000'), '夜')
  assert.equal(badgeMark('badge:限时免费:#00FF00'), '免')
  assert.equal(badgeMark('plain tag'), undefined)
})

test('collectBadges merges inline + promo tags, de-duped and ordered', () => {
  const marks = collectBadges(
    ['badge:限时免费:#0f0'],
    ['badge:夜间折扣:#f00', 'badge:限时免费:#0f0'],
  )
  assert.deepEqual(marks, ['免', '夜'])
})

test('shortenDeepSeek is case-insensitive and only touches display text', () => {
  assert.equal(shortenDeepSeek('DeepSeek-R1'), 'DS-R1')
  assert.equal(shortenDeepSeek('deepseek-v3'), 'DS-v3')
  assert.equal(shortenDeepSeek('Kimi K2'), 'Kimi K2')
})

test('decorateModelName composes DS + multiplier + badges; free skips ×', () => {
  assert.equal(
    decorateModelName('DeepSeek-V3.2', { credits: 'x0.03', badges: ['夜'] }),
    'DS-V3.2 ×0.03【夜】',
  )
  assert.equal(
    decorateModelName('DeepSeek-R1', { credits: 'x0.00', badges: ['免'] }),
    'DS-R1 【免】',
  )
  assert.equal(
    decorateModelName('Kimi K2', { credits: 'x0.79', badges: [] }),
    'Kimi K2 ×0.79',
  )
})

test('reasoningEffortsFor maps supported efforts, off:null and disables empty', () => {
  assert.deepEqual(
    reasoningEffortsFor({ supportedEfforts: ['low', 'high', 'xhigh'], canDisableThinking: true }),
    { off: null, low: 'low', high: 'high', xhigh: 'xhigh' },
  )
  assert.deepEqual(
    reasoningEffortsFor({ supportedEfforts: ['medium'], canDisableThinking: false }),
    { medium: 'medium' },
  )
  // Unknown wire values are dropped; an all-unknown set disables the control.
  assert.equal(reasoningEffortsFor({ supportedEfforts: ['turbo'] }), false)
  assert.equal(reasoningEffortsFor({ supportedEfforts: [] }), false)
})
