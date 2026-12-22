// Run with `orca plugin test .`: these need the worker host that Orca ships.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { deactivate, workerWith } from '../src/worker.mjs'
import { loadRun, updateRun } from '../src/store.mjs'
import { commit, fakeOrca, newFolder, newProject, withoutPrograms, work } from './helpers.mjs'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let worker: TestWorker
afterEach(() => worker?.deactivate())

/** A worker, and one workspace for each folder. The first one is in front. */
async function open(paths: string[], { hostId = 'local', ids = paths.map((_, index) => `identity:${index}`) } = {}) {
  const chats = fakeOrca()
  const cli = Object.assign(chats, {
    panelsOpened: 0,
    openPanel: async () => void cli.panelsOpened++,
    agents: async () => [...chats.chats.values()].map(({ id, state }) => ({ orcaSessionId: id, state }))
  })
  const workspaces = paths.map((path, index) => ({ id: ids[index], kind: 'worktree', name: `app-${index}`, path, branch: 'main', hostId }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': { workspaceId: ids[0], branch: 'main', displayName: 'app-0', terminals: [] }
    }
  })
  worker = await mountWorker({ default: workerWith(cli), deactivate }, { host })
  return cli
}
const request = { task: 'Add a CSV export', lead: 'claude' as const, reviewers: '1', goal: 'plan' }

async function until(isTrue: () => boolean) {
  for (let i = 0; i < 100 && !isTrue(); i++) await sleep(20)
  assert.ok(isTrue(), 'it never happened')
}

test('a run shows up at once, and then as its chats open', async () => {
  const cli = await open([newFolder()])
  assert.deepEqual(await worker.request('collab.look', {}), { workspace: { id: 'identity:0', name: 'app-0', branch: 'main', isOnThisComputer: true }, run: null, hasCommand: false })
  const view = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  assert.deepEqual(view.agents.map(({ doing }) => doing), ['Opening', 'Opening'])
  await until(() => loadRun(view.id).status === 'running')
  assert.deepEqual(cli.launched.map(({ agent, workspace }) => [agent, workspace]), [['codex', 'identity:0'], ['claude', 'identity:0']])
  const { run } = await worker.request('collab.look', { workspaceId: 'identity:0' })
  assert.equal(run?.id, view.id)
  assert.deepEqual(run?.agents.map(({ sessionId }) => sessionId), ['claude-2', 'codex-1'])
  await until(() => worker.posts.some(({ event }) => event === 'collab.changed'))
  assert.deepEqual(worker.refusals, [])
})

test('a workspace only shows its own newest run', async () => {
  const [mine, other] = [newFolder(), newFolder()]
  await open([mine, other])
  const old = await worker.request('collab.start', { ...request, workspaceId: 'identity:0' })
  await sleep(5)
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
  assert.match(run?.notice?.text ?? '', /codex can't open/)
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

test('a project on another computer is left alone', async () => {
  await open([newFolder()], { hostId: 'ssh:server' })
  assert.equal((await worker.request('collab.look', {})).workspace?.isOnThisComputer, false)
  await assert.rejects(worker.request('collab.start', { ...request, workspaceId: 'identity:0' }), /projects on this computer/)
})

test('the preview shows one prompt for each agent', async () => {
  await open([newProject()])
  const prompts = await worker.request('collab.preview', { lead: 'codex', reviewers: '2', goal: 'pr', workspaceId: 'identity:0' })
  assert.deepEqual(prompts.map(({ name }) => name), ['Lead', 'Reviewer A', 'Reviewer B'])
  assert.match(prompts[0].text, /two Claude Code agents/)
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
  const notice = async () => (await worker.request('collab.look', {})).run?.notice?.title
  assert.equal(await notice(), 'Approved')
  commit(folder, 'app.js', 'export const answer = 43\n')
  assert.equal(await notice(), 'New commits since the approval')
})

test('the shortcut opens the panel', async () => {
  const cli = await open([newFolder()])
  await worker.command('open')
  assert.equal(cli.panelsOpened, 1)
})
