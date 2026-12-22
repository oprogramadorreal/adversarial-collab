// Run with `orca plugin test .`: these need the panel runtime that Orca ships.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from '../src/panel'
import type { View } from '../src/protocol'

const TEXT = { label: 'What do you want done?' }
const here = { id: 'identity:my-app', name: 'my-app', branch: 'main', isOnThisComputer: true }
const elsewhere = { id: 'identity:other', name: 'other', branch: 'dev', isOnThisComputer: true }
const running: View = {
  id: 'csv-1a2b', title: 'Add a CSV export', isOver: false, notice: null, rounds: [], pullRequest: null, plan: null, retry: null,
  agents: [
    { name: 'Claude Code', role: 'Lead', sessionId: 'lead-id', doing: 'Working', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer', sessionId: 'reviewer-id', doing: 'Writing its own take', tone: 'accent' }
  ]
}

let panel: TestPanel
afterEach(() => panel?.unmount())

/** `world.run` is what the worker answers for the newest run, unless there's a `trouble`. Tests change them. */
async function open(world: { run?: View | null; trouble?: string; hasCommand?: boolean; start?: (input: unknown) => View | Promise<View>; command?: (add: boolean) => boolean; persisted?: object } = {}) {
  const host = mockHost({
    requests: {
      'collab.look': ({ workspaceId }) => {
        if (world.trouble) throw new Error(world.trouble)
        const isElsewhere = workspaceId === elsewhere.id
        return { workspace: isElsewhere ? elsewhere : here, run: isElsewhere ? null : (world.run ?? null), hasCommand: world.hasCommand ?? false }
      },
      'collab.start': async (input) => (world.run = world.start ? await world.start(input) : running),
      'collab.preview': ({ lead }) => [{ name: 'Lead', text: `${lead} leads` }],
      'collab.command': ({ add }) => (world.command ? world.command(add) : add)
    }
  })
  panel = await mount(panelModule, { host, persisted: world.persisted })
  await goTo(here)
}
const goTo = ({ id, name, branch }: typeof here) =>
  panel.emit('workspace.changed', { context: { workspaceId: id, displayName: name, branch, terminals: [] } })
const asked = (name: string) =>
  (panel.host.callsOf('plugin.request') as { name: string; input: Record<string, unknown> }[]).filter((call) => call.name === name)
const sees = (text: string | RegExp) => panel.find({ text }) !== null
const isClean = () => assert.deepEqual([panel.errors, panel.warnings, panel.refusals], [[], [], []])

test('starting a task sends every choice, empties the form and shows the run', async () => {
  await open()
  await panel.type(TEXT, 'Add a CSV export')
  await panel.select({ label: 'Who leads' }, 'codex')
  assert.ok(sees(/One Claude Code chat\./))
  await panel.select({ label: 'Reviewers' }, '2')
  assert.ok(sees(/Two Claude Code chats/))
  await panel.select({ label: 'Finish with' }, 'plan')
  await panel.press({ role: 'button', text: 'Start' })
  assert.deepEqual(asked('collab.start').map(({ input }) => input), [
    { task: 'Add a CSV export', lead: 'codex', reviewers: '2', goal: 'plan', workspaceId: here.id }
  ])
  assert.ok(sees('Add a CSV export') && sees('Writing its own take'))
  assert.deepEqual(panel.persisted.workspace.form, { task: '', reviewers: '1', goal: 'pr' })
  assert.equal(panel.persisted.plugin.lead, 'codex')
  isClean()
})

test('Ctrl+Enter starts, and an empty form does not', async () => {
  await open()
  assert.equal(panel.tree() !== null && panel.find({ role: 'button', text: 'Start' })?.props.disabled, true)
  await panel.type(TEXT, '  ', { submit: true })
  assert.equal(asked('collab.start').length, 0)
  await panel.type(TEXT, 'Fix it', { replace: true, submit: true })
  assert.equal(asked('collab.start').length, 1)
})

test('a start that is refused says why and keeps the text', async () => {
  await open({ start: () => { throw new Error("Orca can't find Codex on this computer.") } })
  await panel.type(TEXT, 'Fix it', { submit: true })
  assert.ok(sees("Orca can't find Codex on this computer."))
  assert.equal(panel.valueOf(TEXT), 'Fix it')
  assert.equal(panel.find({ role: 'button', text: 'Start' })?.props.disabled, false)
  await panel.press({ role: 'button', text: 'OK' })
  assert.ok(!sees("Orca can't find Codex on this computer."))
  assert.equal(panel.valueOf(TEXT), 'Fix it')
})

test('when it cannot look, it says why and can check again', async () => {
  const world = { run: running, trouble: 'Orca is still starting.' }
  await open(world)
  assert.ok(sees('Orca is still starting.') && !panel.find(TEXT))
  await panel.press({ role: 'button', text: 'Check again' })
  assert.ok(sees('Orca is still starting.'))
  world.trouble = ''
  await panel.press({ role: 'button', text: 'Check again' })
  assert.ok(sees('Writing its own take') && !sees('Orca is still starting.'))
})

test('New task brings the form back, with a way to return', async () => {
  await open({ run: running })
  await panel.press({ role: 'button', text: 'New task' })
  assert.ok(panel.find(TEXT) && sees('Two at once would change the same files.'))
  await panel.post('collab.changed', null)
  assert.ok(panel.find(TEXT), 'news about that run must not take the form away')
  await panel.press({ role: 'button', text: 'Show it' })
  assert.ok(sees('Writing its own take'))
})

test('a finished task is one press away', async () => {
  await open({ run: { ...running, isOver: true } })
  await panel.press({ role: 'button', text: 'New task' })
  assert.ok(panel.find(TEXT) && !sees('Two at once would change the same files.'))
  await panel.press({ role: 'button', text: 'Back to the last task' })
  assert.ok(sees('Writing its own take'))
})

test('Try again puts the same request back in the form', async () => {
  const retry = { task: 'Fix it all', reviewers: '2', goal: 'plan' }
  await open({ run: { ...running, isOver: true, retry } })
  await panel.press({ role: 'button', text: 'Try again' })
  assert.deepEqual([TEXT, { label: 'Reviewers' }, { label: 'Finish with' }].map((query) => panel.valueOf(query)), ['Fix it all', '2', 'plan'])
  await panel.type(TEXT, 'Fix half of it', { replace: true })
  await panel.press({ role: 'button', text: 'Back to the last task' })
  await panel.press({ role: 'button', text: 'Try again' })
  assert.equal(panel.valueOf(TEXT), 'Fix half of it', 'what was changed since then must stay')
})

test('the prompts follow the choices while they are open', async () => {
  await open()
  assert.equal(asked('collab.preview').length, 0)
  await panel.toggle({ label: 'See the prompts' })
  await panel.toggle({ label: 'Lead' })
  assert.ok(JSON.stringify(panel.tree()).includes('claude leads'))
  await panel.select({ label: 'Who leads' }, 'codex')
  assert.ok(JSON.stringify(panel.tree()).includes('codex leads'))
  await panel.toggle({ label: 'See the prompts' })
  await panel.select({ label: 'Who leads' }, 'claude')
  assert.equal(asked('collab.preview').length, 2)
  isClean()
})

test('the slash command has a switch that shows how things are', async () => {
  const COMMAND = { label: 'Slash command' }
  await open({ hasCommand: true, command: (add) => { if (add) throw new Error("There's already another skill there."); return false } })
  await panel.toggle({ label: 'Start from a chat instead' })
  assert.equal(panel.valueOf(COMMAND), true)
  await panel.toggle(COMMAND)
  assert.equal(panel.valueOf(COMMAND), false)
  await panel.toggle(COMMAND)
  assert.deepEqual(asked('collab.command').map(({ input }) => input), [{ add: false }, { add: true }])
  assert.equal(panel.valueOf(COMMAND), false, 'a switch must not look on when it failed')
  assert.ok(sees("There's already another skill there."))
})

test('it looks again when the run or one of its chats changes, and only then', async () => {
  const world = { run: running }
  await open(world)
  const looks = () => asked('collab.look').length
  const status = (paneKey: string, state: 'working' | 'blocked') =>
    panel.emit('agent.status.changed', { workspaceId: null, paneKey, state, receivedAt: 1 })
  assert.equal(looks(), 1)
  await status('structured-agent-session-someone-else:1', 'blocked')
  assert.equal(looks(), 1)
  await status('structured-agent-session-reviewer-id:1', 'working')
  await status('structured-agent-session-reviewer-id:1', 'working')
  assert.equal(looks(), 2)
  world.run = { ...running, isOver: true, notice: { tone: 'success', title: 'Approved', text: 'By the reviewer.' } }
  await panel.post('collab.changed', null)
  assert.equal(looks(), 3)
  assert.ok(sees('By the reviewer.'))
})

test('another workspace has its own run and its own draft', async () => {
  await open({ run: running })
  await goTo(elsewhere)
  assert.ok(sees('other, branch dev') && !sees('Add a CSV export'))
  await panel.type(TEXT, 'Something else', { submit: true })
  assert.equal(asked('collab.start')[0].input.workspaceId, elsewhere.id)
  await panel.emit('workspace.changed', { context: null })
  assert.equal(panel.find({ type: 'EmptyState' })?.props.title, 'Open a project first')
})

test('leaving while a task starts does not touch the other workspace', async () => {
  let left: Promise<void> | undefined
  await open({
    start: async () => {
      left = goTo(elsewhere)
      await new Promise((resolve) => setTimeout(resolve, 50))
      return running
    }
  })
  await panel.type(TEXT, 'Fix it')
  // Pressing twice still starts it once.
  await Promise.all([panel.submit(TEXT), panel.submit(TEXT)])
  await left
  assert.equal(asked('collab.start').length, 1)
  assert.ok(sees('other, branch dev') && !sees('Add a CSV export'))
  assert.equal(panel.valueOf(TEXT), 'Fix it', 'the form of the workspace on screen must stay as it is')
})

test('a run shows who is doing what, and each round in full', async () => {
  const detail = 'Commit 4f1c2ab. Reviewer A approved, Reviewer B blocked'
  await open({ run: { ...running, rounds: [{ title: 'Round 1: blocked', detail, tone: 'danger' }] } })
  assert.ok(sees('Claude Code Lead') && sees('Working') && sees('Codex Reviewer') && sees('Writing its own take'))
  assert.equal(panel.find({ type: 'Text', text: 'Round 1: blocked' })?.props.tone, 'danger')
  // As a row's description, Orca would cut it off after one line. The end says who blocked it.
  assert.ok(panel.find({ type: 'Text', text: detail }))
  isClean()
})

test('the pull request opens in the browser', async () => {
  await open({ run: { ...running, isOver: true, pullRequest: 'https://github.com/example/my-app/pull/12' } })
  await panel.press({ role: 'button', text: 'Open the pull request' })
  assert.deepEqual(panel.host.callsOf('shell.openExternal'), [{ url: 'https://github.com/example/my-app/pull/12' }])
  isClean()
})
