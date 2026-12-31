import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fakeOrca, newFolder, withAntigravity, write } from './helpers.mjs'
import { chooseModel, chooseReviewers, chosenModels } from '../src/models.mjs'
import { startRun } from '../src/start.mjs'
import { listRuns, loadRun } from '../src/store.mjs'

const folder = join(homedir(), '.adversarial-collab')
beforeEach(() => rmSync(join(folder, 'models.json'), { force: true }))

const start = (more, orca = fakeOrca()) =>
  startRun({ task: 'Fix it', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), ...more }, { orca }).then(({ id }) => ({ run: loadRun(id), orca }))
const launched = ({ orca }) => orca.launched.map(({ agent, model, effort }) => [agent, model, effort])

test('each agent starts with the model and effort chosen for it', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'max' })
  chooseModel('A', 'codex', { model: 'luna', effort: 'low' })
  chooseModel('B', 'codex', { model: 'astra', effort: '' })
  const both = await start({ reviewers: 2 })
  assert.deepEqual(launched(both), [['codex', 'luna', 'low'], ['codex', 'astra', ''], ['claude', 'opus', 'max']])
  assert.deepEqual([both.run.lead, ...both.run.reviewers].map(({ setup }) => setup), ['Opus 5.6, Max', 'GPT-6-Luna, Low', 'GPT-6.3-Astra'])
  assert.deepEqual(launched(await start()), [['codex', 'luna', 'low'], ['claude', 'opus', 'max']], 'one reviewer alone is A')
})

test('two reviewers of different agents each start with the model chosen for that seat and that agent', async () => {
  chooseModel('A', 'antigravity', { model: 'carbon', effort: 'high' })
  chooseModel('A', 'codex', { model: 'luna', effort: 'low' })
  chooseModel('B', 'codex', { model: 'astra', effort: '' })
  const { run, orca } = await start({ reviewers: ['antigravity', 'codex'] }, withAntigravity())
  assert.deepEqual(launched({ orca }), [['antigravity', 'carbon', 'high'], ['codex', 'astra', ''], ['claude', undefined, undefined]])
  assert.deepEqual(run.reviewers.map(({ setup }) => setup), ['Gemini Carbon, High', 'GPT-6.3-Astra'])
})

test('who reviews is remembered next to the models, for a start that only says how many', async () => {
  chooseModel('A', 'codex', { model: 'luna', effort: '' })
  chooseReviewers({ A: 'antigravity', B: 'codex' })
  assert.deepEqual(chosenModels(), { A: { codex: { model: 'luna', effort: '' } }, reviewers: { A: 'antigravity', B: 'codex' } })
  chooseModel('A', 'codex', { model: '', effort: '' })
  assert.deepEqual(chosenModels().reviewers, { A: 'antigravity', B: 'codex' })
  assert.throws(() => chooseReviewers({ A: 'antigravity', B: 'gemini' }), /no such agent/)
  const agents = async (more, orca) => launched(await start(more, orca)).map(([agent]) => agent)
  assert.deepEqual(await agents({ reviewers: 2 }, withAntigravity()), ['antigravity', 'codex', 'claude'])
  assert.deepEqual(await agents({ reviewers: 1 }, withAntigravity()), ['antigravity', 'claude'])
  // Whoever leads can't review, and neither can an agent that isn't there any more.
  assert.deepEqual(await agents({ reviewers: 2, lead: 'codex' }, withAntigravity()), ['antigravity', 'claude', 'codex'])
  assert.deepEqual(await agents({ reviewers: 2, lead: 'antigravity' }, withAntigravity()), ['claude', 'codex', 'antigravity'])
  assert.deepEqual(await agents({ reviewers: 2 }), ['codex', 'codex', 'claude'])
})

test('nothing chosen is up to Orca, and costs no question', async () => {
  const orca = Object.assign(fakeOrca(), { models: () => assert.fail('nobody has to know the models') })
  const { run } = await start({}, orca)
  assert.deepEqual(launched({ orca }), [['codex', undefined, undefined], ['claude', undefined, undefined]])
  assert.equal(run.lead.setup, undefined)
})

test('a choice belongs to one seat and one agent, and can be taken back', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'high' })
  chooseModel('lead', 'codex', { model: 'luna', effort: '' })
  assert.deepEqual(launched(await start({ lead: 'codex' })), [['claude', undefined, undefined], ['codex', 'luna', '']])
  chooseModel('lead', 'claude', { model: '', effort: '' })
  assert.deepEqual(chosenModels(), { lead: { codex: { model: 'luna', effort: '' } } })
  assert.throws(() => chooseModel('C', 'codex', { model: 'luna' }), /no such agent/)
  assert.throws(() => chooseModel('A', 'gemini', { model: 'luna' }), /no such agent/)
})

test('a chat that is already open keeps its model, and its reviewers get theirs', async () => {
  chooseModel('lead', 'claude', { model: 'gone', effort: '' })
  chooseModel('A', 'codex', { model: 'luna', effort: 'high' })
  const { run, orca } = await start({ leadChat: 'my-chat' })
  assert.deepEqual(launched({ orca }), [['codex', 'luna', 'high']])
  assert.equal(run.lead.setup, undefined)
})

test('what is no longer offered is refused before anything opens', async () => {
  const orca = fakeOrca()
  const before = listRuns().length
  chooseModel('B', 'codex', { model: 'gone', effort: '' })
  await assert.rejects(start({ reviewers: 2 }, orca), { message: "You chose the model gone for Reviewer B, and Codex doesn't offer that now. Choose something else in the panel." })
  await start()
  chooseModel('lead', 'claude', { model: 'haiku', effort: 'high' })
  await assert.rejects(start({}, orca), /Haiku 4\.5 with the effort "high" for the lead, and Claude Code doesn't/)
  assert.equal(orca.launched.length, 0)
  assert.equal(listRuns().length, before + 1, 'a refused task leaves no run behind')
})

test('a choice that cannot be checked is refused, and the default needs no check', async () => {
  const orca = Object.assign(fakeOrca(), { models: async () => { throw new Error('Codex is signed out.') } })
  chooseModel('A', 'codex', { model: 'luna', effort: 'high' })
  await assert.rejects(start({}, orca), { message: "Try again, or choose the default model for the reviewer. Orca can't list the models of Codex now: Codex is signed out." })
  assert.equal(orca.launched.length, 0)
  chooseModel('A', 'codex', { model: '', effort: '' })
  await start({}, orca)
  assert.equal(orca.launched.length, 2)
})

test('a file nobody can read counts as nothing chosen', async () => {
  mkdirSync(folder, { recursive: true })
  for (const text of ['{', 'null', '']) {
    write(folder, 'models.json', text)
    assert.deepEqual(chosenModels(), {})
  }
  assert.deepEqual(launched(await start())[1], ['claude', undefined, undefined])
})
