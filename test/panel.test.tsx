// Run with `orca plugin test .`: these need the panel runtime that Orca ships.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from '../src/panel'
import type { Agent, Before, ChosenModels, ModelChoice, Pause, Prompt, QueuedForm, Refined, Review, Role, TaskLine, View } from '../src/protocol'
import { MODELS } from './helpers.mjs'

const TEXT = { label: 'What do you want done?' }
const here = { id: 'identity:my-app', name: 'my-app', branch: 'main', isOnThisComputer: true }
const elsewhere = { id: 'identity:other', name: 'other', branch: 'dev', isOnThisComputer: true }
const running: View = {
  id: 'csv-1a2b', title: 'Add a CSV export', startedAt: Date.now() - 12 * 60_000, state: { text: 'Working', tone: 'accent' }, isOver: false, isApproved: false, mayStillWork: false, notices: [], stops: [],
  chats: ['lead-id', 'reviewer-id'],
  agents: [
    { name: 'Claude Code', role: 'Lead', setup: 'Opus 5.6, High', doing: 'Working', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer', setup: null, doing: 'Writing its own take', tone: 'accent' }
  ],
  finished: '', rounds: [], pullRequests: [], builtOn: [], queued: null, isFromQueue: false, plan: null, retry: null
}
const roundOf = (number: number, more = {}): View['rounds'][number] =>
  ({ number, title: `Round ${number}: blocked`, summary: '', detail: 'Commit 4f1c2ab.', startedAt: Date.now() - 4 * 60_000, isOpen: false, ...more })
const over: View = { ...running, isOver: true, agents: [], finished: 'Lead (Claude Code), Reviewer (Codex)' }
const approval: View = { ...over, isApproved: true, notices: [{ tone: 'success', title: 'Approved', text: 'By the reviewer.' }] }

let panel: TestPanel
afterEach(() => panel?.unmount())

/** `world.run` is what the worker answers for the newest run, unless there's a `trouble`. Tests change them. Antigravity is only there with `hasAntigravity`. */
async function open(world: { run?: View | null; trouble?: string; hasCommand?: boolean; start?: (input: unknown) => View | Promise<View>; command?: (add: boolean) => boolean; persisted?: object
  chosen?: ChosenModels; noCodex?: string; claude?: { models: typeof MODELS.claude; problem: string }; texts?: Partial<Record<Role, string>>; refuse?: string; before?: (name: string, input: any) => unknown; refined?: Refined; reviews?: Review[]; paused?: Pause[]; branch?: string | null; hasAntigravity?: boolean
  tasks?: TaskLine[]; last?: Before; runs?: Record<string, View>; queue?: (input: any) => { id: string } | Promise<{ id: string }>; form?: QueuedForm; cancel?: (runId: string) => void; again?: (input: any) => { id: string }; checked?: string | null } = {}) {
  const promptFor = (role: Prompt['role'], results: Prompt['results']): Prompt =>
    ({ role, text: world.texts?.[role] ?? `${role} {{task}}`, original: `${role} {{task}}`, isOwn: world.texts?.[role] !== undefined, results, problem: '' })
  const host = mockHost({
    requests: {
      'collab.look': async ({ workspaceId, runId }) => {
        await world.before?.('look', workspaceId)
        if (world.trouble) throw new Error(world.trouble)
        const isElsewhere = workspaceId === elsewhere.id
        return { workspace: isElsewhere ? elsewhere : { ...here, branch: world.branch === undefined ? here.branch : world.branch }, run: isElsewhere ? null : (world.runs?.[runId ?? ''] ?? world.run ?? null), paused: isElsewhere ? [] : (world.paused ?? []),
          tasks: isElsewhere ? [] : (world.tasks ?? []), last: isElsewhere ? null : (world.last ?? null), main: 'main', hasCommand: world.hasCommand ?? false, chosen: world.chosen ?? {}, edited: Object.keys(world.texts ?? {}) as Role[] }
      },
      'collab.models': async ({ workspaceId }) => {
        await world.before?.('models', workspaceId)
        return {
          claude: world.claude ?? { models: MODELS.claude, problem: '' },
          codex: world.noCodex ? { models: [], problem: world.noCodex } : { models: MODELS.codex, problem: '' },
          ...(world.hasAntigravity ? { antigravity: { models: MODELS.antigravity, problem: '' } } : {})
        }
      },
      'collab.chooseReviewers': async (reviewers) => {
        await world.before?.('chooseReviewers', reviewers)
        if (world.refuse) throw new Error(world.refuse)
        world.chosen = { ...world.chosen, reviewers }
        return null
      },
      'collab.resetPrompts': async ({ roles }) => {
        await world.before?.('resetPrompts', roles)
        if (world.refuse) throw new Error(world.refuse)
        world.texts = Object.fromEntries(Object.entries(world.texts ?? {}).filter(([role]) => !roles.includes(role as Role)))
        return null
      },
      'collab.choose': async ({ seat, agent, ...choice }) => {
        await world.before?.('choose', seat)
        if (world.refuse) throw new Error(world.refuse)
        world.chosen = { ...world.chosen, [seat]: { ...world.chosen?.[seat], [agent]: choice } }
        return null
      },
      'collab.refine': async (input) => {
        await world.before?.('refine', input)
        if (world.refuse) throw new Error(world.refuse)
        return { sessionId: 'refiner-id', mark: 'tag', model: 'Opus 5.6' }
      },
      'collab.refined': async (input) => {
        await world.before?.('refined', input)
        return world.refined ?? { state: 'working', text: '' }
      },
      'collab.resume': async (input) => {
        await world.before?.('resume', input)
        if (world.refuse) throw new Error(world.refuse)
        world.run = running
        return null
      },
      'collab.reviews': async (input) => {
        await world.before?.('reviews', input)
        return world.reviews ?? []
      },
      'collab.queue': async (input) => {
        if (world.refuse) throw new Error(world.refuse)
        return (await world.queue?.(input)) ?? { id: 'queued-1' }
      },
      'collab.queued': () => {
        if (!world.form) throw new Error('It has started already.')
        return world.form
      },
      'collab.cancel': ({ runId }) => {
        world.cancel?.(runId)
        return null
      },
      'collab.again': (input) => {
        if (world.refuse) throw new Error(world.refuse)
        return world.again?.(input) ?? { id: 'again-1' }
      },
      'collab.checkPrompt': async ({ text }) => {
        await world.before?.('checkPrompt', text)
        if (world.refuse) throw new Error(world.refuse)
        return world.checked === undefined ? text : world.checked
      },
      'collab.start': async (input) => (world.run = world.start ? await world.start(input) : running),
      'collab.prompts': async ({ lead, reviewers }) => {
        await world.before?.('prompts', lead)
        return [
          promptFor('lead', [{ name: 'Lead', text: `${lead} leads ${reviewers.join(' and ')}` }]),
          promptFor('reviewer', (reviewers.length === 2 ? ['Reviewer A', 'Reviewer B'] : ['Reviewer']).map((name) => ({ name, text: `${name} reviews` })))
        ]
      },
      'collab.changePrompt': async ({ role, text }) => {
        await world.before?.('changePrompt', text)
        if (world.refuse) throw new Error(world.refuse)
        const { [role]: _, ...others } = world.texts ?? {}
        world.texts = text === `${role} {{task}}` ? others : { ...others, [role]: text }
        return null
      },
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
  assert.equal(panel.valueOf({ label: 'Who leads' }), 'codex')
  assert.ok(sees(/^Reviewer Claude Code, always the opposite of the lead$/) && sees(/Opens two chat tabs here: the lead in front, and the reviewer behind it/))
  await panel.select({ label: 'Reviewers' }, '2')
  assert.ok(sees(/^Reviewer A Claude Code, always/) && sees(/^Reviewer B Claude Code, with a different focus than A$/) && sees(/Opens three chat tabs here: the lead in front, and the reviewers behind it/))
  await panel.select({ label: 'Finish with' }, 'plan')
  await panel.press({ role: 'button', text: 'Start' })
  assert.deepEqual(asked('collab.start').map(({ input }) => input), [
    { task: 'Add a CSV export', lead: 'codex', reviewers: ['claude', 'claude'], goal: 'plan', workspaceId: here.id, ultracode: [] }
  ])
  assert.ok(!draws('Antigravity'), 'nobody hears about an agent that is not there')
  assert.ok(sees('Add a CSV export') && sees('Writing its own take'))
  assert.deepEqual(panel.persisted.workspace.form, { task: '', reviewers: '1', goal: 'pr', wants: '' })
  assert.equal(panel.persisted.plugin.lead, 'codex')
  isClean()
})

test('work can stay on the branch, and the form says what each ending means before anybody chooses', async () => {
  await open()
  const FINISH = { label: 'Finish with' }
  const meanings = () => (panel.find(FINISH)?.props.options as { label: string; description: string }[]).map(({ label, description }) => `${label}: ${description}`)
  assert.equal(panel.valueOf(FINISH), 'pr')
  assert.deepEqual(meanings(), [
    "A pull request: Or a local branch, if there's no remote.",
    "Commits on this branch: Pushed to main before the review is over, if there's a remote. An open pull request is updated too.",
    'A plan only: Nothing in your project changes.'
  ])
  await panel.toggle(PROMPTS)
  await panel.select(FINISH, 'current-branch')
  assert.equal(asked('collab.prompts').at(-1)?.input.goal, 'current-branch')
  await panel.emit('workspace.changed', { context: { displayName: 'my-folder', branch: '', terminals: [] } })
  await panel.type(TEXT, 'Fix it', { submit: true })
  assert.equal(asked('collab.start')[0].input.goal, 'current-branch')
  assert.equal((panel.persisted.workspace.form as { goal: string }).goal, 'pr', 'the next task starts from the usual choice')
  isClean()
})

test('where commits go, for every kind of branch name', async () => {
  const long = 'reports_1234_add_csv_export_to_the_reports_page'
  for (const [branch, place] of [['feat/🚀ship', 'feat/🚀ship'], [long, 'this branch'], [null, "each repository's current branch"]]) {
    await open({ branch })
    const { description } = (panel.find({ label: 'Finish with' })?.props.options as { description: string }[])[1]
    assert.ok(description.startsWith(`Pushed to ${place} before the review is over, if there's a remote.`), description)
    assert.ok(!branch || sees(`my-app, branch ${branch}`), 'the full name is at the top')
    await panel.unmount()
  }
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

test('a plain folder works too, although Orca keeps its ID from the panel', async () => {
  await open()
  await panel.emit('workspace.changed', { context: { displayName: 'my-folder', branch: '', terminals: [] } })
  assert.deepEqual(asked('collab.look').at(-1)?.input, {})
  assert.ok(panel.find(TEXT) && !sees("That didn't work"))
  await panel.type(TEXT, 'Fix it', { submit: true })
  assert.equal(asked('collab.start')[0].input.workspaceId, here.id, 'the ID that the worker found')
  isClean()
})

test('two plain folders that look the same are not mixed up', async () => {
  const world = { trouble: '' }
  await open(world)
  const goToFolder = (...ids: string[]) =>
    panel.emit('workspace.changed', { context: { displayName: 'app', branch: '', terminals: ids.map((id) => ({ id })) } })
  await goToFolder('one')
  await panel.type(TEXT, 'Work on it')
  world.trouble = 'Orca is very busy.'
  await goToFolder('one', 'two')
  assert.ok(sees('Orca is very busy.') && panel.find(TEXT), 'only a new tab, so the form stays')
  await goToFolder('three')
  assert.ok(sees('Orca is very busy.') && !panel.find(TEXT), 'nothing can start in the folder from before')
  world.trouble = ''
  await panel.press({ role: 'button', text: 'Check again' })
  assert.ok(panel.find(TEXT) && !sees('Orca is very busy.'))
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
  await open({ run: approval })
  await panel.press({ role: 'button', text: 'New task' })
  assert.ok(panel.find(TEXT) && !sees('Two at once would change the same files.'))
  await panel.press({ role: 'button', text: 'Back to the last task' })
  assert.ok(sees('By the reviewer.'))
})

test('a lead that may be working is not started twice by accident', async () => {
  const run: View = { ...running, isOver: true, mayStillWork: true, retry: { task: 'Add a CSV export', lead: 'claude', reviewers: ['codex', 'codex'], goal: 'plan' } }
  await open({ run })
  assert.ok(sees('Working') && !sees('Try again'))
  await panel.press({ role: 'button', text: 'New task' })
  assert.equal(panel.valueOf(TEXT), 'Add a CSV export', 'the text is not lost')
  assert.ok(sees('Two at once would change the same files.'))
  await panel.press({ role: 'button', text: 'Show it' })
  assert.ok(sees('Working'))
  isClean()
})

test('Try again puts the same request back in the form', async () => {
  const retry = { task: 'Fix it all', lead: 'codex' as const, reviewers: ['antigravity', 'claude'] as Agent[], goal: 'plan' }
  await open({ run: { ...over, retry }, hasAntigravity: true })
  await panel.press({ role: 'button', text: 'Try again' })
  assert.deepEqual([TEXT, { label: 'Reviewers' }, { label: 'Finish with' }].map((query) => panel.valueOf(query)), ['Fix it all', '2', 'plan'])
  assert.deepEqual(team(), ['codex', 'antigravity', 'claude'], 'also after somebody chose other agents in another workspace')
  await panel.type(TEXT, 'Fix half of it', { replace: true })
  await panel.press({ role: 'button', text: 'Back to the last task' })
  await panel.press({ role: 'button', text: 'Try again' })
  assert.equal(panel.valueOf(TEXT), 'Fix half of it', 'what was changed since then must stay')
})

const LEADS = { label: 'Who leads' }
const COUNT = { label: 'Reviewers' }
const ALONE = { label: 'Who reviews' }
const A = { label: 'Who is reviewer A' }
const B = { label: 'Who is reviewer B' }
/** Who leads and who reviews, as the form shows it. */
const team = () => [LEADS, ...(panel.valueOf(COUNT) === '2' ? [A, B] : [ALONE])].map((query) => panel.valueOf(query))
const canBe = (query: { label: string }) => (panel.find(query)?.props.options as { value: string }[]).map(({ value }) => value)
const pair = (task = '') => ({ form: { task, reviewers: '2', goal: 'pr' } })

test('each reviewer can be any agent that does not lead', async () => {
  const world: Parameters<typeof open>[0] = { hasAntigravity: true, persisted: { workspace: pair('Fix it') } }
  await open(world)
  assert.deepEqual(team(), ['claude', 'codex', 'codex'])
  assert.deepEqual([LEADS, A, B].map(canBe), [['claude', 'codex', 'antigravity'], ['codex', 'antigravity'], ['codex', 'antigravity']])
  assert.ok(sees(/^Reviewer A never the same agent as the lead$/) && sees(/^Reviewer B with a different focus than A$/))
  await panel.select(A, 'antigravity')
  assert.deepEqual([team(), optionsOf(model('reviewer A'))[0], optionsOf(model('reviewer B'))[0]], [['claude', 'antigravity', 'codex'], 'Gemini Neon, default', 'GPT-6.3-Astra, default'])
  assert.deepEqual(asked('collab.chooseReviewers').map(({ input }) => input), [{ A: 'antigravity', B: 'codex' }])
  await press('Start')
  assert.deepEqual([asked('collab.start')[0].input.lead, asked('collab.start')[0].input.reviewers], ['claude', ['antigravity', 'codex']])
  assert.deepEqual(world.chosen?.reviewers, { A: 'antigravity', B: 'codex' }, 'and the next task starts from that')
  isClean()
})

test('a new lead trades places with the reviewer it was, and nobody else moves', async () => {
  await open({ hasAntigravity: true, persisted: { workspace: pair() }, chosen: { reviewers: { A: 'codex', B: 'antigravity' }, A: { codex: { model: 'luna', effort: '' } } } })
  await panel.select(LEADS, 'codex')
  assert.deepEqual(team(), ['codex', 'claude', 'antigravity'])
  assert.deepEqual([canBe(A), canBe(B)], [['claude', 'antigravity'], ['claude', 'antigravity']])
  await panel.select(LEADS, 'antigravity')
  assert.deepEqual(team(), ['antigravity', 'claude', 'codex'])
  await panel.select(LEADS, 'claude')
  assert.deepEqual(team(), ['claude', 'antigravity', 'codex'])
  await panel.select(A, 'codex')
  assert.equal(panel.valueOf(model('reviewer A')), 'luna', 'every agent keeps its own model in that seat')
  await panel.select(LEADS, 'codex')
  assert.deepEqual(team(), ['codex', 'claude', 'claude'], 'two of the same agent are fine')
  isClean()
})

test('no way through the form makes the lead its own reviewer', async () => {
  await open({ hasAntigravity: true, persisted: { workspace: pair('Fix it') } })
  const everybody = ['claude', 'codex', 'antigravity']
  for (const lead of [...everybody, ...[...everybody].reverse()]) {
    await panel.select(LEADS, lead)
    for (const count of ['1', '2']) {
      await panel.select(COUNT, count)
      for (const seat of count === '2' ? [A, B] : [ALONE]) {
        for (const agent of canBe(seat)) {
          await panel.select(seat, agent)
          const [leader, ...reviewers] = team()
          assert.ok(leader === lead && !reviewers.includes(leader) && !canBe(seat).includes(lead), `${team()}`)
        }
      }
    }
  }
  isClean()
})

test('the second reviewer is remembered while there is only one', async () => {
  await open({ hasAntigravity: true, persisted: { workspace: pair() }, chosen: { reviewers: { A: 'codex', B: 'antigravity' } } })
  await panel.select(COUNT, '1')
  assert.deepEqual([team(), panel.find(B)], [['claude', 'codex'], null])
  await panel.select(ALONE, 'antigravity')
  await panel.select(ALONE, 'codex')
  await panel.select(COUNT, '2')
  assert.deepEqual(team(), ['claude', 'codex', 'antigravity'])
})

test('an agent that is gone gives its place to one that is there, and gets it back', async () => {
  const world: Parameters<typeof open>[0] & object = {
    hasAntigravity: false, chosen: { reviewers: { A: 'antigravity', B: 'antigravity' } }, start: () => { throw new Error("Orca can't find Antigravity on this computer.") },
    persisted: { plugin: { lead: 'claude', available: ['claude', 'codex', 'antigravity'] }, workspace: pair('Fix it') }
  }
  await open(world)
  assert.ok(!draws('Antigravity') && sees(/^Reviewer A Codex, always the opposite of the lead$/))
  assert.equal(asked('collab.chooseReviewers').length, 0, 'what was chosen is still saved')
  world.hasAntigravity = true
  await goTo(elsewhere)
  await panel.select(COUNT, '2')
  assert.deepEqual(team(), ['claude', 'antigravity', 'antigravity'])
  // Turned off since the panel last asked: the refused start says so, and the form follows.
  world.hasAntigravity = false
  await panel.type(TEXT, 'Fix it', { submit: true })
  assert.ok(sees("Orca can't find Antigravity on this computer.") && !panel.find(A))
  world.start = undefined
  await panel.submit(TEXT)
  assert.deepEqual(asked('collab.start').map(({ input }) => input.reviewers), [['antigravity', 'antigravity'], ['codex', 'codex']])
  isClean()
})

test('a lead that is gone does not lead', async () => {
  await open({ persisted: { plugin: { lead: 'antigravity', refiner: 'antigravity' }, workspace: { form: { task: 'Fix it', reviewers: '1', goal: 'pr' } } } })
  assert.equal(panel.valueOf(LEADS), 'claude')
  await press('Refine prompt')
  assert.deepEqual([asked('collab.refine')[0].input.lead, asked('collab.refine')[0].input.agent], ['claude', 'claude'])
  await press('Stop waiting')
  await press('Start')
  assert.deepEqual([asked('collab.start')[0].input.lead, asked('collab.start')[0].input.reviewers], ['claude', ['codex']])
})

test('Antigravity can lead, refine, and start from a chat', async () => {
  await open({ hasAntigravity: true, persisted: { workspace: pair('Fix it') } })
  await panel.select(LEADS, 'antigravity')
  assert.deepEqual([team(), switches()], [['antigravity', 'codex', 'codex'], []], 'only Claude Code has Ultracode')
  await panel.toggle({ label: 'Start from a chat instead' })
  assert.ok(sees(/type \/adversarial-collab \(Claude Code and Antigravity\) or \$adversarial-collab \(Codex\)/))
  await panel.press({ label: 'Choose who refines it' })
  await panel.select({ label: 'Who refines it' }, 'antigravity')
  await press('Refine prompt')
  assert.deepEqual([asked('collab.refine')[0].input.lead, asked('collab.refine')[0].input.agent], ['antigravity', 'antigravity'])
  isClean()
})

test('a choice of reviewers that could not be saved goes back', async () => {
  await open({ hasAntigravity: true, refuse: 'The disk is full.' })
  await panel.select(ALONE, 'antigravity')
  assert.deepEqual([team(), sees('The disk is full.')], [['claude', 'codex'], true])
})

test('the prompts follow the choices while they are open', async () => {
  await open()
  assert.equal(asked('collab.prompts').length, 0)
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  assert.ok(draws('claude leads') && draws('Reviewer reviews'))
  await panel.select({ label: 'Who leads' }, 'codex')
  assert.ok(draws('codex leads claude'))
  await panel.select({ label: 'Reviewers' }, '2')
  assert.ok(draws('codex leads claude and claude') && draws('Reviewer A reviews') && draws('Reviewer B reviews'))
  await panel.toggle(PROMPTS)
  await panel.select({ label: 'Who leads' }, 'claude')
  assert.equal(asked('collab.prompts').length, 3)
  isClean()
})

const PROMPTS = { label: 'See and edit the prompts' }
const LEAD_TEXT = { label: 'Text for the lead' }
const draws = (text: string) => JSON.stringify(panel.tree()).includes(text)
const soon = () => new Promise((resolve) => setTimeout(resolve, 50))
const press = (text: string) => panel.press({ role: 'button', text })

test('a prompt can be edited, saved, and made the original again', async () => {
  await open()
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  assert.equal(panel.valueOf(LEAD_TEXT), 'lead {{task}}')
  assert.equal(panel.find({ role: 'button', text: 'Original text' }), null, 'it is the original')
  await panel.type(LEAD_TEXT, 'Mine: {{task}}', { replace: true })
  assert.ok(draws('Reviewer reviews'), 'only the lead is being edited')
  await press('Save')
  assert.deepEqual(asked('collab.changePrompt').map(({ input }) => input), [{ role: 'lead', text: 'Mine: {{task}}' }])
  assert.ok(panel.find({ label: 'Lead (edited)' }) && draws('claude leads') && !panel.find(LEAD_TEXT))
  assert.deepEqual(panel.persisted.plugin.drafts, {})

  await press('Edit')
  assert.equal(panel.valueOf(LEAD_TEXT), 'Mine: {{task}}')
  await press('Original text')
  assert.equal(panel.valueOf(LEAD_TEXT), 'lead {{task}}')
  assert.equal(asked('collab.changePrompt').length, 1, 'nothing is lost before Save')
  await press('Save')
  assert.ok(panel.find({ label: 'Lead' }) && !panel.find({ label: 'Lead (edited)' }))
  isClean()
})

test('the newest choices win, also when their prompts come first', async () => {
  await open({ before: (name, lead) => name === 'prompts' && lead === 'claude' && soon() })
  await Promise.all([panel.toggle(PROMPTS), panel.select({ label: 'Who leads' }, 'codex')])
  assert.deepEqual(asked('collab.prompts').map(({ input }) => input.lead), ['claude', 'codex'])
  await panel.toggle({ label: 'Lead' })
  assert.ok(draws('codex leads') && !draws('claude leads'))
})

test('what is typed while a text is being saved is not lost', async () => {
  await open({ before: (name) => name === 'changePrompt' && soon(), persisted: { plugin: { drafts: { lead: 'One {{task}}' } } } })
  await Promise.all([press('Save'), panel.type(LEAD_TEXT, 'One {{task}} and more', { replace: true })])
  assert.equal(panel.valueOf(LEAD_TEXT), 'One {{task}} and more')
  assert.deepEqual(asked('collab.changePrompt').map(({ input }) => input.text), ['One {{task}}'])
})

test('a text that is refused says why, right there, and stays', async () => {
  const world = { refuse: 'The text needs {{ask}} in every case.' }
  await open(world)
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  await panel.type(LEAD_TEXT, 'Mine', { replace: true })
  await press('Save')
  assert.ok(sees(world.refuse) && !sees("That didn't work"))
  assert.equal(panel.find(LEAD_TEXT)?.props.invalid, true)
  assert.equal(panel.valueOf(LEAD_TEXT), 'Mine')
  await panel.type(LEAD_TEXT, 'Mine, and {{ask}}', { replace: true })
  assert.ok(!sees(world.refuse), 'it no longer says that about a new text')
  await press('Cancel')
  assert.ok(draws('claude leads') && !panel.find(LEAD_TEXT))
  isClean()
})

test('an unfinished text is still there after the sidebar was closed', async () => {
  await open({ persisted: { plugin: { drafts: { lead: 'Half a sent' } } } })
  assert.equal(panel.valueOf(LEAD_TEXT), 'Half a sent')
  await panel.toggle(PROMPTS)
  await panel.post('collab.changed', null)
  assert.equal(panel.find(LEAD_TEXT), null, 'closing it is enough to get it out of the way')
  await panel.toggle(PROMPTS)
  assert.equal(panel.valueOf(LEAD_TEXT), 'Half a sent')
  isClean()
})

const QUESTION = /^Replace the texts? you edited\?$/
const isAsking = () => panel.findAll({ type: 'Callout' }).some(({ props }) => QUESTION.test(String(props.title)))
const CHANGES: [string, { label: string }, string, unknown[]][] = [
  ['the lead', LEADS, 'codex', ['codex', 'claude', 'antigravity']],
  ['how many review', COUNT, '1', ['claude', 'codex']],
  ['reviewer A', A, 'antigravity', ['claude', 'antigravity', 'antigravity']],
  ['reviewer B', B, 'codex', ['claude', 'codex', 'codex']]
]
/** Three agents, two reviewers, and a text of the lead that's saved, or that somebody is still writing. */
const edited = (isSaved: boolean): Parameters<typeof open>[0] & object => ({
  hasAntigravity: true, chosen: { reviewers: { A: 'codex', B: 'antigravity' } }, ...(isSaved ? { texts: { lead: 'Mine: {{task}}' } } : {}),
  persisted: { workspace: pair('Fix it'), ...(isSaved ? {} : { plugin: { drafts: { lead: 'Half of mine' } } }) }
})
const BEFORE = ['claude', 'codex', 'antigravity']
/** The text that the change is about, wherever it is now. */
const mine = (world: { texts?: Partial<Record<Role, string>> }) => world.texts?.lead ?? (panel.persisted.plugin.drafts as { lead?: string } | undefined)?.lead

for (const isSaved of [true, false]) {
  const which = isSaved ? 'a saved text' : 'an unfinished text'
  test(`${which} is never replaced without a yes, and Cancel changes nothing`, async () => {
    for (const [what, query, value] of CHANGES) {
      const world = edited(isSaved)
      await open(world)
      const text = mine(world)
      await panel.select(query, value)
      assert.ok(isAsking() && sees(/^You edited the text for the lead\. With .*, the original would replace it, and your edits would be gone for every new task\./), what)
      const isUntouched = () => assert.deepEqual([team(), mine(world), asked('collab.resetPrompts').length, asked('collab.chooseReviewers').length], [BEFORE, text, 0, 0], what)
      isUntouched()
      assert.equal(isOff('Start'), true, what)
      await panel.submit(TEXT)
      assert.equal(asked('collab.start').length, 0, `${what}: nothing starts before the answer`)
      await press('Cancel')
      isUntouched()
      assert.deepEqual([isAsking(), isOff('Start')], [false, false], what)
      // The same choice as before is no question either.
      await panel.select(query, value)
      await panel.select(query, String(panel.valueOf(query)))
      isUntouched()
      assert.equal(isAsking(), false, what)
      isClean()
      await panel.unmount()
    }
  })

  test(`${which} gives way to the original after a yes`, async () => {
    for (const [what, query, value, after] of CHANGES) {
      const world = edited(isSaved)
      await open(world)
      await panel.select(query, value)
      await press('Use original')
      assert.deepEqual([team(), mine(world), isAsking()], [after, undefined, false], what)
      assert.deepEqual(asked('collab.resetPrompts').map(({ input }) => input), [{ roles: ['lead'] }], what)
      // From here on, there's nothing to lose.
      await panel.select(LEADS, 'antigravity')
      assert.equal(isAsking(), false, what)
      isClean()
      await panel.unmount()
    }
  })

  test(`${which} can also stay with the new choice`, async () => {
    for (const [what, query, value, after] of CHANGES) {
      const world = edited(isSaved)
      await open(world)
      const text = mine(world)
      await panel.select(query, value)
      await press('Keep mine')
      assert.deepEqual([team(), mine(world), isAsking(), asked('collab.resetPrompts').length], [after, text, false, 0], what)
      isClean()
      await panel.unmount()
    }
  })
}

test('it only asks about a text that the change would replace', async () => {
  // The reviewers' text says who leads and how many they are, but not which agents they are.
  const world = { ...edited(false), persisted: { workspace: pair() }, texts: { reviewer: 'Mine: {{task}}' } as Partial<Record<Role, string>> }
  await open(world)
  await panel.select(A, 'antigravity')
  assert.deepEqual([team(), isAsking()], [['claude', 'antigravity', 'antigravity'], false])
  await panel.select(COUNT, '1')
  assert.ok(isAsking() && sees(/^You edited the text for the reviewer\. With one reviewer, /))
  await press('Cancel')
  await panel.select(LEADS, 'codex')
  assert.ok(sees(/^You edited the text for the reviewers\. With Codex as the lead, /))
  world.texts = { ...world.texts, lead: 'Also mine: {{task}}' }
  await panel.post('collab.changed', null)
  assert.ok(sees(/^You edited the texts for the lead and the reviewers\. With Codex as the lead, the originals would replace them, .* If you keep them, check that they still fit\.$/))
  await press('Use originals')
  assert.deepEqual([asked('collab.resetPrompts')[0].input, world.texts, team()[0]], [{ roles: ['lead', 'reviewer'] }, {}, 'codex'])
  isClean()
})

test('other choices never ask, and neither does an editor where nothing was changed', async () => {
  await open({ hasAntigravity: true, persisted: { workspace: pair() } })
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  await panel.select(LEADS, 'codex')
  assert.deepEqual([team()[0], isAsking(), panel.valueOf(LEAD_TEXT)], ['codex', false, 'lead {{task}}'])
  await panel.toggle(PROMPTS)
  await panel.select(LEADS, 'claude')
  assert.deepEqual([team()[0], isAsking()], ['claude', false], 'also when the prompts are closed')
  await panel.toggle(PROMPTS)
  await panel.select(LEADS, 'codex')
  await panel.type(LEAD_TEXT, 'Mine', { replace: true })
  await panel.select({ label: 'Finish with' }, 'plan')
  await panel.select(model('reviewer A'), 'haiku')
  assert.equal(isAsking(), false)
  await panel.select(LEADS, 'claude')
  assert.equal(isAsking(), true)
  // Whoever goes on writing wants to keep it.
  await panel.type(LEAD_TEXT, ' more')
  assert.deepEqual([isAsking(), team()[0], panel.valueOf(LEAD_TEXT)], [false, 'codex', 'Mine more'])
  isClean()
})

test('the open prompts show what each agent gets after the answer', async () => {
  const world = edited(true)
  await open(world)
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead (edited)' })
  await panel.select(B, 'codex')
  assert.ok(draws('claude leads codex and antigravity'), 'still for who is chosen now')
  await press('Use original')
  assert.ok(draws('claude leads codex and codex') && panel.find({ label: 'Lead' }) && !panel.find({ label: 'Lead (edited)' }))
  isClean()
})

test('what is written after the yes is new, and stays', async () => {
  for (const isSaved of [true, false]) {
    const world = { ...edited(isSaved), before: (name: string) => name === 'resetPrompts' && soon() }
    await open(world)
    if (isSaved) {
      await panel.toggle(PROMPTS)
      await panel.toggle({ label: 'Lead (edited)' })
      await press('Edit')
    }
    await panel.select(LEADS, 'codex')
    await Promise.all([press('Use original'), panel.type(LEAD_TEXT, 'New {{task}}', { replace: true })])
    assert.deepEqual([team()[0], panel.valueOf(LEAD_TEXT), world.texts?.lead, isAsking(), isOff('Start')], ['codex', 'New {{task}}', undefined, false, false])
    await panel.unmount()
  }
})

test('while the originals are on their way, nothing else is chosen and nothing starts', async () => {
  await open({ ...edited(true), before: (name) => name === 'resetPrompts' && soon() })
  await panel.select(LEADS, 'codex')
  const replacing = press('Use original')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(['Use original', 'Keep mine', 'Cancel', 'Start'].map(isOff), [true, true, true, true])
  await Promise.all([replacing, panel.select(LEADS, 'antigravity'), panel.submit(TEXT)])
  assert.deepEqual([team()[0], asked('collab.start').length, asked('collab.resetPrompts').length, isOff('Start')], ['codex', 0, 1, false])
  isClean()
})

test('the question goes away when there is nothing left to lose, or when its agent is gone', async () => {
  const world = edited(true)
  await open(world)
  await panel.select(LEADS, 'codex')
  // Put back in another window.
  world.texts = {}
  await panel.post('collab.changed', null)
  assert.deepEqual([isAsking(), isOff('Start'), team()], [false, false, BEFORE])
  await panel.unmount()

  const { now } = Date
  const other: Parameters<typeof open>[0] & object = { ...edited(true), chosen: {}, noCodex: 'Codex is busy.' }
  await open(other)
  try {
    await panel.select(A, 'antigravity')
    assert.equal(isAsking(), true)
    other.hasAntigravity = false
    Date.now = () => now() + 31_000
    await panel.post('collab.changed', null)
    assert.deepEqual([isAsking(), isOff('Start'), panel.find(A), other.texts], [false, false, null, { lead: 'Mine: {{task}}' }])
  } finally {
    Date.now = now
  }
  isClean()
})

test('Try again closes a question about the team from before, and shows the prompts of the one that comes back', async () => {
  const retry = { task: 'Fix it all', lead: 'codex' as const, reviewers: ['antigravity'] as Agent[], goal: 'plan' }
  await open({ ...edited(false), run: { ...over, retry }, persisted: { plugin: { drafts: { reviewer: 'Half of mine' } } } })
  await press('Try again')
  assert.ok(draws('codex leads antigravity'), 'the prompts are open because somebody was writing')
  await panel.type(TEXT, '', { replace: true })
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  await panel.select(COUNT, '2')
  await press('Keep mine')
  await panel.type(LEAD_TEXT, 'Mine too', { replace: true })
  for (const [query, value] of [[B, canBe(B).find((agent) => agent !== panel.valueOf(B)) ?? ''], [LEADS, 'claude']] as const) {
    await panel.type(TEXT, '', { replace: true })
    await panel.select(query, value)
    assert.equal(isAsking(), true)
    await press('Back to the last task')
    await press('Try again')
    assert.deepEqual([team(), isAsking(), isOff('Start')], [['codex', 'antigravity'], false, false])
  }
  await press('Start')
  assert.equal(asked('collab.start').length, 1)
  isClean()
})

test('what was still open when a task started does not reach the next one', async () => {
  let isStarted = () => {}
  const world: Parameters<typeof open>[0] & object = { ...edited(true), start: () => new Promise((resolve) => { isStarted = () => resolve(running) }) }
  await open(world)
  const starting = press('Start')
  await new Promise((resolve) => setTimeout(resolve, 10))
  // Not awaited: these settle together with the start.
  const choosing = panel.select(B, 'codex')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(isAsking(), true)
  world.before = (name) => name === 'prompts' && soon()
  const looking = panel.toggle(PROMPTS)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(asked('collab.prompts').length, 1)
  isStarted()
  await Promise.all([starting, choosing, looking])
  await soon()
  await press('New task')
  assert.deepEqual([team(), isAsking(), draws('claude leads')], [['claude', 'codex'], false, false])
  world.start = undefined
  await panel.type(TEXT, 'The next one', { submit: true })
  assert.deepEqual(asked('collab.start').map(({ input }) => [input.task, input.reviewers]), [['Fix it', ['codex', 'antigravity']], ['The next one', ['codex']]])
  isClean()
})

test('the open prompts follow a choice that could not be saved back', async () => {
  const world: Parameters<typeof open>[0] & object = { hasAntigravity: true }
  await open(world)
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  world.refuse = 'The disk is full.'
  await panel.select(ALONE, 'antigravity')
  assert.deepEqual([team(), sees('The disk is full.')], [['claude', 'codex'], true])
  assert.ok(draws('claude leads codex') && !draws('claude leads antigravity'))
})

test('when the originals cannot be put back, nothing changes', async () => {
  for (const isSaved of [true, false]) {
    const world = { ...edited(isSaved), refuse: 'The disk is full.' }
    await open(world)
    const text = mine(world)
    await panel.select(LEADS, 'codex')
    await press('Use original')
    assert.deepEqual([team(), mine(world), sees('The disk is full.')], [BEFORE, text, true])
    await panel.unmount()
  }
})

test('an answer that comes after somebody went elsewhere changes no team there', async () => {
  await open({ ...edited(true), before: (name) => name === 'resetPrompts' && soon() })
  await panel.select(COUNT, '1')
  await Promise.all([press('Use original'), goTo(elsewhere)])
  await soon()
  assert.deepEqual([sees('other, branch dev'), isAsking()], [true, false])
  await goTo(here)
  assert.deepEqual(team(), BEFORE)
  isClean()
})

const model = (who: string) => ({ label: `Model for ${who}` })
const effort = (who: string) => ({ label: `Effort for ${who}` })
const optionsOf = (query: { label: string }) => (panel.find(query)?.props.options as { label: string }[]).map(({ label }) => label)
const shown = (query: { label: string }) => [panel.find(query)?.props.value, Boolean(panel.find(query)?.props.disabled)]
const choices = () => asked('collab.choose').map(({ input }) => input as ModelChoice & { seat: string; agent: string })

test('every agent has its own model and effort', async () => {
  await open()
  assert.deepEqual(optionsOf(model('the lead')), ['Opus 5.6, default', 'Opus 5.6', 'Haiku 4.5'])
  assert.deepEqual(optionsOf(model('the reviewer')), ['GPT-6.3-Astra, default', 'GPT-6.3-Astra', 'GPT-6-Luna'])
  await panel.select({ label: 'Reviewers' }, '2')
  await panel.select(model('reviewer B'), 'luna')
  await panel.select(effort('reviewer B'), 'high')
  assert.deepEqual(choices(), [{ seat: 'B', agent: 'codex', model: 'luna', effort: '' }, { seat: 'B', agent: 'codex', model: 'luna', effort: 'high' }])
  assert.deepEqual(['reviewer A', 'reviewer B', 'the lead'].map((who) => panel.valueOf(model(who))), ['default', 'luna', 'default'])
  // The other agent leads now, so these are other choices.
  await panel.select({ label: 'Who leads' }, 'codex')
  assert.deepEqual(optionsOf(model('reviewer B')), ['Opus 5.6, default', 'Opus 5.6', 'Haiku 4.5'])
  assert.equal(panel.valueOf(model('reviewer B')), 'default')
  await panel.select({ label: 'Who leads' }, 'claude')
  assert.equal(panel.valueOf(effort('reviewer B')), 'high')
  isClean()
})

test('an effort always goes with a model that has it', async () => {
  await open()
  await panel.select(effort('the lead'), 'max')
  assert.equal(panel.valueOf(model('the lead')), 'opus', 'choosing only an effort keeps the default model, by its name')
  await panel.select(model('the lead'), 'haiku')
  assert.deepEqual(shown(effort('the lead')), ['', true], 'this model has no levels')
  await panel.select(model('the lead'), 'opus')
  await panel.select(effort('the lead'), 'high')
  await panel.select(effort('the lead'), 'default')
  await panel.select(effort('the lead'), 'high')
  await panel.select(model('the lead'), 'default')
  assert.deepEqual(choices().map(({ model, effort }) => [model, effort]), [['opus', 'max'], ['haiku', ''], ['opus', ''], ['opus', 'high'], ['opus', ''], ['opus', 'high'], ['', '']])
  assert.equal(panel.valueOf(effort('the lead')), '')
})

const switches = () => panel.findAll({ label: 'Ultracode' }).map(({ props }) => [Boolean(props.checked), Boolean(props.disabled)])
const startWith = async (task: string) => {
  await panel.type(TEXT, task)
  await panel.press({ role: 'button', text: 'Start' })
  return asked('collab.start').at(-1)?.input.ultracode
}

test('Ultracode goes with every effort and with the default model', async () => {
  await open()
  assert.deepEqual(switches(), [[false, false]], 'only for Claude Code')
  await panel.toggle({ label: 'Ultracode' })
  assert.deepEqual(choices(), [{ seat: 'lead', agent: 'claude', model: '', effort: '', ultracode: true }])
  assert.deepEqual([panel.valueOf(model('the lead')), panel.valueOf(effort('the lead'))], ['default', ''])
  await panel.select(effort('the lead'), 'medium')
  await panel.select(effort('the lead'), 'max')
  assert.deepEqual([switches(), shown(effort('the lead'))], [[[true, false]], ['max', false]])
  assert.ok(!optionsOf(effort('the lead')).includes('Ultracode'))
  assert.deepEqual(await startWith('Fix it'), ['lead'])
  isClean()
})

test('Ultracode that is turned off is gone, and the effort stays', async () => {
  await open({ chosen: { lead: { claude: { model: 'opus', effort: 'high', ultracode: true } } } })
  await panel.toggle({ label: 'Ultracode' })
  assert.deepEqual(choices(), [{ seat: 'lead', agent: 'claude', model: 'opus', effort: 'high' }])
  assert.deepEqual(await startWith('Fix it'), [])
})

test('each reviewer has its own Ultracode, and the agent that refines has none', async () => {
  await open({ persisted: { plugin: { lead: 'codex' }, workspace: { form: { task: '', reviewers: '2', goal: 'pr' } } }, chosen: { A: { claude: { model: '', effort: '', ultracode: true } } } })
  assert.deepEqual(switches(), [[true, false], [false, false]])
  await panel.press({ label: 'Choose who refines it' })
  assert.equal(switches().length, 2)
  assert.deepEqual(await startWith('Fix it'), ['A'])
})

test('a reviewer that is not in the form is not in the start either', async () => {
  const ultracode = { claude: { model: '', effort: '', ultracode: true } }
  await open({ persisted: { plugin: { lead: 'codex' } }, chosen: { lead: ultracode, A: ultracode, B: ultracode } })
  assert.deepEqual(await startWith('Fix it'), ['A'])
})

test('Ultracode waits for a model that has it, and never blocks a start', async () => {
  await open()
  await panel.toggle({ label: 'Ultracode' })
  await panel.select(model('the lead'), 'haiku')
  assert.deepEqual(switches(), [[false, true]])
  assert.ok(sees('Not available with Haiku 4.5.'))
  assert.deepEqual(choices().at(-1), { seat: 'lead', agent: 'claude', model: 'haiku', effort: '', ultracode: true })
  await panel.select(model('the lead'), 'opus')
  assert.deepEqual([switches(), sees(/Not available/)], [[[true, false]], false])
  await panel.select(model('the lead'), 'haiku')
  assert.deepEqual(await startWith('Fix it'), [])
  isClean()
})

test('without a list, or without a known default, Ultracode is off and says why', async () => {
  const chosen = { A: { claude: { model: '', effort: '', ultracode: true } } }
  const list = MODELS.claude.map((model) => ({ ...model, isDefault: false }))
  const persisted = { plugin: { lead: 'codex', models: { of: here.id, claude: MODELS.claude, codex: [] } } }
  const world = { chosen, persisted, claude: { models: [], problem: 'Claude Code is signed out.' } as { models: typeof list; problem: string } }
  await open(world)
  assert.deepEqual([switches(), sees('Off until Orca can list the models.')], [[[false, true]], true])
  assert.deepEqual(await startWith('Fix it'), [])
  panel.unmount()

  let answer = () => {}
  const listed = new Promise<void>((resolve) => { answer = resolve })
  const opening = open({ chosen, persisted: { plugin: { lead: 'codex' } }, claude: { models: list, problem: '' }, before: (name) => (name === 'models' ? listed : undefined) })
  await soon()
  assert.deepEqual([switches(), sees('Orca is still listing the models.')], [[[false, true]], true])
  answer()
  await opening
  assert.deepEqual([switches(), sees('Choose a model that has it.')], [[[false, true]], true])
  isClean()
})

test('a model that is no longer offered stays visible', async () => {
  await open({ chosen: { lead: { claude: { model: 'opus-1', effort: 'high' } } } })
  assert.deepEqual([shown(model('the lead')), shown(effort('the lead'))], [['opus-1', false], ['high', true]])
  assert.deepEqual(optionsOf(model('the lead')).at(-1), 'opus-1')
  isClean()
})

test('without a list, it says why right below that agent, and only once', async () => {
  await open({ noCodex: 'Codex is signed out.' })
  const WARNING = "Orca couldn't list the models of Codex. Until it can, you can only start with its default one. Codex is signed out."
  assert.equal(panel.find({ text: WARNING })?.props.tone, 'warning')
  assert.deepEqual(optionsOf(model('the reviewer')), ['Default model'])
  assert.deepEqual([shown(effort('the reviewer')), optionsOf(effort('the reviewer'))], [['', true], ['Default effort']])
  const places = () => {
    const tree = JSON.stringify(panel.tree())
    return [model('the lead'), model('the reviewer'), model('reviewer A'), model('reviewer B')].map(({ label }) => [tree.indexOf(`"${label}"`), label] as const).concat([[tree.indexOf(WARNING), 'warning']])
      .filter(([place]) => place >= 0).sort(([a], [b]) => a - b).map(([, name]) => name)
  }
  assert.deepEqual(places(), ['Model for the lead', 'Model for the reviewer', 'warning'])
  await panel.select({ label: 'Who leads' }, 'codex')
  assert.deepEqual(places(), ['Model for the lead', 'warning', 'Model for the reviewer'])
  await panel.select({ label: 'Who leads' }, 'claude')
  await panel.select({ label: 'Reviewers' }, '2')
  assert.deepEqual(places(), ['Model for the lead', 'Model for reviewer A', 'warning', 'Model for reviewer B'])
  assert.equal(panel.findAll({ text: WARNING }).length, 1)
  isClean()
})

test('a long task gets more room, up to a point', async () => {
  await open()
  const rows = () => panel.find(TEXT)?.props.rows
  assert.equal(rows(), 7)
  await panel.type(TEXT, 'Add a CSV export to the reports page. Keep the current filters.')
  assert.equal(rows(), 7)
  await panel.type(TEXT, `${'x'.repeat(100)}\n\n1.\n2.\n3.\n4.`)
  assert.equal(rows(), 9, 'also for a line that is too long for one row')
  await panel.type(TEXT, 'x\n'.repeat(60))
  assert.equal(rows(), 15, 'Start stays close')
})

test('the last lists are there at once, and stay when a new one fails', async () => {
  await open({ noCodex: 'Codex is signed out.', persisted: { plugin: { models: { of: here.id, ...MODELS } } } })
  assert.deepEqual(optionsOf(model('the reviewer')), ['GPT-6.3-Astra, default', 'GPT-6.3-Astra', 'GPT-6-Luna'])
  assert.ok(sees(/couldn't list the models of Codex/))
})

test('the default of one project is never shown in another one', async () => {
  const world = { noCodex: '' }
  await open(world)
  assert.equal(optionsOf(model('the reviewer'))[0], 'GPT-6.3-Astra, default')
  world.noCodex = 'Codex is signed out.'
  await goTo(elsewhere)
  assert.deepEqual(optionsOf(model('the reviewer')), ['Default model', 'GPT-6.3-Astra', 'GPT-6-Luna'])
  assert.equal(panel.find(effort('the reviewer'))?.props.disabled, true, 'an effort alone would choose the wrong model')
  assert.equal(optionsOf(model('the lead'))[0], 'Opus 5.6, default')
  assert.ok(sees(/couldn't list the models of Codex\. .* Codex is signed out/))
})

test('it lists the models once, and again a while after a problem', async () => {
  const world = { noCodex: 'Codex is signed out.' }
  await open(world)
  const look = () => panel.post('collab.changed', null)
  const lists = () => asked('collab.models').length
  await look()
  assert.equal(lists(), 1, 'not at every look')
  const { now } = Date
  try {
    Date.now = () => now() + 31_000
    world.noCodex = ''
    await look()
    assert.deepEqual([lists(), sees(/couldn't list the models/), optionsOf(model('the reviewer')).length], [2, false, 3])
    Date.now = () => now() + 3_600_000
    await look()
    assert.equal(lists(), 2)
  } finally {
    Date.now = now
  }
})

test('one choice that fails takes nothing else back', async () => {
  const world = { refuse: '', before: async (name: string, seat: string) => {
    if (name !== 'choose' || seat !== 'lead') return
    await soon()
    world.refuse = 'The disk is full.'
  } }
  await open(world)
  await Promise.all([panel.select(model('the lead'), 'haiku'), panel.select(model('the reviewer'), 'luna')])
  assert.deepEqual(['the lead', 'the reviewer'].map((who) => panel.valueOf(model(who))), ['default', 'luna'])
})

test('after choices that fail, what is saved shows again', async () => {
  await open({ refuse: 'The disk is full.', chosen: { lead: { claude: { model: 'opus', effort: 'high' } } }, before: (name) => name === 'choose' && soon() })
  await Promise.all([panel.select(model('the lead'), 'haiku'), panel.select(model('the lead'), 'default')])
  assert.deepEqual([model('the lead'), effort('the lead')].map((query) => panel.valueOf(query)), ['opus', 'high'])
  assert.ok(sees('The disk is full.'))
})

test('another branch lists the models again', async () => {
  const world = { noCodex: 'Codex is signed out.' }
  await open(world)
  world.noCodex = ''
  await goTo({ ...here, branch: 'feature' })
  assert.deepEqual([asked('collab.models').length, optionsOf(model('the reviewer')).length], [2, 3])
})

test('an old list of models never replaces a newer one', async () => {
  let isFirst = true
  const world = { noCodex: '', before: async (name: string) => {
    if (name !== 'models' || !isFirst) return
    isFirst = false
    await soon()
    world.noCodex = 'An old problem.'
  } }
  const opening = open(world)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await Promise.all([opening, goTo({ ...here, branch: 'feature' })])
  assert.equal(asked('collab.models').length, 2)
  assert.ok(!sees(/An old problem/) && optionsOf(model('the reviewer')).length === 3)
})

test('what is written after Start is for the next task', async () => {
  await open({ start: async () => { await soon(); return running } })
  await panel.type(TEXT, 'Fix it')
  // One letter, because the next one would wait for the start.
  await Promise.all([press('Start'), panel.type(TEXT, '!')])
  assert.equal(asked('collab.start')[0].input.task, 'Fix it')
  await press('New task')
  assert.equal(panel.valueOf(TEXT), 'Fix it!')
})

test('prompts of one project never show up in another one', async () => {
  await open({ before: (name) => name === 'prompts' && soon() })
  await Promise.all([panel.toggle(PROMPTS), goTo(elsewhere)])
  assert.equal(asked('collab.prompts').length, 1)
  assert.ok(!panel.find({ label: 'Lead' }) && !draws('claude leads'))
})

test('a choice that could not be saved goes back', async () => {
  await open({ refuse: 'The disk is full.' })
  await panel.select(model('the lead'), 'haiku')
  assert.equal(panel.valueOf(model('the lead')), 'default')
  assert.ok(sees('The disk is full.'))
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
  world.run = approval
  await panel.post('collab.changed', null)
  assert.equal(looks(), 3)
  assert.ok(sees('By the reviewer.'))
  // It no longer has a row, but it can still ask if it may mark the pull request ready.
  world.run = { ...approval, notices: [{ tone: 'danger', title: 'The lead needs you', text: 'Answer in its chat tab.' }, ...approval.notices] }
  await status('structured-agent-session-lead-id:1', 'blocked')
  assert.equal(looks(), 4)
  assert.ok(sees('Answer in its chat tab.') && sees('By the reviewer.'))
})

test('an agent that needs the person again is not missed after a visit to another workspace', async () => {
  await open({ run: running })
  const block = () => panel.emit('agent.status.changed', { workspaceId: null, paneKey: 'structured-agent-session-lead-id:1', state: 'blocked', receivedAt: 1 })
  await block()
  await goTo(elsewhere)
  // It goes on in the meantime, and nobody here hears that.
  await goTo(here)
  const before = asked('collab.look').length
  await block()
  assert.equal(asked('collab.look').length, before + 1)
})

test('an agent that needs the person during the first look is not missed', async () => {
  const world = { run: running, before: undefined as undefined | ((name: string) => unknown) }
  await open(world)
  await goTo(elsewhere)
  world.before = (name) => name === 'look' && soon()
  const before = asked('collab.look').length
  await Promise.all([
    goTo(here),
    panel.emit('agent.status.changed', { workspaceId: null, paneKey: 'structured-agent-session-lead-id:1', state: 'blocked', receivedAt: 1 }),
    panel.emit('agent.status.changed', { workspaceId: null, paneKey: 'somebody-else:1', state: 'blocked', receivedAt: 1 })
  ])
  await soon()
  await soon()
  await panel.settled()
  assert.equal(asked('collab.look').length, before + 2)
})

test('an answer that comes after the last workspace was closed changes nothing', async () => {
  const world = { run: { ...over, rounds: [roundOf(3, { isOpen: true })] }, before: undefined as undefined | ((name: string) => unknown) }
  await open(world)
  const before = asked('collab.reviews').length
  world.run = { ...world.run, id: 'other-3c4d' }
  world.before = (name) => name === 'look' && soon()
  await Promise.all([panel.post('collab.changed', null), panel.emit('workspace.changed', { context: null })])
  await soon()
  await panel.settled()
  assert.equal(panel.find({ type: 'EmptyState' })?.props.title, 'Open a project first')
  assert.equal(asked('collab.reviews').length, before)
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

const indexOf = (text: string) => {
  const at = JSON.stringify(panel.tree()).indexOf(text)
  assert.ok(at >= 0, `${text} is there`)
  return at
}

test('a run shows how it is going and who is doing what', async () => {
  await open({ run: running })
  assert.ok(sees('Opus 5.6, High') && sees(/works in its own chat tab/))
  assert.ok(sees('Claude Code Lead') && sees('Working') && sees('Codex Reviewer') && sees('Writing its own take'))
  assert.ok(sees('Started 12m ago') && !sees('Reviews'))
  isClean()
})

test('a stopped reviewer goes on only when the person presses the button', async () => {
  const LET = { role: 'button', text: 'Let it go on' }
  const paused: View = { ...running, stops: ['r1-ab12'], notices: [{ tone: 'warning', title: 'The reviewer was stopped', text: 'The lead waits.' }] }
  const world: Parameters<typeof open>[0] = { run: paused, refuse: 'Tell the lead in its tab.' }
  await open(world)
  assert.ok(sees('The lead waits.') && panel.find(LET))
  assert.equal(asked('collab.resume').length, 0)
  await panel.press(LET)
  assert.ok(sees('Tell the lead in its tab.'))
  world.refuse = ''
  await panel.press(LET)
  assert.deepEqual(asked('collab.resume').map(({ input }) => input), [1, 2].map(() => ({ runId: running.id, stops: ['r1-ab12'] })))
  assert.equal(panel.find(LET), null)
  assert.ok(!sees('Tell the lead in its tab.'))
  isClean()
})

test('paused tasks that the panel does not show can go on too', async () => {
  const pause = (id: string, title: string): Pause => ({ id, title, who: 'The reviewer was stopped', stops: ['r1-' + id] })
  const world: Parameters<typeof open>[0] = { run: { ...running, stops: ['r1'] }, paused: [pause(running.id, 'Add a CSV export'), pause('old-1a2b', 'Fix the login')] }
  await open(world)
  assert.ok(sees('Paused tasks') && sees('Fix the login') && sees('The reviewer was stopped. Task old-1a2b'))
  assert.equal(panel.findAll({ role: 'button', text: 'Let it go on' }).length, 2, 'the one on screen has its own')
  await panel.press({ role: 'button', text: 'New task' })
  assert.ok(sees('The reviewer was stopped. Task ' + running.id), 'it can also go on while the form is there')
  world.paused = []
  await panel.post('collab.changed', null)
  assert.ok(!sees('Paused tasks'))
  isClean()
})

test('when it is over, the reviews come before the agents', async () => {
  await open({ run: { ...approval, rounds: [roundOf(1)] } })
  assert.equal(panel.find({ type: 'Callout' })?.props.icon, 'check')
  assert.ok(indexOf('By the reviewer.') < indexOf('Round 1: blocked') && indexOf('Round 1: blocked') < indexOf('Finished: Lead (Claude Code), Reviewer (Codex)'))
  assert.ok(!panel.find({ type: 'List' }) && !sees(/works in its own chat tab/))
  isClean()
})

test('without anybody to show, there is no heading for it', async () => {
  await open({ run: { ...over, finished: '', notices: [{ tone: 'danger', title: "It couldn't start", text: "Orca can't open Codex." }] } })
  assert.deepEqual(panel.findAll({ type: 'Heading' }).length, 1)
})

const ROUND = { label: 'Round 1: blocked' }
const said = (text: string): Review[] => [{ name: 'Reviewer', verdict: 'Blocked', tone: 'warning', text }]

test('a round opens to what each reviewer wrote', async () => {
  await open({ run: { ...over, rounds: [roundOf(1, { summary: 'A approved, B blocked' })] }, reviews: said('**B1** It breaks.') })
  assert.equal(panel.find(ROUND)?.props.description, 'A approved, B blocked', 'who blocked it shows before that')
  assert.equal(asked('collab.reviews').length, 0, 'not before somebody looks')
  await panel.toggle(ROUND)
  assert.deepEqual(asked('collab.reviews').map(({ input }) => input), [{ runId: running.id, number: 1 }])
  assert.equal(panel.find({ type: 'Markdown' })?.props.content, '**B1** It breaks.')
  assert.ok(sees('Blocked') && sees(/Commit 4f1c2ab\.\s+Started\s+4m ago/))
  await panel.post('collab.changed', null)
  assert.equal(asked('collab.reviews').length, 1, 'news about the run is no reason to ask again')
  assert.equal(panel.valueOf(ROUND), true)
  await panel.toggle(ROUND)
  assert.equal(panel.valueOf(ROUND), false)
  isClean()
})

test('a round that starts open can be closed, and stays closed', async () => {
  await open({ run: { ...over, rounds: [roundOf(3, { isOpen: true }), roundOf(2)] }, reviews: said('B1 is still open.') })
  assert.deepEqual(asked('collab.reviews').map(({ input }) => input.number), [3])
  assert.equal(panel.findAll({ type: 'Markdown' }).length, 1)
  await panel.toggle({ label: 'Round 3: blocked' })
  await panel.post('collab.changed', null)
  assert.equal(panel.valueOf({ label: 'Round 3: blocked' }), false)
})

test('a review that cannot be read says why, and comes with the next look', async () => {
  let isBroken = true
  const world = { run: { ...over, rounds: [roundOf(1)] }, reviews: said('It breaks.'), before: (name: string) => { if (name === 'reviews' && isBroken) throw new Error('The disk is busy.') } }
  await open(world)
  await panel.toggle(ROUND)
  assert.ok(sees('The disk is busy.') && !sees("That didn't work"), 'it says so in its place')
  isBroken = false
  await panel.post('collab.changed', null)
  assert.ok(draws('It breaks.') && !sees('The disk is busy.'))
  isBroken = true
  await panel.toggle(ROUND)
  await panel.toggle(ROUND)
  assert.ok(draws('It breaks.') && !sees('The disk is busy.'), 'what is there stays')
})

test('a review that comes late never shows up in another run', async () => {
  const world = { run: { ...over, rounds: [roundOf(1)] }, reviews: said('About the old run.'), before: (name: string) => name === 'reviews' && soon() }
  await open(world)
  const opening = panel.toggle(ROUND)
  world.run = { ...world.run, id: 'other-3c4d' }
  await Promise.all([opening, panel.post('collab.changed', null)])
  await soon()
  assert.equal(panel.valueOf(ROUND), false)
  await panel.toggle(ROUND)
  assert.deepEqual(asked('collab.reviews').map(({ input }) => input.runId), [running.id, 'other-3c4d'])
})

test('the pull request opens in the browser, and stands out once it is approved', async () => {
  const pullRequests = [{ url: 'https://github.com/example/my-app/pull/12', label: 'Open the pull request' }]
  const button = { role: 'button' as const, text: 'Open the pull request' }
  const world = { run: { ...running, pullRequests } }
  await open(world)
  assert.equal(panel.find(button)?.props.variant, 'outline')
  world.run = { ...approval, pullRequests }
  await panel.post('collab.changed', null)
  assert.equal(panel.find(button)?.props.variant, 'solid')
  await panel.press(button)
  assert.deepEqual(panel.host.callsOf('shell.openExternal'), [{ url: 'https://github.com/example/my-app/pull/12' }])
  isClean()
})

const REFINED = 'Fix the answer in app.js. It says 41, and it should say 42.'
const done: Refined = { state: 'done', text: REFINED }
const lookAgain = () => panel.post('collab.changed', null)
const isOff = (text: string) => panel.find({ role: 'button', text })?.props.disabled

test('a refined prompt takes the place of the task, and both can come back', async () => {
  const world: { refined?: Refined } = {}
  await open(world)
  assert.equal(isOff('Refine prompt'), true, 'nothing to refine yet')
  await panel.type(TEXT, 'fix teh answer')
  await press('Refine prompt')
  assert.deepEqual(asked('collab.refine').map(({ input }) => input), [{ workspaceId: here.id, task: 'fix teh answer', lead: 'claude', agent: 'claude' }])
  assert.ok(panel.find({ label: 'Claude Code is refining it…' }) && !panel.find({ role: 'button', text: 'Refine prompt' }))
  assert.equal(isOff('Start'), true)
  await panel.submit(TEXT)
  assert.equal(asked('collab.start').length, 0, 'the old text must not start by accident')
  world.refined = done
  await lookAgain()
  assert.deepEqual(asked('collab.refined').at(-1)?.input, { sessionId: 'refiner-id', mark: 'tag' })
  assert.equal(panel.valueOf(TEXT), REFINED)
  assert.ok(sees('Refined for Opus 5.6. Steps like "commit and push" come from what you choose under Finish with.'))

  await panel.type(TEXT, ' Mine.')
  await press('Undo')
  assert.equal(panel.valueOf(TEXT), 'fix teh answer')
  assert.ok(sees('This is your own text.'))
  await press('Use refined')
  assert.equal(panel.valueOf(TEXT), `${REFINED} Mine.`, 'with what was changed in it')
  // The refiner never hears how the task finishes, so it's fine to choose that now.
  await panel.select({ label: 'Finish with' }, 'plan')
  await press('Start')
  assert.deepEqual([asked('collab.start')[0].input.task, asked('collab.start')[0].input.goal], [`${REFINED} Mine.`, 'plan'])
  assert.equal(asked('collab.refine').length, 1)
  await press('New task')
  assert.ok(!panel.find({ role: 'button', text: 'Undo' }), 'the next task has nothing to undo')
  isClean()
})

test('a refined prompt never replaces what was written in the meantime', async () => {
  const world: { refined?: Refined } = {}
  await open(world)
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  await panel.type(TEXT, ', please')
  world.refined = done
  await lookAgain()
  assert.equal(panel.valueOf(TEXT), 'Fix it, please')
  await press('Use refined')
  assert.equal(panel.valueOf(TEXT), REFINED)
  await press('Undo')
  assert.equal(panel.valueOf(TEXT), 'Fix it, please')
  await panel.type(TEXT, '', { replace: true })
  await panel.type(TEXT, 'Something else')
  assert.ok(!panel.find({ role: 'button', text: 'Use refined' }), 'that was about another task')
})

const ENDING = { label: 'Finish with' }
const ASKS_PLAN = 'Your prompt asks for a plan only'
const ASKS_HERE = 'Your prompt asks for commits on this branch'
/** The title of the question about the ending, or nothing while there's none. */
const question = () => String(panel.findAll({ type: 'Callout' }).find(({ props }) => /^Your prompt asks for/.test(String(props.title)))?.props.title ?? '')
/** Somebody wrote this text, and it was refined. */
async function refineIt(world: Parameters<typeof open>[0]) {
  await open(world)
  await panel.type(TEXT, 'Only a plan')
  await press('Refine prompt')
  assert.equal(panel.valueOf(TEXT), REFINED)
}

test('a refined prompt that asks for only a plan starts nothing else before the person has said so', async () => {
  await refineIt({ refined: { ...done, wants: 'plan' } })
  assert.ok(question() === ASKS_PLAN && sees(/^But "A pull request" is selected here\./))
  assert.equal(panel.valueOf(ENDING), 'pr', 'nothing is switched on its own')
  assert.equal(isOff('Start'), true)
  await panel.submit(TEXT)
  assert.equal(asked('collab.start').length, 0)
  await press('Choose "A plan only"')
  assert.ok(question() === '' && panel.valueOf(ENDING) === 'plan')
  // Whatever is chosen afterwards, it's about that.
  await panel.select(ENDING, 'current-branch')
  assert.ok(question() === ASKS_PLAN && sees(/^But "Commits on this branch" is selected here\./))
  assert.ok(sees(/^It asks for a plan only, and something else is selected/) && sees('Answer the question under Finish with first.'))
  await press('My text already fits')
  assert.ok(question() === '' && !sees(/^It asks for a plan only/) && !sees(/^Answer the question/))
  await panel.select(ENDING, 'pr')
  assert.ok(question() === '', 'the refiner was wrong about this text, and the person said so')
  await panel.select(ENDING, 'current-branch')
  await press('Start')
  assert.deepEqual([asked('collab.start')[0].input.goal, asked('collab.start')[0].input.task], ['current-branch', REFINED])
  isClean()
})

test('an ending that was chosen before, or that fits, is not asked about', async () => {
  const world: Parameters<typeof open>[0] = { refined: { ...done, wants: 'current-branch' } }
  await open(world)
  await panel.select(ENDING, 'current-branch')
  await panel.type(TEXT, 'Fix it right here')
  await press('Refine prompt')
  assert.ok(question() === '' && !isOff('Start'))
  await panel.select(ENDING, 'plan')
  assert.ok(question() === '' && !isOff('Start'), 'a plan changes nothing, so it always fits')
  await panel.select(ENDING, 'pr')
  assert.ok(question() === ASKS_HERE && isOff('Start'))
  isClean()
})

test('the question about the ending is only there for the text that the refiner wrote', async () => {
  const world: Parameters<typeof open>[0] = { refined: { ...done, wants: 'plan' } }
  await refineIt(world)
  await press('Undo')
  assert.ok(question() === '' && !isOff('Start'), 'that one is the own text')
  await panel.type(TEXT, '!')
  await press('Use refined')
  assert.ok(question() === ASKS_PLAN)
  await panel.type(TEXT, ' And do it.')
  assert.ok(question() === '' && !isOff('Start'), 'nobody has read that one as a whole')
  await press('Undo')
  await press('Use refined')
  assert.ok(question() === '')
  assert.equal(panel.valueOf(TEXT), `${REFINED} And do it.`)

  // An empty field has nothing to undo, but the refined text still asks for the same.
  await press('Refine prompt')
  await press('Undo')
  await panel.type(TEXT, '', { replace: true })
  await press('Use refined')
  assert.ok(question() === ASKS_PLAN && isOff('Start'))

  // Refined once more, the one from before can come back, with what that one asks for.
  world.refined = { state: 'done', text: 'Do it.' }
  await press('Refine prompt')
  assert.ok(panel.valueOf(TEXT) === 'Do it.' && question() === '')
  await press('Undo')
  assert.ok(panel.valueOf(TEXT) === REFINED && question() === ASKS_PLAN && isOff('Start'))
  await press('Use refined')
  assert.ok(panel.valueOf(TEXT) === 'Do it.' && question() === '')

  // While somebody writes, the refined text waits, and so does its question.
  world.refined = undefined
  await press('Refine prompt')
  await panel.type(TEXT, ' Now.')
  world.refined = { ...done, wants: 'plan' }
  await lookAgain()
  assert.ok(question() === '' && !isOff('Start'))
  await press('Use refined')
  assert.ok(question() === ASKS_PLAN)
  isClean()
})

const LONG = Array.from({ length: 700 }, (_, number) => `${number}. Keep the filter that is already there.`).join('\n')
const part = (number: number, of: number) => ({ label: `Part ${number} of ${of}` })
const taskOf = () => (panel.persisted.workspace.form as { task: string }).task

test('a refined prompt that is too long for one field is in several, and starts as one', async () => {
  await open({ refined: { state: 'done', text: LONG } })
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  assert.ok(sees("This is long, so it's in 3 fields. The agents get it as one text."))
  const shown = () => [TEXT, part(2, 3), part(3, 3)].map((field) => panel.valueOf(field)).join('')
  assert.equal(shown(), LONG)
  await panel.type(part(2, 3), ' Mine.')
  await panel.type(part(3, 3), ' Also mine.')
  const changed = shown()
  assert.equal(taskOf(), changed)
  assert.ok(changed.includes(' Mine.') && changed.endsWith(' Also mine.') && changed.length === LONG.length + ' Mine. Also mine.'.length)
  await press('Undo')
  assert.deepEqual([panel.valueOf(TEXT), panel.find(part(2, 3))], ['Fix it', null])
  await press('Use refined')
  assert.equal(shown(), changed)
  await panel.submit(part(3, 3))
  assert.equal(asked('collab.start')[0].input.task, changed)
  await press('New task')
  assert.deepEqual([panel.valueOf(TEXT), panel.find(part(2, 3))], ['', null])
  isClean()
})

test('a field that grows too long keeps everything, and is cut when the form is drawn again', async () => {
  // Orca can still send the text of the whole field after the first letter too many.
  const almost = LONG.slice(0, 15_995)
  await open({ persisted: { workspace: { form: { task: almost, reviewers: '1', goal: 'pr' } } } })
  await panel.type(TEXT, '0123456789')
  assert.equal(taskOf(), `${almost}0123456789`)
  assert.equal(panel.find(part(2, 2)), null, 'nothing moves while somebody writes')
  await goTo(elsewhere)
  await goTo(here)
  assert.equal([TEXT, part(2, 2)].map((field) => panel.valueOf(field)).join(''), `${almost}0123456789`)
  await panel.type(TEXT, '', { replace: true })
  assert.equal(taskOf(), panel.valueOf(part(2, 2)), 'the other field stays where it is')
  isClean()
})

test('a field that grew too long comes back whole after undoing', async () => {
  const almost = LONG.slice(0, 15_995)
  await open({ refined: { state: 'done', text: almost } })
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  await panel.type(TEXT, '0123456789')
  await press('Undo')
  assert.equal(panel.valueOf(TEXT), 'Fix it')
  await press('Use refined')
  assert.equal([TEXT, part(2, 2)].map((field) => panel.valueOf(field)).join(''), `${almost}0123456789`)
  isClean()
})

/**
 * How Orca tells one field from another: the keys of everything it's in, or its position where there's no key.
 * In another place, it's a new and empty field.
 */
function placeOf(label: string, node: any = panel.tree(), place = ''): string | undefined {
  if (node.props?.label === label) return place
  for (const [index, child] of (node.children ?? []).entries()) {
    const found = typeof child === 'string' ? undefined : placeOf(label, child, `${place}/${child.key ?? `#${index}`}`)
    if (found) return found
  }
}

test('a field that grew too long stays the same one, whatever shows up above it', async () => {
  const almost = LONG.slice(0, 15_995)
  const world: { run: View | null; refuse: string; persisted: object } = { run: running, refuse: 'Codex is busy.', persisted: { workspace: { form: { task: almost, reviewers: '1', goal: 'pr' }, dismissed: running.id } } }
  await open(world)
  await panel.type(TEXT, '0123456789')
  const place = placeOf(TEXT.label)
  assert.ok(place && sees('Two at once would change the same files.'))
  const isSame = () => assert.deepEqual([placeOf(TEXT.label), panel.find(TEXT)?.props.value, panel.find(part(2, 2))], [place, undefined, null])
  await press('Refine prompt')
  assert.ok(sees('Codex is busy.'))
  isSame()
  await press('OK')
  isSame()
  world.run = { ...over, id: running.id }
  await lookAgain()
  assert.ok(!sees('Two at once would change the same files.'))
  isSame()
})

test('a field that grew too long is cut when the form was away', async () => {
  const almost = LONG.slice(0, 15_995)
  const grown = `${almost}0123456789`
  const world: Parameters<typeof open>[0] & object = { run: over, persisted: { workspace: { form: { task: almost, reviewers: '1', goal: 'pr' }, dismissed: over.id } } }
  await open(world)
  const isWhole = () => assert.equal([TEXT, part(2, 2)].map((field) => panel.valueOf(field)).join(''), grown)
  await panel.type(TEXT, '0123456789')
  await press('Back to the last task')
  await press('New task')
  isWhole()
  // Another task starts from a chat, and takes the place of the form.
  await panel.unmount()
  await open(world)
  await panel.type(TEXT, '0123456789')
  world.run = { ...running, id: 'from-a-chat' }
  await lookAgain()
  assert.equal(panel.find(TEXT), null)
  world.run = null
  await lookAgain()
  isWhole()
  isClean()
})

test('a text that Orca would refuse to send says so, and stays', async () => {
  await open({ persisted: { workspace: { form: { task: '日'.repeat(20_001), reviewers: '1', goal: 'pr' } } } })
  for (const button of ['Start', 'Refine prompt']) {
    await press(button)
    assert.ok(sees(/^This is too long to send/))
    await press('OK')
  }
  assert.deepEqual([asked('collab.start').length, asked('collab.refine').length, taskOf().length], [0, 0, 20_001])
  isClean()
})

test('an answer that comes before the chat is known is not missed', async () => {
  await open({ refined: done })
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  assert.equal(panel.valueOf(TEXT), REFINED)
})

test('it asks again on its own until the refiner is done, also after trouble', async () => {
  let isBroken = true
  const world: { refined?: Refined; before: (name: string) => void } = { before: (name) => { if (name === 'refined' && isBroken) throw new Error('Orca is busy.') } }
  const { setTimeout: later, clearTimeout: forget } = globalThis
  const waits = new Map<unknown, () => void>()
  const next = async () => {
    const [[id, action]] = waits
    waits.delete(id)
    action()
    await panel.settled()
  }
  globalThis.setTimeout = ((action: () => void, ms: number) => {
    if (ms !== 3000) return later(action, ms)
    const id = {}
    waits.set(id, action)
    return id
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id: any) => { waits.delete(id) || forget(id) }) as typeof clearTimeout
  try {
    await open(world)
    await panel.type(TEXT, 'Fix it')
    await press('Refine prompt')
    assert.ok(panel.find({ label: 'Claude Code is refining it…' }) && !sees('Orca is busy.'))
    isBroken = false
    world.refined = { state: 'needs-user', text: '' }
    assert.equal(waits.size, 1)
    await next()
    assert.ok(sees('Claude Code needs you in its tab'))
    world.refined = { state: 'stopped', text: '' }
    await next()
    assert.ok(sees('Claude Code stopped without a refined prompt. Look at its tab.') && isOff('Start'))
    world.refined = done
    assert.equal(waits.size, 1)
    await next()
    assert.equal(panel.valueOf(TEXT), REFINED)
    assert.equal(waits.size, 0, 'and then it stops')
  } finally {
    Object.assign(globalThis, { setTimeout: later, clearTimeout: forget })
  }
})

test('trouble that stays is not kept quiet, and it goes on asking', async () => {
  const world: { refined?: Refined; before?: (name: string) => void } = { before: (name) => { if (name === 'refined') throw new Error('Orca is busy.') } }
  await open(world)
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  // Each look asks again too, and takes the message away.
  for (let i = 0; i < 3; i++) await lookAgain()
  assert.ok(!sees(/Orca can't say/))
  await lookAgain()
  assert.ok(sees("Orca can't say how far the refiner is. Orca is busy.") && panel.find({ label: 'Claude Code is refining it…' }))
  Object.assign(world, { before: undefined, refined: done })
  await press('OK')
  assert.equal(panel.valueOf(TEXT), REFINED)
  assert.ok(!sees(/Orca can't say/))
})

test('that message goes away on its own when Orca answers again, and no other one does', async () => {
  const world: { refined?: Refined; before?: (name: string) => void; refuse?: string } = {}
  const { setTimeout: later } = globalThis
  let next = () => {}
  globalThis.setTimeout = ((action: () => void, ms: number) => (ms === 3000 ? void (next = action) : later(action, ms))) as typeof setTimeout
  const again = async (times: number) => { for (let i = 0; i < times; i++) { next(); await panel.settled() } }
  const fails = (name: string) => { if (name === 'refined') throw new Error('Orca is busy.') }
  try {
    await open(world)
    await panel.type(TEXT, 'Fix it')
    await press('Refine prompt')
    world.before = fails
    await again(5)
    assert.ok(sees(/Orca can't say how far the refiner is/))
    world.before = undefined
    await again(1)
    assert.ok(!sees(/Orca can't say/) && panel.find({ label: 'Claude Code is refining it…' }))
    world.refuse = 'The disk is full.'
    await panel.select(model('the lead'), 'haiku')
    world.refined = done
    await again(1)
    assert.ok(sees('The disk is full.') && panel.valueOf(TEXT) === REFINED)
  } finally {
    globalThis.setTimeout = later
  }
})

test('nobody has to wait for the refiner', async () => {
  const world: { refined?: Refined } = {}
  await open(world)
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  await press('Stop waiting')
  world.refined = done
  await lookAgain()
  assert.equal(panel.valueOf(TEXT), 'Fix it')
  await press('Start')
  assert.equal(asked('collab.start').length, 1)
})

test('a refiner that fails says why and changes nothing', async () => {
  const world: { refined?: Refined; refuse?: string } = { refuse: "Orca can't find Codex on this computer." }
  await open(world)
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  assert.ok(sees("Orca can't find Codex on this computer.") && panel.find({ role: 'button', text: 'Refine prompt' }))
  world.refuse = ''
  world.refined = { state: 'failed', text: "The refiner's tab was closed before it finished." }
  await press('Refine prompt')
  assert.ok(sees("The refiner's tab was closed before it finished."))
  assert.deepEqual([panel.valueOf(TEXT), isOff('Refine prompt'), isOff('Start')], ['Fix it', false, false])
})

test('the refiner has its own agent, model and effort, out of the way', async () => {
  await open()
  assert.equal(panel.find(model('the refiner')), null)
  await panel.press({ label: 'Choose who refines it' })
  await panel.select({ label: 'Who refines it' }, 'codex')
  await panel.select(model('the refiner'), 'luna')
  await panel.select(effort('the refiner'), 'high')
  assert.deepEqual(choices().at(-1), { seat: 'refiner', agent: 'codex', model: 'luna', effort: 'high' })
  assert.deepEqual([panel.valueOf({ label: 'Who leads' }), panel.valueOf(model('the lead'))], ['claude', 'default'])
  await panel.press({ label: 'Choose who refines it' })
  assert.equal(panel.find(model('the refiner')), null)
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  assert.equal(asked('collab.refine')[0].input.agent, 'codex')
  assert.equal(panel.persisted.plugin.refiner, 'codex')
  isClean()
})

test('refining goes on in its own workspace, also after the sidebar was closed', async () => {
  const world: { refined?: Refined; persisted: object } = { persisted: { workspace: {
    form: { task: 'Fix it', reviewers: '1', goal: 'pr' }, refining: { sessionId: 'refiner-id', mark: 'tag', model: 'Opus 5.6', agent: 'codex', task: 'Fix it', state: 'working' }
  } } }
  await open(world)
  assert.ok(panel.find({ label: 'Codex is refining it…' }))
  world.refined = done
  await lookAgain()
  assert.equal(panel.valueOf(TEXT), REFINED)
})

test('leaving while the refiner opens does not touch the other workspace', async () => {
  let left: Promise<void> | undefined
  await open({ refined: done, before: async (name) => { if (name === 'refine') { left = goTo(elsewhere); await soon() } } })
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  await left
  assert.ok(sees('other, branch dev'))
  assert.deepEqual([panel.valueOf(TEXT), asked('collab.refined').length, isOff('Start')], ['Fix it', 0, false])
})

test('the first tab in a plain folder does not lose the refiner', async () => {
  const goToFolder = (...ids: string[]) =>
    panel.emit('workspace.changed', { context: { displayName: 'app', branch: '', terminals: ids.map((id) => ({ id })) } })
  let opened: Promise<void> | undefined
  await open({ refined: done, before: (name) => { if (name === 'refine') opened = goToFolder('its tab') } })
  await goToFolder()
  await panel.type(TEXT, 'Fix it')
  await press('Refine prompt')
  await opened
  await panel.settled()
  assert.equal(panel.valueOf(TEXT), REFINED)
})

// ---- The queue -----------------------------------------------------------------------------------

const QUEUE = 'Queue a new task'
const START = { label: 'Start it' }
const FROM = { label: 'Start from' }
const FINISH = { label: 'Finish with' }
const before = (more = {}): Before => ({ id: running.id, version: '1', title: running.title, goal: 'pr', branch: 'a', ...more })
const line = (id: string, title: string, more = {}): TaskLine => ({ id, title, text: 'Working', tone: 'accent', isQueued: false, note: null, chats: [], ...more })
const inQueue = (id: string, title: string, more = {}): View => ({
  ...running, id, title, state: { text: 'Next', tone: 'accent' }, chats: [], agents: [], isFromQueue: true,
  queued: { before: before(), waiting: '"Add a CSV export" is still going.', choices: [{ label: 'It can start', value: 'When "Add a CSV export" is finished' }, { label: 'Lead', value: 'Claude Code' }] }, ...more
})
/** What each choice means, and those that can't be chosen now. */
const meaningsOf = (query: { label: string }) => (panel.find(query)?.props.options as { label: string; description?: string; disabled?: boolean }[]).map(({ label, description, disabled }) => `${label}: ${description ?? ''}${disabled ? ' (off)' : ''}`)
const lastAsked = (name: string) => asked(name).at(-1)?.input as any

test('without the queue nothing about it shows up, except the button', async () => {
  await open({ run: running, tasks: [line(running.id, running.title)], last: before() })
  assert.ok(sees(QUEUE) && sees('New task') && !sees('Tasks'))
  await press('New task')
  assert.ok(panel.find(TEXT) && !panel.find(START) && !panel.find(FROM) && !sees(QUEUE))
  assert.ok(panel.find({ label: 'Start from a chat instead' }))
  await panel.type(TEXT, 'Fix it', { submit: true })
  assert.deepEqual(asked('collab.start')[0].input, { task: 'Fix it', lead: 'claude', reviewers: ['codex'], goal: 'pr', workspaceId: here.id, ultracode: [] })
  assert.equal(asked('collab.queue').length, 0)
  isClean()
})

test('a task for the queue has the whole form, says what it waits for, and sends every choice', async () => {
  await open({ run: running, last: before(), hasAntigravity: true })
  await press(QUEUE)
  assert.ok(sees('Nothing starts now. It waits for "Add a CSV export", and then it starts on its own.'))
  assert.ok(!sees('Two at once would change the same files.') && !panel.find({ label: 'Start from a chat instead' }))
  await panel.type(TEXT, 'Add an XLSX export')
  await panel.select(LEADS, 'codex')
  await panel.select(COUNT, '2')
  await panel.select(B, 'antigravity')
  await panel.select(model('the lead'), 'luna')
  await panel.toggle({ label: 'Ultracode' })
  await panel.select(FROM, 'previous')
  assert.ok(sees(/When its turn comes, it opens three chat tabs here, behind the one you're in\. The tabs of the other tasks stay open\./))
  await press('Add to the queue')
  assert.deepEqual(asked('collab.queue').map(({ input }) => input), [{
    task: 'Add an XLSX export', lead: 'codex', reviewers: ['claude', 'antigravity'], goal: 'pr', workspaceId: here.id, ultracode: ['A'],
    when: 'finished', from: 'previous', merge: false, deleteBranch: false, after: running.id, version: '1', texts: {},
    chosen: { reviewers: { A: 'claude', B: 'antigravity' }, lead: { codex: { model: 'luna', effort: '' } }, A: { claude: { model: '', effort: '', ultracode: true } } }
  }])
  assert.ok(sees('Writing its own take') && !panel.find(TEXT), 'back to the task that runs')
  // Nothing of that was for the next new task, or for anybody else.
  assert.deepEqual([asked('collab.choose'), asked('collab.chooseReviewers'), panel.persisted.plugin.lead], [[], [], undefined])
  await press('New task')
  assert.deepEqual([panel.valueOf(TEXT), team()], ['', ['claude', 'codex']])
  isClean()
})

test('what it can wait for and start from depends on the task before', async () => {
  const world = { run: running, last: before(), tasks: [] }
  await open(world)
  await press(QUEUE)
  assert.deepEqual(meaningsOf(START), [
    'When the task before is finished: Approved, with its pull request ready and the checks passed.',
    'When its pull request is merged too: Into main. Anybody can do that, also outside Orca.'
  ])
  assert.deepEqual(meaningsOf(FROM), [
    'The latest main: Without that work. Its branch and pull request stay as they are.',
    "The branch of the task before: Now that's a. On top of that work, without merging it."
  ])
  assert.deepEqual(meaningsOf(FINISH), [
    "A pull request: Or a local branch, if there's no remote.",
    "Commits on this branch: Pushed to main itself before the review is over, if there's a remote.",
    'A plan only: Nothing in your project changes.'
  ])
  await panel.select(FROM, 'previous')
  assert.deepEqual(meaningsOf(FINISH).slice(0, 2), [
    'A pull request: From a new branch on top of a, into a.',
    "Commits on this branch: Pushed to a before the review is over, if there's a remote. An open pull request is updated too."
  ])

  // After a merge there's only one place to start from, and what was chosen before comes back without it.
  await panel.select(START, 'merged')
  assert.deepEqual([panel.valueOf(FROM), meaningsOf(FROM)[1]], ['default', 'The branch of the task before: After the merge, that work is in main. (off)'])
  await panel.select(START, 'finished')
  assert.equal(panel.valueOf(FROM), 'previous')

  Object.assign(world, { last: before({ id: 'plan-1', title: 'A plan', goal: 'plan', branch: null }) })
  await panel.post('collab.changed', null)
  assert.ok(sees(/It waits for "A plan"/))
  assert.equal(meaningsOf(START)[1], 'When its pull request is merged too: A plan has no pull request. (off)')
  assert.deepEqual(meaningsOf(FROM)[1], 'The branch that the plan is about: ')
  Object.assign(world, { last: before({ goal: 'branch' }) })
  await panel.post('collab.changed', null)
  assert.match(meaningsOf(START)[1], /because there's no remote\. \(off\)$/)
  isClean()
})

test('merging and deleting are two choices of their own, and both start as off', async () => {
  await open({ run: running, last: before() })
  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  const [MERGE, DELETE] = [{ label: 'Merge it for me' }, { label: 'Delete its branch after that' }]
  assert.ok(!panel.find(MERGE) && !panel.find(DELETE))
  await panel.select(START, 'merged')
  assert.deepEqual([panel.find(MERGE)?.props.checked, panel.find(DELETE)?.props.checked], [false, false])
  assert.ok(sees('Nothing is merged from here.') && sees("It isn't deleted from here. GitHub does it if the repository is set that way."))
  await panel.toggle(MERGE)
  await panel.toggle(DELETE)
  // A plan switches nothing, so the branch would still be checked out.
  await panel.select(FINISH, 'plan')
  assert.ok(panel.find(MERGE) && !panel.find(DELETE))
  await panel.select(START, 'finished')
  await press('Add to the queue')
  const { when, merge, deleteBranch } = lastAsked('collab.queue')
  assert.deepEqual({ when, merge, deleteBranch }, { when: 'finished', merge: false, deleteBranch: false }, 'nothing is left of what no longer applies')

  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  await panel.select(START, 'merged')
  await panel.toggle(DELETE)
  await press('Add to the queue')
  assert.deepEqual([lastAsked('collab.queue').merge, lastAsked('collab.queue').deleteBranch], [false, true])
  isClean()
})

test('what was chosen about one task is never about another one', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before({ id: 'two', title: 'Two' }) }
  await open(world)
  await press(QUEUE)
  await panel.type(TEXT, 'Three')
  await panel.select(START, 'merged')
  await panel.toggle({ label: 'Merge it for me' })
  await panel.toggle({ label: 'Delete its branch after that' })
  await press('Back')
  // Somebody removes the one in between.
  world.last = before()
  await panel.post('collab.changed', null)
  await press(QUEUE)
  assert.ok(sees('What it waits for has changed, so choose again when it starts and from where.') && sees(/It waits for "Add a CSV export"/))
  assert.deepEqual([panel.valueOf(TEXT), panel.valueOf(START), panel.find({ label: 'Merge it for me' })], ['Three', 'finished', null])
  await panel.select(START, 'merged')
  assert.deepEqual([panel.find({ label: 'Merge it for me' })?.props.checked, panel.find({ label: 'Delete its branch after that' })?.props.checked], [false, false])
  assert.ok(!sees(/What it waits for has changed/))
  await press('Add to the queue')
  const { after, when, merge, deleteBranch } = lastAsked('collab.queue')
  assert.deepEqual([after, when, merge, deleteBranch], [running.id, 'merged', false, false])
  isClean()
})

test('nor about what somebody changed it to', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before() }
  await open(world)
  const change = async () => {
    await press('Back')
    world.last = before({ version: `${world.last?.version}+` })
    await panel.post('collab.changed', null)
    await press(QUEUE)
  }
  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  await panel.select(FROM, 'previous')
  await change()
  assert.ok(!sees(/What it waits for has changed/), 'going on from its branch is fine all the same')
  assert.equal(panel.valueOf(FROM), 'previous')
  await panel.select(START, 'merged')
  await panel.toggle({ label: 'Merge it for me' })
  await change()
  assert.ok(sees(/What it waits for has changed/))
  assert.deepEqual([panel.valueOf(START), panel.find({ label: 'Merge it for me' })], ['finished', null])
  await press('Add to the queue')
  const { when, merge, version } = lastAsked('collab.queue')
  assert.deepEqual([when, merge, version], ['finished', false, '1++'])
  isClean()
})

test('the same goes for a task that is in the queue already', async () => {
  const form: QueuedForm = { after: 'gone', version: '1', task: 'Three', lead: 'claude', reviewers: ['codex'], goal: 'pr', when: 'merged', from: 'default', merge: true, deleteBranch: true, chosen: {}, texts: {} }
  await open({ run: inQueue('three', 'Three'), form, persisted: { workspace: { shown: 'three' } } })
  await press('Edit')
  assert.ok(sees(/What it waits for has changed/))
  await press('Save changes')
  const { after, when, merge, deleteBranch } = lastAsked('collab.queue')
  assert.deepEqual([after, when, merge, deleteBranch], [running.id, 'finished', false, false])
})

test('a text that is not saved yet does not get lost with the form', async () => {
  let isOffMeanwhile: unknown
  const world: Parameters<typeof open>[0] = { run: running, last: before(), before: (name) => { if (name === 'checkPrompt') isOffMeanwhile = panel.find({ role: 'button', text: 'Add to the queue' })?.props.disabled } }
  await open(world)
  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  assert.ok(!isOff('Add to the queue'), 'nothing is written yet')
  await panel.type(LEAD_TEXT, 'Only here: {{task}}', { replace: true })
  assert.ok(isOff('Add to the queue') && sees("Save or cancel the text you're editing below first."))
  await panel.type(TEXT, '', { submit: true })
  assert.equal(asked('collab.queue').length, 0)
  await press('Save')
  assert.equal(isOffMeanwhile, true, 'also while it is checked')
  await press('Add to the queue')
  assert.deepEqual(lastAsked('collab.queue').texts, { lead: 'Only here: {{task}}' })
  isClean()
})

test('texts that are edited for a task in the queue are only for that one', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before(), texts: { reviewer: 'Mine: {{task}}' } }
  await open(world)
  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  await panel.toggle(PROMPTS)
  assert.deepEqual(lastAsked('collab.prompts').queue, { when: 'finished', from: 'default', merge: false, deleteBranch: false, after: running.id, version: '1', chosen: {}, texts: {} })
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  assert.ok(sees(/^Only this task will use this text\./))
  await panel.type(LEAD_TEXT, 'Only here: {{task}}', { replace: true })
  await press('Save')
  assert.equal(asked('collab.changePrompt').length, 0)
  assert.deepEqual(lastAsked('collab.prompts').queue.texts, { lead: 'Only here: {{task}}' })

  // Another lead asks first here too, and a yes takes back only what's in this form.
  await panel.select(LEADS, 'codex')
  assert.ok(isAsking() && sees(/your edits would be gone for this task\. If you keep/))
  await press('Use originals')
  assert.equal(asked('collab.resetPrompts').length, 0)
  await press('Add to the queue')
  assert.deepEqual(lastAsked('collab.queue').texts, { lead: null, reviewer: null })
  assert.deepEqual(world.texts, { reviewer: 'Mine: {{task}}' })
  isClean()
})

test('a text that would not work is refused in the queue as well', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before() }
  await open(world)
  await press(QUEUE)
  await panel.toggle(PROMPTS)
  await panel.toggle({ label: 'Lead' })
  await press('Edit')
  world.refuse = 'The text needs {{ask}} in every case.'
  await panel.type(LEAD_TEXT, 'Half', { replace: true })
  await press('Save')
  assert.ok(sees(world.refuse))
  assert.equal(panel.valueOf(LEAD_TEXT), 'Half')
})

test('a task for the queue can be refined, for the model that will lead it', async () => {
  await open({ run: running, last: before(), refined: { state: 'done', text: 'A better task' } })
  await press(QUEUE)
  await panel.type(TEXT, 'A task')
  await panel.select(model('the lead'), 'haiku')
  await press('Refine prompt')
  assert.deepEqual([lastAsked('collab.refine').chosen, lastAsked('collab.refine').texts], [{ lead: { claude: { model: 'haiku', effort: '' } } }, {}])
  assert.equal(panel.valueOf(TEXT), 'A better task')
  await press('Undo')
  assert.equal(panel.valueOf(TEXT), 'A task')
  assert.equal((panel.persisted.workspace.form as { task: string } | undefined)?.task ?? '', '', 'the form for a new task has nothing of it')
  isClean()
})

test('a task for the queue also waits for an answer about how it finishes', async () => {
  await open({ run: running, last: before(), refined: { state: 'done', text: 'A better task', wants: 'plan' } })
  await press(QUEUE)
  await panel.type(TEXT, 'A task')
  await press('Refine prompt')
  const add = () => panel.find({ role: 'button', text: 'Add to the queue' })?.props.disabled
  assert.ok(question() === ASKS_PLAN && add())
  await press('Back')
  await press('New task')
  assert.ok(question() === '', 'the other form has nothing of it')
  await press('Show it')
  await press(QUEUE)
  assert.ok(question() === ASKS_PLAN && add())
  await panel.submit(TEXT)
  assert.equal(asked('collab.queue').length, 0)
  await press('Choose "A plan only"')
  await press('Add to the queue')
  assert.deepEqual([asked('collab.queue')[0].input.goal, asked('collab.queue')[0].input.wants], ['plan', 'plan'])
  isClean()
})

test('a task in the queue still knows what its text asks for when somebody changes how it finishes', async () => {
  const form: QueuedForm = { after: running.id, version: '1', task: 'Write a plan', lead: 'claude', reviewers: ['codex'], goal: 'plan', when: 'finished', from: 'default', merge: false, deleteBranch: false, chosen: {}, texts: {}, wants: 'plan' }
  await open({ run: inQueue('two', 'Two'), form, persisted: { workspace: { shown: 'two' } } })
  await press('Edit')
  assert.ok(question() === '' && !isOff('Save changes'))
  await panel.select(ENDING, 'pr')
  assert.ok(question() === ASKS_PLAN && isOff('Save changes'))
  await panel.type(TEXT, ' and do it')
  assert.ok(question() === '')
  await press('Save changes')
  assert.deepEqual([lastAsked('collab.queue').goal, lastAsked('collab.queue').wants], ['pr', undefined])
  isClean()
})

test('a refined text goes to its own form, whichever is open', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before() }
  await open(world)
  await press(QUEUE)
  await panel.type(TEXT, 'For the queue')
  await press('Refine prompt')
  await press('Back')
  await press('New task')
  await panel.type(TEXT, 'For now')
  assert.equal(panel.find({ role: 'button', text: 'Refine prompt' })?.props.disabled, true, 'one at a time')
  assert.equal(panel.find({ role: 'button', text: 'Start' })?.props.disabled, false)
  world.refined = { state: 'done', text: 'Refined for the queue' }
  await panel.post('collab.changed', null)
  assert.equal(panel.valueOf(TEXT), 'For now')
  await press('Show it')
  await press(QUEUE)
  assert.equal(panel.valueOf(TEXT), 'Refined for the queue')
  isClean()
})

test('what is written for the queue is kept, and so is everything when it is refused', async () => {
  const world: Parameters<typeof open>[0] = { run: running, last: before(), refuse: 'The queue has changed.' }
  await open(world)
  await press(QUEUE)
  await panel.type(TEXT, 'Next', { submit: true })
  assert.ok(sees('The queue has changed.'))
  await press('OK')
  await press('Back')
  assert.ok(sees('Writing its own take'))
  await press(QUEUE)
  assert.equal(panel.valueOf(TEXT), 'Next')
  await panel.unmount()
  await open({ ...world, refuse: '', persisted: { workspace: panel.persisted.workspace } })
  assert.equal(panel.valueOf(TEXT), 'Next', 'also after the sidebar was closed')
  await press('Add to the queue')
  await press(QUEUE)
  assert.equal(panel.valueOf(TEXT), '')
  isClean()
})

test('the tasks are in a list, and each one is a press away', async () => {
  const waiting = inQueue('two', 'Two')
  const world: Parameters<typeof open>[0] = {
    run: running, last: before({ id: 'three', title: 'Three' }), runs: { two: waiting, three: inQueue('three', 'Three', { state: { text: 'Queued', tone: 'neutral' } }), one: approval },
    tasks: [line('one', 'One', { text: 'Approved', tone: 'success' }), line(running.id, running.title), line('two', 'Two', { text: 'Next', isQueued: true, note: 'It waits for that one.' }), line('three', 'Three', { text: 'Queued', isQueued: true, note: 'It waits too.' })]
  }
  await open(world)
  const list = () => panel.findAll({ type: 'ListItem' }).filter(({ props }) => props.onPress).map((item) => [item.text, item.props.current])
  assert.deepEqual(list().map(([, current]) => current), [false, true, false, false])
  assert.match(String(list()[2][0]), /^3\. Two\s*Next\s*It waits for that one\.$/)
  await panel.press({ type: 'ListItem', text: /^3\. Two/ })
  assert.equal(lastAsked('collab.look').runId, 'two')
  assert.ok(draws('Next in the queue') && sees('"Add a CSV export" is still going.') && draws('It can start'))
  await panel.press({ type: 'ListItem', text: /^1\. One/ })
  assert.ok(sees('By the reviewer.'))
  await panel.post('collab.changed', null)
  assert.ok(sees('By the reviewer.'), 'news about the others does not take it away')

  // The newest one that has started is what shows without a choice, so the next one comes as it starts.
  await panel.press({ type: 'ListItem', text: /^2\. / })
  assert.equal(lastAsked('collab.look').runId, undefined)
  world.run = { ...running, id: 'two', title: 'Two', isFromQueue: true }
  await panel.post('collab.changed', null)
  assert.ok(panel.find({ type: 'Heading', text: 'Two' }))
  isClean()
})

test('an agent of a task that is only in the list is heard too', async () => {
  await open({ run: running, tasks: [line('one', 'One', { chats: ['other-lead'] }), line(running.id, running.title)] })
  const looks = asked('collab.look').length
  await panel.emit('agent.status.changed', { workspaceId: null, paneKey: 'x:other-lead', terminalId: 't', state: 'blocked', receivedAt: 0 })
  assert.equal(asked('collab.look').length, looks + 1)
})

test('a task in the queue can be changed, with everything as it was chosen for it', async () => {
  const form: QueuedForm = {
    after: running.id, version: '1', task: 'Two, in full', lead: 'codex', reviewers: ['claude', 'antigravity'], goal: 'current-branch', when: 'finished', from: 'previous', merge: false, deleteBranch: false,
    chosen: { lead: { codex: { model: 'luna', effort: 'high' } } }, texts: { lead: 'Mine: {{task}}', reviewer: null }
  }
  await open({ run: inQueue('two', 'Two'), hasAntigravity: true, form, persisted: { workspace: { shown: 'two' } }, chosen: { lead: { codex: { model: 'astra', effort: 'low' } } } })
  await press('Edit')
  assert.ok(sees('Change a task in the queue') && sees(/It waits for "Add a CSV export"/))
  assert.deepEqual([panel.valueOf(TEXT), team(), panel.valueOf(FINISH), panel.valueOf(FROM), panel.valueOf(model('the lead'))], ['Two, in full', ['codex', 'claude', 'antigravity'], 'current-branch', 'previous', 'luna'])
  await panel.type(TEXT, 'Two, but better', { replace: true })
  await press('Save changes')
  assert.deepEqual(lastAsked('collab.queue'), {
    runId: 'two', task: 'Two, but better', lead: 'codex', reviewers: ['claude', 'antigravity'], goal: 'current-branch', workspaceId: here.id, ultracode: [],
    when: 'finished', from: 'previous', merge: false, deleteBranch: false, after: running.id, version: '1', texts: form.texts, chosen: { ...form.chosen, reviewers: { A: 'claude', B: 'antigravity' } }
  })
  assert.ok(draws('Next in the queue'))

  await press('Edit')
  await panel.type(TEXT, 'Never mind', { replace: true })
  await press('Back without saving')
  await press('Edit')
  assert.equal(panel.valueOf(TEXT), 'Two, in full')
  isClean()
})

test('a task that starts while somebody changes it says so, and the text stays', async () => {
  const form: QueuedForm = { after: running.id, version: '1', task: 'Two', lead: 'claude', reviewers: ['codex'], goal: 'pr', when: 'finished', from: 'default', merge: false, deleteBranch: false, chosen: {}, texts: {} }
  const world: Parameters<typeof open>[0] = { run: inQueue('two', 'Two'), form, persisted: { workspace: { shown: 'two' } } }
  await open(world)
  await press('Edit')
  await panel.type(TEXT, ' and a half')
  world.run = { ...running, id: 'two', title: 'Two', isFromQueue: true }
  await panel.post('collab.changed', null)
  assert.ok(panel.findAll({ type: 'Callout' }).some(({ props }) => props.title === "This can't be changed any more"))
  assert.match(String(panel.valueOf(TEXT)), /and a half/)
  assert.equal(panel.find({ role: 'button', text: 'Save changes' })?.props.disabled, true)
  await press('Back without saving')
  assert.ok(sees('Writing its own take'))

  world.run = inQueue('two', 'Two')
  await panel.post('collab.changed', null)
  delete world.form
  await press('Edit')
  assert.ok(sees('It has started already.') && !panel.find(TEXT))
})

test('a task is only taken out of the queue after a yes', async () => {
  const cancelled: string[] = []
  const world: Parameters<typeof open>[0] = { run: running, runs: { two: inQueue('two', 'Two') }, cancel: (id) => void cancelled.push(id), persisted: { workspace: { shown: 'two' } } }
  await open(world)
  await press('Remove from the queue')
  await press('Keep it')
  assert.deepEqual(cancelled, [])
  await press('Remove from the queue')
  world.runs = {}
  await press('Remove it')
  assert.deepEqual(cancelled, ['two'])
  assert.ok(sees('Writing its own take'))
  assert.equal(panel.persisted.workspace.shown, '')
  isClean()
})

test('a task from the queue that could not start goes back there, or out', async () => {
  const retry = { task: 'Two', lead: 'claude' as const, reviewers: ['codex'] as Agent[], goal: 'pr' }
  const failed: View = { ...over, id: 'two', title: 'Two', isFromQueue: true, notices: [{ tone: 'danger', title: "It couldn't start", text: 'No.' }], retry }
  const again: unknown[] = []
  const world: Parameters<typeof open>[0] = { run: failed, again: (input) => (again.push(input), { id: 'two-again' }), runs: { 'two-again': inQueue('two-again', 'Two') } }
  await open(world)
  assert.ok(sees('Remove from the queue') && !sees('New task'))
  await press('Try again')
  assert.deepEqual(again, [{ runId: 'two', isSure: false }])
  assert.ok(draws('Next in the queue'))
  await panel.unmount()

  // When nobody knows if its lead works, that takes more than one word.
  await open({ ...world, run: { ...failed, mayStillWork: true } })
  assert.ok(!sees('Try again'))
  await press("Its lead isn't working. Start it again")
  assert.deepEqual(again.at(-1), { runId: 'two', isSure: true })
  isClean()
})

test('another try takes the place of the one that could not start', async () => {
  const failed: View = { ...over, id: 'one', retry: { task: 'One', lead: 'claude', reviewers: ['codex'], goal: 'pr' } }
  const world: Parameters<typeof open>[0] = { run: failed }
  await open(world)
  await press('Try again')
  await press('Start')
  assert.equal(lastAsked('collab.start').insteadOf, 'one')
  await press('New task')
  await panel.type(TEXT, 'Something else', { submit: true })
  assert.equal(lastAsked('collab.start').insteadOf, undefined)
})

test('another try stays one when nothing is known here any more, unless the user says that it is a new task', async () => {
  const world: Parameters<typeof open>[0] = { run: { ...over, id: 'one', retry: { task: 'One', lead: 'claude', reviewers: ['codex'], goal: 'pr' } } }
  await open(world)
  await press('Try again')
  world.run = null
  await lookAgain()
  assert.ok(!sees('Start it as a new task'))
  world.start = () => { throw new Error('Nobody can tell if this task has started already.') }
  await press('Start')
  assert.equal(lastAsked('collab.start').insteadOf, 'one')
  await press('Start it as a new task')
  assert.equal(lastAsked('collab.start').insteadOf, undefined)
  assert.equal(lastAsked('collab.start').task, 'One')
})

test('a task that starts from the queue does not take the form away from somebody who writes', async () => {
  const world: Parameters<typeof open>[0] = { run: approval }
  await open(world)
  await press('New task')
  await panel.type(TEXT, 'Half a sent')
  world.run = { ...running, id: 'two', title: 'Two', isFromQueue: true }
  await panel.post('collab.changed', null)
  assert.equal(panel.valueOf(TEXT), 'Half a sent')
  assert.ok(sees('Two at once would change the same files.'))
  await press('Show it')
  assert.ok(panel.find({ type: 'Heading', text: 'Two' }))
})

test('from an older task, New task still knows what is going on now', async () => {
  const world: Parameters<typeof open>[0] = { run: running, runs: { one: approval }, tasks: [line('one', 'One'), line(running.id, running.title)], persisted: { workspace: { shown: 'one' } } }
  await open(world)
  assert.ok(sees('By the reviewer.'))
  await press('New task')
  assert.ok(panel.find(TEXT) && sees('Two at once would change the same files.'))
  await press('Show it')
  assert.ok(sees('Writing its own take'))
})

test('a pull request on top of another one says so, with a way to that one', async () => {
  const url = 'https://github.com/a/b/pull/1'
  await open({ run: { ...running, builtOn: [{ text: 'Built on a, the branch of "One", so it depends on that pull request.', url }] } })
  assert.ok(sees('Built on a, the branch of "One", so it depends on that pull request.'))
  await press('Open that one')
  assert.deepEqual(panel.host.callsOf('shell.openExternal').length, 1)
})

test('leaving while a task is added does not touch the other workspace', async () => {
  let left: Promise<void> | undefined
  await open({
    run: running, last: before(),
    queue: async () => {
      left = goTo(elsewhere)
      await soon()
      return { id: 'x' }
    }
  })
  await press(QUEUE)
  await panel.type(TEXT, 'Next')
  await Promise.all([panel.submit(TEXT), panel.submit(TEXT)])
  await left
  assert.equal(asked('collab.queue').length, 1)
  assert.equal(panel.valueOf(TEXT), 'Next', 'the form of the workspace on screen must stay as it is')
})
