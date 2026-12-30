import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fakeOrca, MODELS, newFolder, ULTRACODE_ON } from './helpers.mjs'
import { ask } from '../src/ask.mjs'
import { chooseModel, chosenModels } from '../src/models.mjs'
import { startRun } from '../src/start.mjs'
import { listRuns, loadRun } from '../src/store.mjs'
import { turnOnUltracode } from '../src/ultracode.mjs'
import { viewOf } from '../src/view.mjs'

const COMMAND = '/effort ultracode'
beforeEach(() => rmSync(join(homedir(), '.adversarial-collab', 'models.json'), { force: true }))

const on = (reply = ULTRACODE_ON) => fakeOrca((text) => (text === COMMAND ? reply : 'Fine.'))
const start = (more, orca = on()) =>
  startRun({ task: 'Fix it', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), ...more }, { orca }).then(({ id }) => ({ run: loadRun(id), orca }))
const commands = ({ sent }) => sent.filter(({ text }) => text === COMMAND).map(({ id }) => id)

test('it is on before the agent gets its task, with the effort that was chosen', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'high' })
  const { run, orca } = await start({ ultracode: ['lead'] })
  assert.deepEqual(orca.launched.map(({ agent, model, effort, prompt }) => [agent, model, effort, Boolean(prompt)]), [['codex', undefined, undefined, true], ['claude', 'opus', 'high', false]])
  assert.deepEqual(orca.sent.map(({ text }) => text.includes('Fix it') || text), [COMMAND, true])
  assert.deepEqual([run.status, run.lead.sessionId, run.lead.setup, run.lead.isOpening], ['running', 'claude-2', 'Opus 5.6, High, Ultracode', undefined])
})

test('it needs no model of its own', async () => {
  const { run, orca } = await start({ ultracode: ['lead'] })
  assert.deepEqual([orca.launched[1].model, run.lead.setup], [undefined, 'Ultracode'])
})

test('one reviewer can have it without the other', async () => {
  const { orca } = await start({ lead: 'codex', reviewers: 2, ultracode: ['B'] })
  assert.deepEqual(commands(orca), ['claude-2'])
  assert.deepEqual(orca.launched.map(({ prompt }) => Boolean(prompt)), [true, false, true])
})

test("a reviewer's own take is about the task, never about Ultracode", async () => {
  const { run, orca } = await start({ lead: 'codex', ultracode: ['A'] })
  assert.match(await ask(run.id, 'Here is my approach', { orca }), /own take before seeing yours ──\nclaude-1: my own take\.\n/)

  const silent = await start({ lead: 'codex', ultracode: ['A'] })
  const chat = silent.orca.chats.get('claude-1')
  chat.entries = chat.entries.filter(({ text }) => !text.includes('my own take'))
  assert.equal(await ask(silent.run.id, 'Here is my approach', { orca: silent.orca }), '── Reviewer (Claude Code), answering you ──\nFine.')
})

test('without a clear yes, the lead never gets its task', async () => {
  const no = "Ultracode needs dynamic workflows turned on (see /config). Options: low, medium, high, xhigh, max, auto"
  for (const [reply, why] of [[no, /for the lead, so the task stopped there\. Claude Code says: Ultracode needs dynamic workflows/], ['Unknown command: /effort', /Unknown command/], [{ status: 'refused' }, /didn't say that it's on/]]) {
    const orca = on(reply)
    await assert.rejects(start({ ultracode: ['lead'] }, orca), why)
    assert.deepEqual(orca.sent.map(({ text }) => text), [COMMAND])
    const run = listRuns()[0]
    assert.deepEqual([run.status, run.lead.sessionId], ['failed', 'claude-2'])
    assert.match(run.problem, why)
  }
  const orca = on(no)
  await assert.rejects(start({ lead: 'codex', ultracode: ['A'] }, orca), /for the reviewer/)
  assert.equal(orca.launched.length, 1, 'the lead does not even open')
})

test('the command is sent once, also when Orca is busy for a moment', async () => {
  const orca = on()
  for (const method of ['read', 'wait']) {
    const real = orca[method]
    let failures = 1
    orca[method] = async (...args) => {
      if (failures-- > 0) throw Object.assign(new Error('Orca is busy.'), { code: 'runtime_unavailable' })
      return real(...args)
    }
  }
  await start({ ultracode: ['lead'] }, orca)
  assert.equal(commands(orca).length, 1)
})

test('it stops waiting for an answer at some point', async () => {
  const orca = on({ working: true })
  await orca.launchChat({ agent: 'claude' })
  await assert.rejects(turnOnUltracode('claude-1', 'the lead', orca, 0), /Claude Code didn't say that it's on\./)
  assert.equal(commands(orca).length, 1)
})

test('what the panel shows as on is refused before anything opens when it is not available now', async () => {
  const orca = on()
  const before = listRuns().length
  chooseModel('lead', 'claude', { model: 'haiku', effort: '' })
  await assert.rejects(start({ ultracode: ['lead'] }, orca), { message: "You turned on Ultracode for the lead, and it isn't available with Haiku 4.5 now. Turn it off in the panel, or choose another model." })
  chooseModel('lead', 'claude', { model: '', effort: '' })
  orca.models = async () => MODELS.claude.map((model) => ({ ...model, isDefault: false }))
  await assert.rejects(start({ ultracode: ['lead'] }, orca), /isn't available with the default model now/)
  orca.models = async () => { throw new Error('Signed out.') }
  await assert.rejects(start({ ultracode: ['lead'] }, orca), { message: "Try again, or turn off Ultracode for the lead. Orca can't list the models of Claude Code now: Signed out." })
  assert.deepEqual([orca.launched.length, listRuns().length], [0, before])
})

test('from a chat, what is saved counts where the model has it, and never blocks', async () => {
  chooseModel('A', 'claude', { model: '', effort: '', ultracode: true })
  chooseModel('B', 'claude', { model: 'haiku', effort: '', ultracode: true })
  chooseModel('lead', 'codex', { model: '', effort: '', ultracode: true })
  const { run, orca } = await start({ lead: 'codex', reviewers: 2, leadChat: 'my-chat' })
  assert.deepEqual(commands(orca), ['claude-1'])
  assert.deepEqual(run.reviewers.map(({ setup }) => setup), ['Ultracode', 'Haiku 4.5'])
  const unlisted = Object.assign(on(), { models: async () => { throw new Error('Signed out.') } })
  await start({ lead: 'codex', leadChat: 'my-chat' }, unlisted)
  assert.deepEqual(commands(unlisted), [])
})

test('a lead that is already open keeps what it has', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'high', ultracode: true })
  const { run, orca } = await start({ leadChat: 'my-chat' })
  assert.deepEqual([commands(orca), run.lead.setup, run.status], [[], undefined, 'running'])
})

test('it is remembered without a model, and gone when it is off', () => {
  chooseModel('A', 'claude', { model: '', effort: '', ultracode: true })
  assert.deepEqual(chosenModels().A, { claude: { model: '', effort: '', ultracode: true } })
  chooseModel('A', 'claude', { model: 'opus', effort: 'max', ultracode: false })
  assert.deepEqual(chosenModels().A, { claude: { model: 'opus', effort: 'max' } })
  chooseModel('A', 'claude', { model: '', effort: '' })
  assert.deepEqual(chosenModels().A, {})
})

test('until it has its task, an agent is still opening', async () => {
  const seen = []
  const orca = on()
  const { wait } = orca
  orca.wait = async (...args) => {
    const run = listRuns()[0]
    const { agents, notices } = viewOf(run, { chats: [...orca.chats.values()].map(({ id, state }) => ({ orcaSessionId: id, state })) })
    seen.push([run.status, agents.map(({ doing }) => doing), notices])
    return wait(...args)
  }
  await start({ lead: 'codex', reviewers: 1, ultracode: ['A'] }, orca)
  await start({ ultracode: ['lead'] }, orca)
  assert.deepEqual(seen.map(([status, doing, notices]) => [status, doing[0], notices]), [['starting', 'Opening', []], ['starting', 'Opening', []]])
  assert.equal(seen[0][1][1], 'Opening')
})
