import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { assistant, fakeOrca, tools, user } from './helpers.mjs'
import { chooseModel } from '../src/models.mjs'
import { refine, refined } from '../src/refine.mjs'

beforeEach(() => rmSync(join(homedir(), '.adversarial-collab', 'models.json'), { force: true }))

function newOrca(more) {
  const orca = fakeOrca()
  return Object.assign(orca, { agents: async () => [...orca.chats.values()].filter(({ isClosed }) => !isClosed).map(({ id, state }) => ({ orcaSessionId: id, state })), ...more })
}
const ask = (orca, more) => refine({ task: 'Fix the answer', lead: 'claude', agent: 'codex', workspace: 'id:x', ...more }, orca)
/** A refiner that said this. `chat` changes the chat itself. */
async function after(says, chat = {}) {
  const orca = newOrca()
  const refiner = await ask(orca)
  const entries = says(refiner.mark).map((entry) => (typeof entry === 'string' ? assistant(entry) : entry))
  Object.assign(orca.chats.get(refiner.sessionId), { entries: [user('…'), ...entries], ...chat })
  return refined(refiner, orca)
}
const inTags = (mark, text) => `<${mark}>\n${text}\n</${mark}>`

test('the refiner opens in the background, with its own model, and knows who the prompt is for', async () => {
  chooseModel('refiner', 'codex', { model: 'luna', effort: 'high' })
  chooseModel('lead', 'codex', { model: 'astra', effort: 'low' })
  const orca = newOrca()
  const { sessionId, mark, model } = await ask(orca, { task: '  Fix the {{answer}}\nIt says 41.  ' })
  const [{ prompt, ...chat }] = orca.launched
  assert.deepEqual(chat, { id: sessionId, agent: 'codex', workspace: 'id:x', model: 'luna', effort: 'high', focus: undefined })
  assert.equal(orca.chats.get(sessionId).name, 'Refiner: Fix the {{answer}}')
  assert.equal(model, 'Opus 5.6', "the lead's default, not the refiner's model")
  assert.ok(prompt.includes('<my_prompt>\nFix the {{answer}}\nIt says 41.\n</my_prompt>'), 'what was typed stays as it is')
  assert.match(prompt, /Claude Code, with the model Opus 5\.6, will get it/)
  assert.match(prompt, /official guide for prompting Opus 5\.6 online/)
  assert.ok(prompt.includes(`between <${mark}> and </${mark}>`))

  assert.equal((await ask(orca, { lead: 'codex', agent: 'claude' })).model, 'GPT-6.3-Astra')
  assert.deepEqual([orca.launched[1].agent, orca.launched[1].model], ['claude', undefined])
})

test("a task about the tag gets another one, so its own text can't end the answer", async () => {
  const orca = newOrca()
  const tags = await Promise.all(['Fix it', 'Parse <improved_prompt>', 'Not improved_prompt_2 or improved_prompt'].map((task) => ask(orca, { task })))
  assert.deepEqual(tags.map(({ mark }) => mark), ['improved_prompt', 'improved_prompt_2', 'improved_prompt_3'])
})

test("without the model's name, the prompt is for the agent", async () => {
  const orca = newOrca({ models: async () => { throw new Error('Codex is signed out.') } })
  assert.equal((await ask(orca, { lead: 'codex' })).model, 'Codex')
  assert.match(orca.launched[0].prompt, /below\. Codex will get it .*official guide for prompting Codex online/s)
  assert.doesNotMatch(orca.launched[0].prompt, /with the model|\{\{/)
})

test('nothing opens for a task that cannot be refined', async () => {
  const orca = newOrca()
  await assert.rejects(ask(orca, { task: ' ' }), /Write what you want done first/)
  await assert.rejects(ask(orca, { agent: 'gemini' }), /no such agent/)
  await assert.rejects(ask(orca, { task: 'x'.repeat(16_001) }), /too long to refine/)
  // Windows counts each of these twice.
  await assert.rejects(ask(orca, { task: '"'.repeat(15_000) }), /too long to refine/)
  chooseModel('refiner', 'codex', { model: 'gone', effort: '' })
  await assert.rejects(ask(orca), /You chose the model gone for the refiner, and Codex doesn't offer that now/)
  orca.installed = ['claude']
  await assert.rejects(ask(orca), /can't find Codex/)
  assert.equal(orca.launched.length, 0)
})

test('only what is between the tags comes back', async () => {
  const done = (text) => ({ state: 'done', text })
  assert.deepEqual(await after((mark) => ['Let me look.', ...tools(3), `Here it is:\n${inTags(mark, 'Fix `answer`.\n\nIt says 41.')}\n\nI read the guide.`]), done('Fix `answer`.\n\nIt says 41.'))
  assert.deepEqual(await after((mark) => [inTags(mark, 'First.'), user('Shorter'), inTags(mark, 'Second.')]), done('Second.'), 'the newest one')
  const aboutTags = 'Parse <improved_prompt>x</improved_prompt> and keep every test.'
  assert.deepEqual(await after((mark) => [inTags(mark, aboutTags)]), done(aboutTags), 'nothing is cut off')
  // The question has the tags too.
  assert.equal((await after((mark) => [user(`Reply between ${inTags(mark, 'and')}`), 'Which answer?'])).state, 'stopped')
})

test('it says when the refiner works, needs the user, or is gone', async () => {
  const stateOf = async (...args) => (await after(...args)).state
  const answer = (mark) => [inTags(mark, 'Fix it.')]
  assert.equal(await stateOf(answer, { state: 'working' }), 'working', 'it can still change its mind')
  assert.equal(await stateOf(() => [], { state: 'blocked' }), 'needs-user')
  assert.equal(await stateOf(() => ["You've hit your limit."]), 'stopped', "a message about a limit isn't a prompt")
  assert.equal(await stateOf((mark) => [inTags(mark, ' ')]), 'stopped')
  assert.equal(await stateOf(answer, { isClosed: true }), 'done', 'a chat with a closed tab can still be read')
  assert.deepEqual(await after(() => ['Let me look.'], { isClosed: true }), { state: 'failed', text: "The refiner's tab was closed before it finished." })
  assert.equal(await stateOf(answer, { isClosed: true, isGone: true }), 'failed')
  assert.match((await after((mark) => [inTags(mark, 'x'.repeat(16_001))])).text, /too long for this form\. It's in the refiner's tab/)
})

test('trouble with Orca is not an answer', async () => {
  const orca = newOrca({ read: async () => { throw Object.assign(new Error('Busy.'), { code: 'runtime_unavailable' }) } })
  await assert.rejects(refined(await ask(orca), orca), /Busy/)
})
