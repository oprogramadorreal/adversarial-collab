// For the tests of the queue: a stand-in for GitHub where pull requests are between real branches, and a project
// with a first task and everything that the user and the agents do from there.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { approve, commit, fakeOrca, git, newFolder, newProject, write } from './helpers.mjs'
import { addTask, changeTask, goThrough, lastIn, oneBefore, seenBefore } from '../src/queue.mjs'
import { review } from '../src/review.mjs'
import { startRun } from '../src/start.mjs'
import { loadRun, updateRun } from '../src/store.mjs'

let isThere = false
function useStandIn() {
  if (isThere) return
  isThere = true
  const script = join(newFolder(), 'gh.cjs')
  copyFileSync(fileURLToPath(new URL('gh.cjs', import.meta.url)), script)
  Object.assign(process.env, { GH_PATH: process.execPath, NODE_OPTIONS: `--require=${JSON.stringify(script.replaceAll('\\', '/'))}` })
}

/** Puts a project on GitHub. */
export function newHub(folder) {
  useStandIn()
  const bare = git(folder, 'remote', 'get-url', 'origin')
  const file = `${bare}/hub.json`
  write(folder, '.git/hub', bare)
  // GitHub knows when each branch was made.
  git(bare, 'config', 'core.logAllRefUpdates', 'always')
  const load = () => JSON.parse(readFileSync(file, 'utf8'))
  const save = (now) => writeFileSync(file, JSON.stringify(now))
  save({ pulls: [], asked: [], method: 'MERGE', refuses: '', isQueue: false, deletesBranches: false, trouble: '' })
  /** By its branch, or by its link when there are more. */
  const find = (now, which) => now.pulls.findLast(({ head, url }) => [head, url].includes(which))
  const hub = {
    /** What GitHub does, like the merge method, or what it `refuses` a merge with. */
    change: (more) => save({ ...load(), ...more }),
    /** Every time it was asked to merge something, with the options. */
    asked: () => load().asked,
    pulls: () => load().pulls,
    /** Everything that gh was called with. */
    calls: () => readFileSync(`${bare}/calls.txt`, 'utf8').split('\n'),
    open(head, base, more = {}) {
      const now = load()
      const number = now.pulls.length + 1
      const pull = { number, url: `https://${now.servers?.[0] ?? 'github.com'}/${bare.split('/').slice(-2).join('/')}/pull/${number}`, head, base, state: 'OPEN', isDraft: true, checks: [], ...more }
      save({ ...now, pulls: [...now.pulls, pull] })
      return pull.url
    },
    set(head, more) {
      const now = load()
      Object.assign(find(now, head), more)
      save(now)
    },
    /** As somebody does it in the browser. */
    merge(head, ...options) {
      const { asked } = load()
      execFileSync(process.execPath, ['pr', 'merge', find(load(), head).url, ...options], { cwd: folder })
      hub.change({ asked })
    },
    /** Gives the remote its address on GitHub, which Git reads from and pushes to as before. */
    useAddress(address = `https://github.com/${bare.split('/').slice(-2).join('/')}.git`) {
      git(folder, 'config', `url.${bare}.insteadOf`, address)
      git(folder, 'remote', 'set-url', 'origin', address)
    },
    /** Has the project on a company's own server, and gh signed in there. Returns the address. */
    useServer(server) {
      const address = `https://${server}/${bare.split('/').slice(-2).join('/')}.git`
      hub.change({ servers: [server] })
      hub.useAddress(address)
      return address
    },
    tip: (branch) => git(bare, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`) || null,
    git: (...args) => git(bare, ...args)
  }
  return hub
}

/** One more repository, as owner/name, with what this project's remote has now, or what's `from` somewhere else. Returns its address. */
export function anotherRemote(folder, name, from = git(folder, 'remote', 'get-url', 'origin')) {
  const address = `${newFolder().replaceAll('\\', '/')}/${name}`
  git(folder, 'clone', '-q', '--bare', from, address)
  return address
}

/** Makes this task start a minute earlier, because no lead makes its branch in the same second. */
export const startedEarlier = (id) => updateRun(id, (run) => void (run[run.startedAt ? 'startedAt' : 'createdAt'] -= 60_000))

/** Has Git do something as if it was so many milliseconds ago, because no lead gets its approval in the second it makes its branch. */
export function ago(time, action) {
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - time).toISOString()
  try {
    return action()
  } finally {
    delete process.env.GIT_COMMITTER_DATE
  }
}

/** What's checked out. No branch when it's only a commit. */
export const isOn = (folder) => ({ branch: git(folder, 'branch', '--show-current') || null, head: git(folder, 'rev-parse', 'HEAD') })

/** A project with a first task that has started, and what can happen from there. `hub` is null for one that isn't on GitHub. */
export async function newQueue({ goal = 'pr', task = 'The first thing', folder = newProject(), hub = newHub(folder), orca = fakeOrca(approve), ...rest } = {}) {
  const { id: first } = await startRun({ task, lead: 'claude', reviewers: 1, goal, workspace: folder, ...rest }, { orca })
  const look = (more) => goThrough({ orca, workspaces: [{ path: folder, selector: 'here' }], quietMs: 0, ...more })
  const request = { task: 'The next thing', lead: 'claude', reviewers: ['codex'], goal: 'pr', when: 'finished', from: 'default', merge: false, deleteBranch: false, ultracode: [], workspace: folder }
  const chatOf = (id, letter = 'lead') => orca.chats.get((letter === 'lead' ? loadRun(id).lead : loadRun(id).reviewers.find((reviewer) => reviewer.letter === letter)).sessionId)
  /** The task before, as the panel sees it at that moment. */
  const seen = (before) => ({ after: before.id, version: seenBefore(before).version })
  return {
    folder, hub, orca, first, look, chatOf,
    add: async (more) => (await addTask({ ...request, ...seen(lastIn(folder)), ...more }, { orca })).id,
    change: (id, more) => changeTask(id, { ...request, ...loadRun(id).queue, ...seen(oneBefore(loadRun(id)).previous), ...more }, { orca }),
    /** Why this task still waits after a look. */
    waiting: async (id, more) => {
      await look(more)
      const { status, queue } = loadRun(id)
      assert.equal(status, 'queued', 'it started')
      return queue.waiting
    },
    /** Starts it, or fails with why it waits. */
    started: async (id, more) => {
      await look(more)
      const { status, queue, problem } = loadRun(id)
      assert.equal(status, 'running', queue.waiting ?? problem)
      return loadRun(id)
    },
    /** What the lead of a pull request does up to the approval: its own branch, a commit, a draft and a review. */
    approved: async (id, branch, base = 'main') => {
      await startedEarlier(id)
      ago(30_000, () => git(folder, 'switch', '-qc', branch))
      const head = commit(folder, `${branch}.js`, `export const ${branch} = 1\n`)
      if (hub) {
        ago(30_000, () => git(folder, 'push', '-qu', 'origin', branch))
        hub.open(branch, base)
      }
      assert.match(await review(id, { orca }), /^APPROVED/)
      return head
    },
    /** The same for commits on the branch that's checked out. */
    committed: async (id, file) => {
      const head = commit(folder, file, 'export {}\n')
      if (hub) git(folder, 'push', '-q', 'origin', 'HEAD')
      assert.match(await review(id, { orca }), /^APPROVED/)
      return head
    },
    planned: async (id) => assert.match(await review(id, { orca, plan: write(newFolder(), 'plan.md', '1. Do it.\n') }), /^APPROVED/),
    /** What an agent got when its chat opened. */
    textFor: (id, letter = 'lead') => chatOf(id, letter).prompt
  }
}

/**
 * Why this task waits when `change` happens in the last moment. The queue looks four times: on its own, while nobody
 * else may change anything, right before it switches branches, and when all is ready.
 */
export async function whyInTheEnd({ orca, waiting }, id, change, look = 3) {
  const { agents } = orca
  const { length } = orca.launched
  let looks = 0
  orca.agents = async () => {
    if (++looks === look) await change()
    return agents()
  }
  const why = await waiting(id)
  assert.deepEqual([looks, orca.launched.length], [look, length])
  orca.agents = agents
  return why
}

/** A first task with its pull request ready, and one that waits for it to be merged. */
export async function waitingForMerge(more) {
  const world = await newQueue()
  const second = await world.add({ when: 'merged', ...more })
  const a = await world.approved(world.first, 'a')
  world.hub.set('a', { isDraft: false })
  return { ...world, second, a }
}
