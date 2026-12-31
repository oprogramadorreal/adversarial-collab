import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentsToOffer, canReview, namesOf, reviewersFor } from '../src/agents.mjs'

const ALL = ['claude', 'codex', 'antigravity']

test('everybody can review, except whoever leads and whoever is not there', () => {
  assert.deepEqual(ALL.map((lead) => canReview(lead)), [['codex', 'antigravity'], ['claude', 'antigravity'], ['claude', 'codex']])
  assert.deepEqual(canReview('claude', ['claude', 'codex']), ['codex'])
  assert.deepEqual(canReview('claude', ['antigravity', 'codex']), ['codex', 'antigravity'], 'always in the same order')
})

test('the picked reviewers stay while they can review, and otherwise it is the usual one', () => {
  assert.deepEqual(reviewersFor('claude', undefined), ['codex', 'codex'])
  assert.deepEqual(reviewersFor('codex', undefined), ['claude', 'claude'])
  assert.deepEqual(reviewersFor('claude', { A: 'antigravity', B: 'codex' }), ['antigravity', 'codex'])
  assert.deepEqual(reviewersFor('antigravity', { A: 'antigravity', B: 'codex' }), ['claude', 'codex'])
  assert.deepEqual(reviewersFor('claude', { A: 'antigravity', B: 'codex' }, ['claude', 'codex']), ['codex', 'codex'])
  assert.deepEqual(reviewersFor('claude', { A: 'gone' }), ['codex', 'codex'])
  // Nobody else is there. It's still never the lead, and starting says what's missing.
  assert.deepEqual(reviewersFor('claude', undefined, ['claude']), ['codex', 'codex'])
  for (const lead of ALL) for (const A of ALL) for (const B of ALL) assert.ok(!reviewersFor(lead, { A, B }).includes(lead))
})

test('only what Orca can start is offered, and never fewer than two', () => {
  assert.deepEqual(agentsToOffer(['antigravity', 'gemini', 'codex', 'claude']), ALL)
  assert.deepEqual(agentsToOffer(['claude', 'codex', 'gemini']), ['claude', 'codex'])
  assert.deepEqual(agentsToOffer(['antigravity', 'claude']), ['claude', 'antigravity'])
  assert.deepEqual([agentsToOffer([]), agentsToOffer(['codex'])], [['claude', 'codex'], ['claude', 'codex']])
  assert.deepEqual(agentsToOffer(['antigravity']), ALL)
})

test('two of the same agent have one name', () => {
  assert.deepEqual([namesOf(['codex']), namesOf(['codex', 'codex']), namesOf(['antigravity', 'claude'])], ['Codex', 'Codex', 'Antigravity and Claude Code'])
})
