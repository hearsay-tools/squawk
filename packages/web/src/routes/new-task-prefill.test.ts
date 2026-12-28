// @vitest-environment node

import { expect, it } from 'vitest'

import { linkNotice } from './new-task-prefill'

const NOTHING = { text: false, source: false }
const TEXT = { text: true, source: false }
const SOURCE = { text: false, source: true }
const BOTH = { text: true, source: true }
const PREFILLED = 'Prefilled from link — review and press Start'
const EMBEDDED = 'Unknown skill "ghost" — prefilled for quick-task; review and press Start'
const NO_SKILL = 'Unknown skill "ghost" — no skill selected; review before starting'
const OWN = 'Unknown skill "ghost" — your own choice stays; review before starting'

it.each([
  ['an untouched form', { skill: 'ghost', ref: 'hello' }, NOTHING, { text: 'Use the "ghost" skill on: hello', source: null }, EMBEDDED],
  ['a changed text', { skill: 'ghost', ref: 'hello' }, TEXT, { source: null }, NO_SKILL],
  ['a chosen skill', { skill: 'ghost', ref: 'hello' }, SOURCE, null, OWN],
  ['a changed text and a chosen skill', { skill: 'ghost', ref: 'hello' }, BOTH, null, OWN],
  ['a link without a text', { skill: 'ghost', ref: '' }, NOTHING, null, NO_SKILL],
])('an unknown skill, %s', (_name, link, edits, patch, message) => {
  expect(linkNotice(link, true, edits)).toEqual({ patch, notice: { message, tone: 'danger' } })
})

it.each([
  ['an untouched form', { skill: 'deploy', ref: 'hello' }, NOTHING, PREFILLED],
  ['a chosen skill, with the text of the link', { skill: 'deploy', ref: 'hello' }, SOURCE, PREFILLED],
  ['a changed text of a link without a skill', { skill: '', ref: 'hello' }, TEXT, null],
  ['nothing left of the link', { skill: 'deploy', ref: 'hello' }, BOTH, null],
])('a link that this form can use, %s', (_name, link, edits, message) => {
  expect(linkNotice(link, false, edits)).toEqual({ patch: null, notice: message === null ? null : { message, tone: 'default' } })
})
