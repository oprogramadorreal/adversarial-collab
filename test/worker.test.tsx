// Run with `orca plugin test .`: these need the worker host that Orca ships.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { deactivate, workerWith } from '../src/worker.mjs'
import { loadRun, updateRun } from '../src/store.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { commit, fakeOrca, folderWith, git, newFolder, newProject, withAntigravity, withoutPrograms, work, write } from './helpers.mjs'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let worker: TestWorker
afterEach(() => worker?.deactivate())

/** A worker, and one workspace for each folder. The first one is in front. */
async function open(paths: string[], { hostId = 'local', ids = paths.map((_, index) => `identity:${index}`), chats = fakeOrca() } = {}) {
  const cli = Object.assign(chats, { panelsOpened: 0, openPanel: async () => void cli.panelsOpened++ })
  const workspaces = paths.map((path, index) => ({ id: ids[index], kind: 'worktree', name: `app-${index}`, path, branch: 'main', hostId }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': { workspaceId: ids[0], branch: 'main', displayName: 'app-0', terminals: [] }
    }
  })
  worker = await mountWorker({ default: workerWith(cli, { everyMs: 200, quietMs: 0 }), deactivate }, { host })
  return cli
}
const request = { task: 'Add a CSV export', lead: 'claude' as const, reviewers: ['codex' as const], goal: 'plan', ultracode: [] }

async function until(isTrue: () => boolean) {
  // Git can take seconds when the computer has a lot to do.
  for (let i = 0; i < 1000 && !isTrue(); i++) await sleep(20)
  assert.ok(isTrue(), 'it never happened')
}

test('a run shows up at once, and then as its chats open', async () => {
  const cli = await open([newFolder()])
  assert.deepEqual(await worker.request('collab.look', {}), { workspace: { id: 'identity:0', name: 'app-0', branch: 'main', isOnThisComputer: true }, run: null, paused: [], tasks: [], last: null, main: null, hasCommand: false, chosen: {}, edited: [] })
  const view = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  assert.deepEqual(view.agents.map(({ doing }) => doing), ['Opening', 'Opening'])
  await until(() => loadRun(view.id).status === 'running')
  assert.deepEqual(cli.launched.map(({ agent, workspace }) => [agent, workspace]), [['codex', 'identity:0'], ['claude', 'identity:0']])
  const { run } = await worker.request('collab.look', { workspaceId: 'identity:0' })
  assert.equal(run?.id, view.id)
  assert.deepEqual(run?.chats, ['claude-2', 'codex-1'])
  await until(() => worker.posts.some(({ event }) => event === 'collab.changed'))
  assert.deepEqual(worker.refusals, [])
})

test('a workspace only shows its own newest run', async () => {
  const [mine, other] = [newFolder(), newFolder()]
  await open([mine, other])
  const old = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => loadRun(old.id).status === 'running')
  await sleep(50)
  const recent = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => [old, recent].every(({ id }) => loadRun(id).status === 'running'))
  assert.equal((await worker.request('collab.look', { workspaceId: 'identity:0' })).run?.id, recent.id)
  assert.equal((await worker.request('collab.look', { workspaceId: 'identity:1' })).run, null)
})

test('without an ID, the workspace in front is used, and its kind of ID reaches Orca', async () => {
  const folder = newFolder()
  const cli = await open([folder], { ids: [`repo::${folder}`] })
  const seen = await worker.request('collab.look', {})
  const { id } = await worker.request('collab.start', { ...request, workspaceId: seen.workspace?.id ?? '' })
  await until(() => loadRun(id).status === 'running')
  assert.equal(cli.launched[0].workspace, `id:repo::${folder}`)
})

test('a chat that cannot open is a failed run, not a lost error', async () => {
  const cli = await open([newFolder()])
  cli.failToLaunch = 1
  const { id } = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => loadRun(id).status === 'failed')
  const { run } = await worker.request('collab.look', {})
  assert.match(run?.notices.at(-1)?.text ?? '', /codex can't open/)
  assert.equal(run?.retry?.task, request.task)
})

test('mistakes are refused before a run exists', async () => {
  await open([newFolder()])
  await assert.rejects(worker.request('collab.start', { ...request, task: ' ', workspaceId: 'identity:0' }), /Write what you want done/)
  await assert.rejects(worker.request('collab.start', { ...request, workspaceId: 'identity:9' }), /no longer open/)
})

test('without Node.js on the computer, no chat opens', async () => {
  const cli = await open([newFolder()])
  const start = () => worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await withoutPrograms(() => assert.rejects(start(), /need Node\.js 22 or newer .* Orca can't find it/))
  assert.equal(cli.launched.length, 0)
})

test('the switch adds the slash command and takes it away', async () => {
  await open([newFolder()])
  const isThere = async () => (await worker.request('collab.look', {})).hasCommand
  assert.equal(await worker.request('collab.command', { add: true }), true)
  assert.equal(await isThere(), true)
  assert.equal(await worker.request('collab.command', { add: false }), false)
  assert.equal(await isThere(), false)
})

test('switched on and quickly off again, the slash command stays off', async () => {
  const cli = await open([newFolder()])
  const { installedAgents } = cli
  cli.installedAgents = async () => {
    await sleep(100)
    return installedAgents()
  }
  const answers = await Promise.all([worker.request('collab.command', { add: true }), worker.request('collab.command', { add: false })])
  assert.deepEqual([...answers, (await worker.request('collab.look', {})).hasCommand], [false, false, false])
  cli.installedAgents = async () => { throw new Error('Orca is busy.') }
  assert.equal(await worker.request('collab.command', { add: true }), true, 'it needs no answer from Orca')
  await worker.request('collab.command', { add: false })
})

test('a project on another computer is left alone', async () => {
  await open([newFolder()], { hostId: 'ssh:server' })
  assert.equal((await worker.request('collab.look', {})).workspace?.isOnThisComputer, false)
  await assert.rejects(worker.request('collab.start', { ...request, workspaceId: 'identity:0' }), /projects on this computer/)
})

test('the preview shows one prompt for each agent', async () => {
  await open([newProject()])
  const see = () => worker.request('collab.prompts', { lead: 'codex', reviewers: ['claude', 'antigravity'], goal: 'pr', workspaceId: 'identity:0' })
  const [lead, reviewer] = await see()
  assert.deepEqual([lead, reviewer].map(({ role, isOwn }) => [role, isOwn]), [['lead', false], ['reviewer', false]])
  assert.deepEqual([...lead.results, ...reviewer.results].map(({ name }) => name), ['Lead', 'Reviewer A', 'Reviewer B'])
  assert.match(lead.results[0].text, /- Reviewer A is Claude Code\.[^]*- Reviewer B is Antigravity\./)

  assert.equal(await worker.request('collab.changePrompt', { role: 'reviewer', text: 'Look at {{task}}. {{rules}}' }), null)
  assert.match((await see())[1].results[1].text, /^Look at \(what you type above\)\. The lead makes all the changes\./)
  await assert.rejects(worker.request('collab.changePrompt', { role: 'reviewer', text: 'Look' }), /needs \{\{task\}\}/)
  await worker.request('collab.changePrompt', { role: 'reviewer', text: reviewer.original })
  assert.equal((await see())[1].isOwn, false)
})

test('Antigravity is only there when Orca can start it, and then it can do everything', async () => {
  const cli = await open([newFolder()])
  const offered = async () => Object.keys(await worker.request('collab.models', { workspaceId: 'identity:0' }))
  assert.deepEqual(await offered(), ['claude', 'codex'])
  await assert.rejects(worker.request('collab.start', { ...request, reviewers: ['antigravity'], workspaceId: 'identity:0' }), /can't find Antigravity on this computer/)
  withAntigravity(cli)
  assert.deepEqual(await offered(), ['claude', 'codex', 'antigravity'])
  await assert.rejects(worker.request('collab.start', { ...request, reviewers: ['antigravity', 'claude'], workspaceId: 'identity:0' }), /Claude Code leads this task, so it can't review it too/)
  const { id, agents } = await worker.request('collab.start', { ...request, lead: 'antigravity', reviewers: ['claude', 'codex'], workspaceId: 'identity:0' })
  assert.deepEqual(agents.map(({ name, role }) => `${name} ${role}`), ['Antigravity Lead', 'Claude Code Reviewer A', 'Codex Reviewer B'])
  await until(() => loadRun(id).status === 'running')
  assert.deepEqual(cli.launched.map(({ agent }) => agent), ['claude', 'codex', 'antigravity'])
  cli.installed = ['codex']
  assert.deepEqual(await offered(), ['claude', 'codex'], 'one alone is no team, and the usual one says what is missing')
})

test('who reviews and whose text was changed are there at the next look', async () => {
  await open([newFolder()])
  assert.equal(await worker.request('collab.chooseReviewers', { A: 'antigravity', B: 'codex' }), null)
  for (const role of ['lead', 'reviewer'] as const) await worker.request('collab.changePrompt', { role, text: `{{task}} {{rules}}${role === 'lead' ? ' {{ask}} {{review}}' : ''}` })
  const { chosen, edited } = await worker.request('collab.look', {})
  assert.deepEqual([chosen.reviewers, edited], [{ A: 'antigravity', B: 'codex' }, ['lead', 'reviewer']])
  assert.equal(await worker.request('collab.resetPrompts', { roles: ['lead'] }), null)
  assert.deepEqual((await worker.request('collab.look', {})).edited, ['reviewer'])
  await worker.request('collab.resetPrompts', { roles: ['lead', 'reviewer'] })
  assert.deepEqual((await worker.request('collab.look', {})).edited, [])
  await worker.request('collab.chooseReviewers', { A: 'codex', B: 'codex' })
})

test('a model that was chosen in the panel is there at the next look, and at the start', async () => {
  const cli = await open([newFolder()])
  const choice = { model: 'luna', effort: 'high' }
  assert.equal(await worker.request('collab.choose', { seat: 'A', agent: 'codex', ...choice }), null)
  assert.deepEqual((await worker.request('collab.look', {})).chosen.A, { codex: choice })
  const { id, agents } = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  assert.deepEqual(agents.map(({ setup }) => setup), [null, 'GPT-6-Luna, High'])
  await until(() => loadRun(id).status === 'running')
  assert.deepEqual(cli.launched.map(({ model, effort }) => [model, effort]), [['luna', 'high'], [undefined, undefined]])
  await worker.request('collab.choose', { seat: 'A', agent: 'codex', model: '', effort: '' })
})

test('Ultracode is on for whoever has it on in the form, whatever is saved', async () => {
  const cli = await open([newFolder()])
  const saved = { model: 'opus', effort: 'high', ultracode: true }
  await worker.request('collab.choose', { seat: 'lead', agent: 'claude', ...saved })
  assert.deepEqual((await worker.request('collab.look', {})).chosen.lead, { claude: saved })
  const start = async (ultracode: 'lead'[]) => {
    const { id, agents } = await worker.request('collab.start', { ...request, ultracode, workspaceId: 'identity:0' })
    await until(() => loadRun(id).status === 'running')
    return agents[0].setup
  }
  assert.equal(await start(['lead']), 'Opus 5.6, High, Ultracode')
  assert.equal(await start([]), 'Opus 5.6, High')
  assert.deepEqual(cli.commands.map(({ text }) => text), ['/effort ultracode', '/effort ultracode off'])
  await worker.request('collab.choose', { seat: 'lead', agent: 'claude', model: '', effort: '' })
})

test('a task is refined in a chat of its own, and no task starts', async () => {
  const cli = await open([newFolder()])
  const chat = await worker.request('collab.refine', { workspaceId: 'identity:0', task: 'Fix it', lead: 'codex', agent: 'claude' })
  assert.deepEqual(cli.launched.map(({ agent, workspace }) => [agent, workspace]), [['claude', 'identity:0']])
  assert.equal(chat.model, 'GPT-6.3-Astra')
  const how = () => worker.request('collab.refined', { sessionId: chat.sessionId, mark: chat.mark })
  assert.equal((await how()).state, 'stopped')
  cli.chats.get(chat.sessionId).entries.push({ kind: 'message', role: 'assistant', text: `<${chat.mark}>Fix the answer.</${chat.mark}>` })
  assert.deepEqual(await how(), { state: 'done', text: 'Fix the answer.' })
  assert.equal((await worker.request('collab.look', {})).run, null)
  await assert.rejects(worker.request('collab.refine', { workspaceId: 'identity:9', task: 'Fix it', lead: 'codex', agent: 'claude' }), /no longer open/)
})

test('a task starts once, also when the panel is closed and opened while it starts', async () => {
  const cli = await open([newFolder(), newFolder()])
  const start = (workspaceId = 'identity:0') => worker.request('collab.start', { ...request, workspaceId })
  const { installedAgents } = cli
  cli.installedAgents = async () => {
    await sleep(100)
    return installedAgents()
  }
  const [first, second, elsewhere] = await Promise.allSettled([start(), start(), start('identity:1')])
  assert.deepEqual([first.status, second.status, elsewhere.status], ['fulfilled', 'rejected', 'fulfilled'])
  assert.match(String((second as PromiseRejectedResult).reason), /already starting here/)
  await until(() => cli.launched.length === 4)
  await sleep(50)

  // The run is there, but its chats are still opening, and a panel that was just opened may not show it yet.
  const { launchChat } = cli
  cli.launchChat = async (chat) => {
    await sleep(100)
    return launchChat(chat)
  }
  await start()
  await assert.rejects(start(), /already starting here/)
  await until(() => cli.launched.length === 6)
  cli.launchChat = launchChat
  await sleep(50)

  // What was refused doesn't keep the next one from starting.
  cli.installed = ['claude']
  await assert.rejects(start(), /can't find Codex/)
  cli.installed = ['claude', 'codex']
  assert.equal((await start()).title, 'Add a CSV export')
  await until(() => cli.launched.length === 8)
})

test('what is changed after Start is for the next task', async () => {
  const cli = await open([newFolder()])
  const choose = (model: string) => worker.request('collab.choose', { seat: 'A', agent: 'codex', model, effort: '' })
  await choose('luna')
  const [{ id }] = await Promise.all([
    worker.request('collab.start', { ...request, workspaceId: 'identity:0' }),
    choose('astra'),
    worker.request('collab.changePrompt', { role: 'reviewer', text: 'Mine: {{task}} {{rules}}' })
  ])
  await until(() => loadRun(id).status === 'running')
  assert.equal(cli.launched[0].model, 'luna')
  assert.ok(!cli.launched[0].prompt.startsWith('Mine'))
  await choose('')
  const [, reviewer] = await worker.request('collab.prompts', { lead: 'claude', reviewers: ['codex'], goal: 'plan', workspaceId: 'identity:0' })
  assert.equal(reviewer.isOwn, true)
  await worker.request('collab.changePrompt', { role: 'reviewer', text: reviewer.original })
})

test('work on this branch starts from the panel, and is checked with a text of your own', async () => {
  const cli = await open([newProject()])
  const start = (goal: string) => worker.request('collab.start', { ...request, goal, workspaceId: 'identity:0' })
  const { id } = await start('current-branch')
  await until(() => loadRun(id).status === 'running')
  assert.deepEqual([loadRun(id).goal, loadRun(id).start.branch], ['current-branch', 'main'])
  assert.match(cli.launched[1].prompt, /on the branch we're on, main,/)

  // Saved before anybody could choose this.
  await worker.request('collab.changePrompt', { role: 'reviewer', text: 'Mine: {{task}} {{rules}}' })
  write(join(homedir(), '.adversarial-collab', 'prompts'), 'reviewer.md', '{{task}} {{#if plan}}{{rules}}{{/if}}{{#if pull_request}}{{rules}}{{/if}}{{#if only_branch}}{{rules}}{{/if}}')
  await assert.rejects(start('current-branch'), /your own text for the reviewer when the work stays on this branch/)
  const plan = await start('plan')
  await until(() => loadRun(plan.id).status === 'running')
  const [, reviewer] = await worker.request('collab.prompts', { lead: 'claude', reviewers: ['codex'], goal: 'plan', workspaceId: 'identity:0' })
  await worker.request('collab.changePrompt', { role: 'reviewer', text: reviewer.original })
})

test("one agent's models are listed even when the other one can't", async () => {
  const cli = await open([newFolder()])
  const asked: unknown[] = []
  const list = cli.models
  cli.models = async (agent: string, workspace?: string) => {
    asked.push([agent, workspace])
    if (agent === 'codex') throw new Error('Codex is signed out.')
    return list(agent)
  }
  const { claude, codex } = await worker.request('collab.models', { workspaceId: 'identity:0' })
  assert.deepEqual(claude?.models.map(({ label }) => label), ['Opus 5.6', 'Haiku 4.5'])
  assert.deepEqual(codex, { models: [], problem: 'Codex is signed out.' })
  assert.deepEqual(asked, [['claude', 'identity:0'], ['codex', 'identity:0']])
})

test('an approval is not the last word when the branch moves on', async () => {
  const folder = newProject()
  await open([folder])
  const { id } = await worker.request('collab.start', { ...request, goal: 'pr', workspaceId: 'identity:0' })
  await until(() => loadRun(id).status === 'running')
  const target = work(folder)
  await updateRun(id, (run: any) => {
    run.status = 'approved'
    run.rounds.push({ number: 1, target, branch: 'feature', result: 'approved', verdicts: { A: { verdict: 'APPROVE' } } })
  })
  const notice = async () => (await worker.request('collab.look', {})).run?.notices.at(-1)?.title
  assert.equal(await notice(), 'Approved')
  commit(folder, 'app.js', 'export const answer = 43\n')
  assert.equal(await notice(), 'New commits since the approval')
})

test('in a folder with several repositories, each approved branch is watched', async () => {
  const folder = folderWith({ api: newProject({ remote: false }), site: newProject({ remote: false }) })
  await open([folder], { ids: [`repo::${folder}`] })
  const workspaceId = (await worker.request('collab.look', {})).workspace?.id ?? ''
  const { id } = await worker.request('collab.start', { ...request, goal: 'pr', workspaceId })
  await until(() => loadRun(id).status === 'running')
  const commits = ['api', 'site'].map((repo) => ({ repo, id: work(join(folder, repo)), branch: 'feature', base: '', isPushed: false }))
  await updateRun(id, (run: any) => {
    run.status = 'approved'
    run.rounds.push({ number: 1, target: 'ab12', commits, result: 'approved', verdicts: { A: { verdict: 'APPROVE' } } })
  })
  const notice = async () => (await worker.request('collab.look', {})).run?.notices.at(-1)
  assert.equal((await notice())?.title, 'Approved')
  commit(join(folder, 'site'), 'app.js', 'export const answer = 43\n')
  assert.match((await notice())?.text ?? '', /^They're in site\. The approval was for commits /)
})

test('only the panel lets a stopped reviewer go on, and then the lead hears it once', async () => {
  const cli = await open([newFolder()])
  const { id } = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => loadRun(id).status === 'running')
  const stop = (mark: string) => updateRun(id, (run: any) => {
    run.sent = [...(run.sent ?? []), { letter: 'A', mark, ended: true, stopped: true }]
  })
  await stop('r1-ab12')
  const stops = (await worker.request('collab.look', {})).run?.stops ?? []
  assert.deepEqual(stops, ['r1-ab12'])
  await worker.request('collab.resume', { runId: id, stops })
  await worker.request('collab.resume', { runId: id, stops })
  assert.deepEqual((await worker.request('collab.look', {})).run?.stops, [])
  assert.deepEqual(cli.sent.map((message: { id: string }) => message.id), ['claude-2'])
  assert.match(cli.sent[0].text, /^I pressed "Let it go on" .* so the reviewer can get messages and reviews again\. Go on with the task /)
  assert.ok(cli.sent[0].text.includes(id))

  await stop('r2-ab12')
  cli.chats.get('claude-2').isGone = true
  await assert.rejects(worker.request('collab.resume', { runId: id, stops: ['r2-ab12'] }), /The reviews can go on, but the lead may not know it yet/)
  assert.deepEqual((await worker.request('collab.look', {})).run?.stops, [], 'it still goes on')
})

test('an earlier task can go on while the panel shows a newer one', async () => {
  const cli = await open([newFolder(), newFolder()])
  const start = async () => {
    const { id } = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
    await until(() => loadRun(id).status === 'running')
    await sleep(20)
    return id
  }
  const [older, newer] = [await start(), await start()]
  for (const id of [older, newer]) await updateRun(id, (run: any) => { run.sent = [{ letter: 'A', mark: 'r1-' + id.slice(-4), ended: true, stopped: true }] })
  const { run, paused } = await worker.request('collab.look', {})
  assert.equal(run?.id, newer)
  assert.deepEqual(paused.map(({ id, who }) => [id, who]), [[newer, 'The reviewer was stopped'], [older, 'The reviewer was stopped']])
  assert.deepEqual((await worker.request('collab.look', { workspaceId: 'identity:1' })).paused, [])
  await worker.request('collab.resume', { runId: older, stops: paused[1].stops })
  assert.deepEqual((await worker.request('collab.look', {})).paused.map(({ id }) => id), [newer])
  assert.deepEqual(cli.sent.map((message: { id: string }) => message.id), ['claude-2'], 'only its own lead hears it')
})

test('the panel can read what the reviewers wrote', async () => {
  await open([newFolder()])
  const { id } = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => loadRun(id).status === 'running')
  await updateRun(id, (run: any) => {
    run.rounds.push({ number: 1, target: 'ab12', plan: '1. Do it.', result: 'blocked', verdicts: { A: { mark: 'r1-ab12', verdict: 'BLOCK', reply: 'B1: it breaks.\n\nVERDICT: BLOCK r1-ab12 ab12' } } })
  })
  assert.deepEqual(await worker.request('collab.reviews', { runId: id, number: 1 }), [{ name: 'Reviewer', verdict: 'Blocked', tone: 'warning', text: 'B1: it breaks.' }])
  await assert.rejects(worker.request('collab.reviews', { runId: 'gone-1a2b', number: 1 }), /no run called "gone-1a2b"/)
})

test('the shortcut opens the panel', async () => {
  const cli = await open([newFolder()])
  await worker.command('open')
  assert.equal(cli.panelsOpened, 1)
})

// ---- The queue -----------------------------------------------------------------------------------

const queued = { task: 'The next thing', lead: 'claude' as const, reviewers: ['codex' as const], goal: 'plan', when: 'finished' as const, from: 'previous' as const, merge: false, deleteBranch: false, version: '', chosen: {}, texts: {}, ultracode: [], workspaceId: 'identity:0' }
/** As its review leaves it. */
const approve = (id: string) => updateRun(id, (run: any) => {
  run.status = 'approved'
  run.rounds.push({ number: 1, target: 'ab12', plan: '1. Do it.', result: 'approved', approvedAt: 0, verdicts: { A: { verdict: 'APPROVE' } } })
})
const isRunning = (id: string) => loadRun(id).status === 'running'

test('a task in the queue starts on its own when the one before is over, in its own chats', async () => {
  const cli = await open([newFolder()])
  const first = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { last } = await worker.request('collab.look', {})
  assert.match(last?.version ?? '', /^\w{16}$/)
  assert.deepEqual({ ...last, version: '' }, { id: first.id, version: '', title: 'Add a CSV export', goal: 'plan', branch: null })
  const { id } = await worker.request('collab.queue', { ...queued, after: first.id })
  await until(() => loadRun(id).queue.waiting !== null)

  const seen = await worker.request('collab.look', { runId: id })
  assert.deepEqual(seen.tasks.map(({ title, text, isQueued }) => [title, text, isQueued]), [['Add a CSV export', 'Stopped', false], ['The next thing', 'Next', true]])
  assert.match(seen.run?.queued?.waiting ?? '', /lead of "Add a CSV export" stopped before an approval/)
  assert.equal(seen.run?.queued?.before?.id, first.id)
  assert.equal(seen.last?.id, id, 'the next one would come after that')
  assert.equal((await worker.request('collab.look', {})).run?.id, first.id, 'what waits is never the newest one')

  await approve(first.id)
  await until(() => isRunning(id))
  assert.equal(cli.launched.length, 4)
  assert.deepEqual(cli.launched.map(({ focus }) => focus), [false, true, false, false])
  assert.deepEqual([...cli.chats.values()].map(({ state }) => state), ['done', 'done', 'done', 'done'], 'every tab is still there')
  assert.equal((await worker.request('collab.look', {})).run?.id, id)
  assert.equal((await worker.request('collab.look', { runId: first.id })).run?.title, 'Add a CSV export')
})

test('a worker that starts again goes on with the queue, and never starts anything twice', async () => {
  const folder = newFolder()
  const cli = await open([folder])
  const first = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { id } = await worker.request('collab.queue', { ...queued, after: first.id })
  await worker.deactivate()
  await approve(first.id)
  await sleep(300)
  assert.equal(loadRun(id).status, 'queued', 'nobody is there to start it')

  await open([folder], { chats: cli })
  await until(() => isRunning(id))
  await worker.deactivate()
  await open([folder], { chats: cli })
  await sleep(300)
  assert.equal(cli.launched.length, 4)
})

test('it looks again on its own, because nobody hears about a merge or a check', async () => {
  const cli = await open([newFolder()])
  const first = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { id } = await worker.request('collab.queue', { ...queued, after: first.id })
  await approve(first.id)
  await until(() => isRunning(id))
  const { id: third } = await worker.request('collab.queue', { ...queued, task: 'The third thing', after: id })
  cli.chats.get(loadRun(id).lead.sessionId).state = 'working'
  await approve(id)
  await until(() => /still working/.test(loadRun(third).queue.waiting ?? ''))
  // Only its chat changes now, and no file.
  cli.chats.get(loadRun(id).lead.sessionId).state = 'done'
  await until(() => isRunning(third))
})

test('a task in the queue can be seen, changed and taken out through the panel', async () => {
  await open([newFolder()])
  const first = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { id } = await worker.request('collab.queue', { ...queued, after: first.id })
  await worker.request('collab.queue', { ...queued, runId: id, after: first.id, task: 'Something better', texts: { reviewer: 'Mine: {{task}} {{rules}}' } })
  const form = await worker.request('collab.queued', { runId: id })
  assert.deepEqual([form.task, form.texts.reviewer, form.texts.lead, form.from], ['Something better', 'Mine: {{task}} {{rules}}', null, 'previous'])
  const [lead, reviewer] = await worker.request('collab.prompts', { lead: 'claude', reviewers: ['codex'], goal: 'plan', workspaceId: 'identity:0', queue: { when: 'finished', from: 'previous', merge: false, deleteBranch: false, after: first.id, version: '', chosen: {}, texts: form.texts } })
  assert.deepEqual([lead.isOwn, reviewer.isOwn], [false, true])
  assert.match(reviewer.results[0].text, /^Mine: .*This task waited in a queue behind another one, "Add a CSV export"/s)

  assert.equal(await worker.request('collab.checkPrompt', { role: 'reviewer', text: `${reviewer.original}\r\n` }), null)
  await assert.rejects(worker.request('collab.checkPrompt', { role: 'reviewer', text: 'Mine' }), /task/)
  await worker.request('collab.cancel', { runId: id })
  const { tasks, run } = await worker.request('collab.look', { runId: id })
  assert.deepEqual([tasks.length, run?.id], [1, first.id])
  await assert.rejects(worker.request('collab.queued', { runId: id }), /was cancelled already/)
})

test('a workspace that is not open in Orca keeps its queue for later', async () => {
  const [folder, other] = [newFolder(), newFolder()]
  const cli = await open([folder])
  const first = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { id } = await worker.request('collab.queue', { ...queued, after: first.id })
  await worker.deactivate()
  await approve(first.id)
  await open([other], { chats: cli })
  await sleep(300)
  assert.equal(loadRun(id).status, 'queued')
  await worker.deactivate()
  await open([other, folder], { chats: cli })
  await until(() => isRunning(id))
})

test('a branch that the next task goes on with is no reason to doubt the approval', async () => {
  const folder = newProject()
  git(folder, 'switch', '-qc', 'feature')
  await open([folder])
  const first = await worker.request('collab.start', { ...request, goal: 'current-branch', workspaceId: 'identity:0' })
  await until(() => isRunning(first.id))
  const { id } = await worker.request('collab.queue', { ...queued, goal: 'current-branch', after: first.id })
  const target = commit(folder, 'one.js', 'export {}\n')
  git(folder, 'push', '-q', 'origin', 'feature')
  await updateRun(first.id, (run: any) => {
    run.status = 'approved'
    run.rounds.push({ number: 1, commits: [{ repo: '', id: target, branch: 'feature', base: run.start.head, isPushed: true }], target, result: 'approved', approvedAt: 0, verdicts: { A: { verdict: 'APPROVE' } } })
  })
  await until(() => isRunning(id) || !/just been approved|stopped|null/.test(String(loadRun(id).queue.waiting)))
  assert.equal(loadRun(id).status, 'running', loadRun(id).queue.waiting)
  commit(folder, 'two.js', 'export {}\n')
  const { run } = await worker.request('collab.look', { runId: first.id })
  assert.equal(run?.notices.at(-1)?.title, 'Approved')
})
