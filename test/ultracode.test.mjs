import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { approve, fakeOrca, MODELS, newFolder, write } from './helpers.mjs'
import { ask } from '../src/ask.mjs'
import { chooseModel, chosenModels } from '../src/models.mjs'
import { review } from '../src/review.mjs'
import { startRun } from '../src/start.mjs'
import { listRuns, loadRun } from '../src/store.mjs'
import { switchUltracode } from '../src/ultracode.mjs'
import { viewOf } from '../src/view.mjs'

const COMMAND = '/effort ultracode'
beforeEach(() => rmSync(join(homedir(), '.adversarial-collab', 'models.json'), { force: true }))

const saying = (reply) => Object.assign(fakeOrca(), { answerCommand: () => reply })
const start = (more, orca = fakeOrca()) =>
  startRun({ task: 'Fix it', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), ...more }, { orca }).then(({ id, notes }) => ({ run: loadRun(id), orca, notes }))
/** Which chats got it turned on, and which ones off. */
const switched = ({ commands }) => ['', ' off'].map((end) => commands.filter(({ text }) => text === COMMAND + end).map(({ id }) => id))

test('it is on before the agent gets its task, with the effort that was chosen', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'high' })
  const { run, orca } = await start({ ultracode: ['lead'] })
  assert.deepEqual(orca.launched.map(({ agent, model, effort }) => [agent, model, effort]), [['codex', undefined, undefined], ['claude', 'opus', 'high']])
  assert.deepEqual(orca.chats.get('claude-2').entries.map(({ text }) => text.includes('Fix it') || text), [COMMAND, 'Ultracode on (this session only): dynamic workflows on every task. Effort stays high.', true, 'claude-2: my own take.'])
  assert.equal(orca.commands.length, 1, 'Codex has no such thing')
  assert.deepEqual([run.status, run.lead.sessionId, run.lead.setup, run.lead.step], ['running', 'claude-2', 'Opus 5.6, High, Ultracode', undefined])
})

test('it needs no model of its own', async () => {
  const { run, orca } = await start({ ultracode: ['lead'] })
  assert.deepEqual([orca.launched[1].model, run.lead.setup], [undefined, 'Ultracode'])
})

test('one reviewer can have it without the other', async () => {
  const { orca } = await start({ lead: 'codex', reviewers: 2, ultracode: ['B'] })
  assert.deepEqual(switched(orca), [['claude-2'], ['claude-1']])
})

test("off is off, also when Claude Code's own settings turn it on", async () => {
  const { run, orca } = await start()
  assert.deepEqual([switched(orca), run.lead.setup, run.status], [[[], ['claude-2']], undefined, 'running'])
  assert.deepEqual(viewOf(run).notices.filter(({ title }) => /Ultracode/.test(title)), [])
  const refusing = saying({ status: 'refused' })
  await assert.rejects(start({}, refusing), /couldn't be turned off for the lead/)
  assert.equal(refusing.launched[1].prompt, '')
})

test("a reviewer's own take is about the task, never about Ultracode", async () => {
  const { run, orca } = await start({ lead: 'codex', ultracode: ['A'] })
  assert.match(await ask(run.id, 'Here is my approach', { orca }), /own take before seeing yours ──\nclaude-1: my own take\.\n/)

  const silent = await start({ lead: 'codex', ultracode: ['A'] })
  const chat = silent.orca.chats.get('claude-1')
  chat.entries = chat.entries.filter(({ text }) => !text.includes('my own take'))
  assert.equal(await ask(silent.run.id, 'Here is my approach', { orca: silent.orca }), '── Reviewer (Claude Code), answering you ──\nFine.')
})

test('when it may not be off, the task goes on and the person hears about it', async () => {
  // Claude Code before 2.1.284 has no "off".
  const said = 'Invalid argument: ultracode off'
  const { run, notes } = await start({ lead: 'codex', reviewers: 2 }, saying(said))
  assert.equal(run.status, 'running')
  assert.deepEqual(notes.map((note) => note.slice(0, 41)), ['Ultracode may be on for Reviewer A, if th', 'Ultracode may be on for Reviewer B, if th'])
  const warning = (run) => viewOf(run).notices.filter(({ title }) => /Ultracode/.test(title)).map(({ title, text }) => [title, text.includes(`It said: ${said}`)])
  assert.deepEqual(warning(run), [['Ultracode may be on for Reviewer A and Reviewer B', true]])
  assert.deepEqual(warning({ ...run, status: 'needs-human' }), [], 'afterwards it no longer matters')
  assert.deepEqual(warning((await start({}, saying(said))).run), [['Ultracode may be on for the lead', true]])
  for (const reply of ['Ultracode on', { outcome: 'success' }]) {
    const { run: other } = await start({}, saying(reply))
    assert.ok(other.lead.notOff, 'only a clear answer counts as off')
  }
})

/** Orca took the task, or not, and its answer got lost. */
const losing = (arrives, data) => {
  const orca = fakeOrca()
  const { send } = orca
  orca.send = async (id, text) => {
    if (text.startsWith(COMMAND) || orca.chats.get(id).prompt) return send(id, text)
    if (arrives) await send(id, text)
    throw Object.assign(new Error("Orca didn't answer in time."), { code: 'timeout', data })
  }
  return orca
}

test('a task that arrived counts, also when the answer to sending it got lost', async () => {
  const { run } = await start({}, losing(true))
  assert.deepEqual([run.status, run.lead.step, run.problem], ['running', undefined, undefined])
})

test('when nobody knows if the lead got its task, it stays in sight and is not started again', async () => {
  const orca = losing(false)
  await assert.rejects(start({}, orca), /didn't answer in time/)
  const see = (run) => viewOf(run, { chats: [{ orcaSessionId: 'claude-2', state: 'working' }, { orcaSessionId: 'codex-1', state: 'done' }] })
  const run = listRuns()[0]
  const { agents, notices, mayStillWork, retry } = see(run)
  assert.deepEqual([agents.map(({ role, doing }) => [role, doing]), notices.map(({ title }) => title), mayStillWork], [[['Lead', 'Working']], ['The lead may be working already'], true])
  assert.equal(retry.task, 'Fix it', 'the text is still there')
  // Whoever was starting it is gone, right at that moment.
  assert.equal(viewOf({ ...run, status: 'starting', createdAt: 0 }).mayStillWork, true)

  // Its first command says that it has the task.
  await ask(run.id, 'Here is my approach', { orca })
  const after = loadRun(run.id)
  assert.deepEqual([after.status, after.problem, see(after).mayStillWork, see(after).notices], ['running', undefined, false, []])

  await assert.rejects(start({}, orca), /didn't answer in time/)
  const { id, workspace } = listRuns()[0]
  orca.answer = approve
  await review(id, { plan: write(workspace, 'plan.md', '1. Fix it.'), orca })
  assert.deepEqual([loadRun(id).status, loadRun(id).lead.step, loadRun(id).problem], ['approved', undefined, undefined])
})

test('what the lead has done already stays, whatever Orca says about its task afterwards', async () => {
  for (const isLost of [false, true]) {
    const orca = fakeOrca()
    orca.answer = approve
    const { send, read } = orca
    orca.send = async (id, text) => {
      if (id !== 'claude-2' || text.startsWith(COMMAND)) return send(id, text)
      const run = listRuns()[0]
      await review(run.id, { plan: write(run.workspace, 'plan.md', '1. Do it.'), orca })
      if (!isLost) return send(id, text)
      orca.read = async (chat) => (chat === id ? { entries: [] } : read(chat))
      throw Object.assign(new Error("Orca didn't answer in time."), { code: 'timeout' })
    }
    const starting = start({}, orca)
    if (isLost) await assert.rejects(starting, /didn't answer in time/)
    else await starting
    const run = listRuns()[0]
    assert.deepEqual([run.status, run.problem, viewOf(run).retry], ['approved', undefined, null])
  }
})

test('a task that certainly did not arrive can be started again', async () => {
  await assert.rejects(start({}, losing(false, { effectsApplied: false })), /didn't answer in time/)
  const { agents, notices, mayStillWork } = viewOf(listRuns()[0], { chats: [{ orcaSessionId: 'claude-2', state: 'done' }] })
  assert.deepEqual([agents, notices.map(({ title }) => title), mayStillWork], [[], ["It couldn't start"], false])
})

test('without a clear yes, the lead never gets its task', async () => {
  const no = "Ultracode needs dynamic workflows turned on (see /config). Options: low, medium, high, xhigh, max, auto"
  for (const [reply, why] of [[no, /for the lead, so the task stopped there\. Claude Code says: Ultracode needs dynamic workflows/], ['Unknown command: /effort', /Unknown command/], [{ status: 'refused' }, /didn't take the command/], [{ reply: 'Ultracode on', outcome: 'interrupted' }, /didn't take the command/], [{ reply: 'Ultracode on', status: 'fenced' }, /didn't take the command/]]) {
    const orca = saying(reply)
    await assert.rejects(start({ ultracode: ['lead'] }, orca), why)
    assert.deepEqual([switched(orca)[0], orca.launched[1].prompt], [['claude-2'], ''])
    const run = listRuns()[0]
    assert.deepEqual([run.status, run.lead.sessionId], ['failed', 'claude-2'])
    assert.match(run.problem, why)
  }
  const orca = saying(no)
  await assert.rejects(start({ lead: 'codex', ultracode: ['A'] }, orca), /for the reviewer/)
  assert.equal(orca.launched.length, 1, 'the lead does not even open')
})

test('the command is sent once, also when Orca is busy for a moment', async () => {
  const orca = fakeOrca()
  for (const method of ['read', 'wait']) {
    const real = orca[method]
    let failures = 1
    orca[method] = async (...args) => {
      if (failures-- > 0) throw Object.assign(new Error('Orca is busy.'), { code: 'runtime_unavailable' })
      return real(...args)
    }
  }
  await start({ ultracode: ['lead'] }, orca)
  assert.equal(orca.commands.length, 1)
})

test('it stops waiting for an answer at some point', async () => {
  for (const isOn of [true, false]) {
    const orca = saying({ working: true })
    await orca.launchChat({ agent: 'claude' })
    await assert.rejects(switchUltracode('claude-1', isOn, 'the lead', orca, 0), /Claude Code didn't answer in time\./)
    assert.equal(orca.commands.length, 1)
  }
  // The turn is over, but the command is nowhere to be seen. What was said before doesn't count.
  const orca = fakeOrca()
  await orca.launchChat({ agent: 'claude' })
  orca.read = async () => ({ entries: [{ role: 'assistant', text: 'Ultracode on' }] })
  await assert.rejects(switchUltracode('claude-1', true, 'the lead', orca, 0), /didn't answer in time/)
})

test('what the panel shows as on is refused before anything opens when it is not available now', async () => {
  const orca = fakeOrca()
  const before = listRuns().length
  chooseModel('lead', 'claude', { model: 'haiku', effort: '' })
  await assert.rejects(start({ ultracode: ['lead'] }, orca), { message: "You turned on Ultracode for the lead. It isn't available with Haiku 4.5 now. Turn it off in the panel, or choose another model." })
  chooseModel('lead', 'claude', { model: '', effort: '' })
  orca.models = async () => MODELS.claude.map((model) => ({ ...model, isDefault: false }))
  await assert.rejects(start({ ultracode: ['lead'] }, orca), /It isn't available with the default model now/)
  orca.models = async () => { throw new Error('Signed out.') }
  await assert.rejects(start({ ultracode: ['lead'] }, orca), { message: "Try again, or turn off Ultracode for the lead. Orca can't list the models of Claude Code now: Signed out." })
  assert.deepEqual([orca.launched.length, listRuns().length], [0, before])
})

test('from a chat, what is saved counts where the model has it, and never blocks', async () => {
  chooseModel('A', 'claude', { model: '', effort: '', ultracode: true })
  chooseModel('B', 'claude', { model: 'haiku', effort: '', ultracode: true })
  chooseModel('lead', 'codex', { model: '', effort: '', ultracode: true })
  const { run, orca, notes } = await start({ lead: 'codex', reviewers: 2, leadChat: 'my-chat' })
  assert.deepEqual(switched(orca), [['claude-1'], ['claude-2']])
  assert.deepEqual(notes, ["Ultracode is saved as on for Reviewer B, but it can't be turned on in this task. It isn't available with Haiku 4.5 now."])
  assert.deepEqual(run.reviewers.map(({ setup }) => setup), ['Ultracode', 'Haiku 4.5'])
  const unlisted = Object.assign(fakeOrca(), { models: async () => { throw new Error('Signed out.') } })
  const other = await start({ lead: 'codex', leadChat: 'my-chat' }, unlisted)
  assert.deepEqual([switched(unlisted), other.run.reviewers[0].leftOut], [[[], ['claude-1']], undefined])
  assert.deepEqual(other.notes, ["Ultracode is saved as on for the reviewer, but it can't be turned on in this task. Orca can't list the models of Claude Code now: Signed out."])
})

test('a lead that is already open keeps what it has', async () => {
  chooseModel('lead', 'claude', { model: 'opus', effort: 'high', ultracode: true })
  const { run, orca } = await start({ leadChat: 'my-chat' })
  assert.deepEqual([orca.commands.length, run.lead.setup, run.status], [0, undefined, 'running'])
})

test('what the person hears about one agent fits together', async () => {
  chooseModel('A', 'claude', { model: '', effort: '', ultracode: true })
  const orca = Object.assign(saying('Invalid argument: ultracode off'), { models: async () => { throw new Error('Signed out.') } })
  const { notes } = await start({ lead: 'codex', leadChat: 'my-chat' }, orca)
  assert.equal(notes.length, 2)
  assert.ok(notes[0].includes("can't be turned on in this task") && notes[1].includes('may be on') && !notes.join().includes("it's off"))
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
  const orca = fakeOrca()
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

  const run = { ...listRuns()[0], status: 'starting' }
  run.lead.step = 'opening'
  const { agents, notices } = viewOf(run, { chats: [{ orcaSessionId: run.lead.sessionId, state: 'blocked' }] })
  assert.deepEqual([agents[0].doing, notices[0].title], ['Needs you in its tab', 'The lead needs you'])
})
