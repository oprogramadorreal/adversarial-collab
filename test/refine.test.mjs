import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { assistant, fakeOrca, tools, user } from './helpers.mjs'
import { chooseModel } from '../src/models.mjs'
import { originalPrompt } from '../src/prompts.mjs'
import { refine, refined } from '../src/refine.mjs'
import { changePrompt, resetPrompts } from '../src/start.mjs'

beforeEach(() => rmSync(join(homedir(), '.adversarial-collab', 'models.json'), { force: true }))

function newOrca(more) {
  const orca = fakeOrca()
  return Object.assign(orca, { agents: async () => [...orca.chats.values()].filter(({ isClosed }) => !isClosed).map(({ id, state, listed = state }) => ({ orcaSessionId: id, state: listed })), ...more })
}
const ask = (orca, more) => refine({ task: 'Fix the answer', lead: 'claude', agent: 'codex', workspace: 'id:x', ...more }, orca)
/** A refiner that said this. `chat` changes the chat itself: `state` is what reading it says, and `listed` what the list of agents says. */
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
  assert.ok(prompt.includes(`\n\n${inTags(mark, 'the improved prompt')}\n\n`))

  assert.equal((await ask(orca, { lead: 'codex', agent: 'claude' })).model, 'GPT-6.3-Astra')
  assert.deepEqual([orca.launched[1].agent, orca.launched[1].model], ['claude', undefined])
})

test("a task about the tag gets another one, so its own text can't end the answer", async () => {
  const orca = newOrca()
  const tags = await Promise.all(['Fix it', 'Parse <Improved_Prompt>', 'Not improved_prompt_2 or improved_prompt'].map((task) => ask(orca, { task })))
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
  await assert.rejects(ask(orca, { task: 'x'.repeat(28_000) }), /too long to refine/)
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
  assert.deepEqual(await after((mark) => [`<${mark}>Fix it.</${mark}>`]), done('Fix it.'))
  assert.deepEqual(await after((mark) => [{ kind: 'tool', name: 'shell', shortened: true }, inTags(mark, 'Fix it.'), { kind: 'tool', name: 'shell', shortened: true }]), done('Fix it.'), 'long tool calls are not messages')
  // The question has the tags too.
  assert.equal((await after((mark) => [user(`Reply between ${inTags(mark, 'and')}`), 'Which answer?'])).state, 'stopped')
})

test('the refiner says how the task wants to finish, and only when that is clear', async () => {
  const wants = async (below, text = 'Fix it.') => {
    const { state, text: refinedText, ...more } = await after((mark) => [`${inTags(mark, text)}${below}`])
    assert.deepEqual([state, refinedText], ['done', text], 'the prompt is there either way')
    return more
  }
  // In its own words, so a change in there has to come here too.
  const orca = newOrca()
  await ask(orca)
  const lines = orca.launched[0].prompt.match(/^Finish with: .+$/gm)
  const answers = []
  for (const line of lines) answers.push(await wants(`\n\n${line}`))
  assert.deepEqual(answers, [{ wants: 'plan' }, { wants: 'current-branch' }, {}])
  assert.deepEqual(await wants('\n**Finish with:** A plan only.\n\nI read the guide.'), { wants: 'plan' })
  for (const [why, below, text] of [
    ['nothing about it', '\n\nI read the guide.'],
    ['something else', '\nFinish with: a pull request'],
    ['more than one', '\nFinish with: a plan only\nFinish with: commits on this branch'],
    ['in the middle of a sentence', '\nYou can choose Finish with: a plan only'],
    ['only in the prompt itself', '', 'Show this line:\nFinish with: a plan only']
  ]) assert.deepEqual(await wants(below, text), {}, why)
})

test('the usual steps stay in the task when the own text for the lead does not have them all', async () => {
  const isToldToTakeThemOut = async (more) => {
    const orca = newOrca()
    await ask(orca, more)
    const [{ prompt }] = orca.launched
    assert.doesNotMatch(prompt, /\{\{/)
    assert.notEqual(prompt.includes('take mine out where it says nothing more'), prompt.includes('Leave them out, unless I brought them up'))
    return prompt.includes('take mine out where it says nothing more')
  }
  const needed = '{{task}} {{rules}} {{ask}} {{review}}'
  try {
    assert.equal(await isToldToTakeThemOut(), true)
    changePrompt('lead', `${originalPrompt('lead')}\n\nAnswer in French.`)
    assert.equal(await isToldToTakeThemOut(), true)
    // A task in the queue can have another one of its own, or the original.
    assert.equal(await isToldToTakeThemOut({ chosen: {}, texts: { lead: needed } }), false)
    changePrompt('lead', `${needed} {{#if pull_request}}Open a PR.{{/if}}`)
    assert.equal(await isToldToTakeThemOut(), false)
    assert.equal(await isToldToTakeThemOut({ chosen: {}, texts: {} }), false)
    assert.equal(await isToldToTakeThemOut({ chosen: {}, texts: { lead: null } }), true)
  } finally {
    resetPrompts(['lead'])
  }
})

test('a text about these tags comes back whole', async () => {
  const orca = newOrca()
  const task = 'Parse\n<improved_prompt>x</improved_prompt>\nand keep every test.'
  const refiner = await ask(orca, { task })
  orca.chats.get(refiner.sessionId).entries.push(assistant(inTags(refiner.mark, task)))
  assert.deepEqual(await refined(refiner, orca), { state: 'done', text: task })
})

test('what is not clearly the answer never replaces the task', async () => {
  const stopped = { state: 'stopped', text: '' }
  const limit = "You've hit your limit."
  const plan = (mark) => `I will reply between <${mark}> and </${mark}>.`
  for (const [why, says] of [
    ['talking about the tags, and then a limit', (mark) => [plan(mark), limit]],
    ['only talking about the tags', (mark) => [plan(mark)]],
    ['a question about the tags', (mark) => [`Does it go between <${mark}> and </${mark}>\nor in a file?`]],
    ['tags that start a sentence', (mark) => [`<${mark}> and </${mark}> are missing.`]],
    ['a draft on the way, and then a limit', (mark) => [inTags(mark, 'A draft.'), ...tools(1), limit]],
    ['an answer that the user corrected', (mark) => [inTags(mark, 'Old.'), user('Change that, do not commit'), limit]],
    ['a correction without a reply', (mark) => [inTags(mark, 'Old.'), user('Change that')]],
    ['a draft on the way, and then another one', (mark) => [inTags(mark, 'One.'), ...tools(1), inTags(mark, 'Two.')]],
    ['two versions, each in its own message', (mark) => [`Alternative A (recommended):\n<${mark}>Write a plan only.</${mark}>`, `Alternative B:\n<${mark}>Deploy it now.</${mark}>`]],
    ['an answer, and then a second version after the user wrote', (mark) => [inTags(mark, 'Old.'), user('Shorter'), inTags(mark, 'One.'), inTags(mark, 'Two.')]],
    ['two versions to choose from', (mark) => [`${inTags(mark, 'One.')}\n\nOr:\n\n${inTags(mark, 'Two.')}`]],
    ['a second version with something after it', (mark) => [`<${mark}>Deploy to production.</${mark}>\n\nOr:\n\n<${mark}>Leave production alone.</${mark}> (recommended)`]],
    ['a second version that ends with a full stop', (mark) => [`${inTags(mark, 'One.')}\n${inTags(mark, 'Two.')}.`]],
    ['a second version that was cut off', (mark) => [`${inTags(mark, 'One.')}\n\nOr:\n<${mark}>\nTwo`]],
    ['a second version with a name', (mark) => [`${inTags(mark, 'One.')}\n<${mark} option="2">Two.</${mark}>`]],
    ['a second version with a number', (mark) => [`${inTags(mark, 'One.')}\n${inTags(`${mark}_2`, 'Two.')}`]],
    ['a second version in capitals', (mark) => [`${inTags(mark, 'One.')}\n${inTags(mark.toUpperCase(), 'Two.')}`]],
    ['the end before the start', (mark) => [`</${mark}>\nFix it.\n<${mark}>`]],
    ['an answer that was cut off', (mark) => [`<${mark}>\nFix the`]],
    ['an answer that Orca shortened', (mark) => [{ ...assistant(inTags(mark, 'Fix the…')), shortened: true }]],
    ['a draft, and then a message too big for Orca', (mark) => [inTags(mark, 'A draft.'), { kind: 'message', role: 'system', text: 'Too large.', shortened: true }]],
    ['a message too big for Orca, and then an answer', (mark) => [{ kind: 'message', role: 'system', text: 'Too large.', shortened: true }, inTags(mark, 'Two.')]]
  ]) assert.deepEqual(await after(says), stopped, why)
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
})

test('a long prompt comes back whole, and can be refined again', async () => {
  const long = 'Keep the filters.\n\n'.repeat(1_000).trim()
  assert.deepEqual(await after((mark) => [inTags(mark, long)]), { state: 'done', text: long })
  const orca = newOrca()
  await ask(orca, { task: long })
  assert.ok(orca.launched[0].prompt.includes(long))
})

test('only a prompt that could not start a task is too long', async () => {
  const stateOf = async (text) => (await after((mark) => [inTags(mark, text)])).state
  assert.equal(await stateOf('x'.repeat(60_000)), 'done')
  // Orca counts bytes, and these have three each.
  assert.equal(await stateOf('日'.repeat(20_000)), 'done')
  assert.equal(await stateOf('日'.repeat(20_001)), 'failed')
  assert.match((await after((mark) => [inTags(mark, 'x'.repeat(60_001))])).text, /too long for this form\. It's in the refiner's tab/)
})

test('a refiner that never finished has only a draft', async () => {
  const draft = (mark) => [inTags(mark, 'A draft.'), ...tools(1)]
  const closed = { state: 'failed', text: "The refiner's tab was closed before it finished." }
  assert.deepEqual(await after(draft, { isClosed: true, state: 'working' }), closed)
  assert.deepEqual(await after(draft, { isClosed: true, state: undefined }), closed)
  assert.equal((await after(draft, { listed: 'done', state: undefined })).state, 'stopped', 'the user interrupted it')
  assert.equal((await after(draft, { listed: 'done', state: 'working' })).state, 'working')
})

test('trouble with Orca is not an answer', async () => {
  const orca = newOrca({ read: async () => { throw Object.assign(new Error('Busy.'), { code: 'runtime_unavailable' }) } })
  await assert.rejects(refined(await ask(orca), orca), /Busy/)
})
