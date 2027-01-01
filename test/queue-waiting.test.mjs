// What keeps a task in the queue waiting, and what the panel says about it.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { commit, git, newFolder, newProject, write } from './helpers.mjs'
import { anotherRemote, isOn, newHub, newQueue, whyInTheEnd } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun, resume, updateRun } from '../src/store.mjs'

describe('what keeps a task waiting', { concurrency: 6 }, () => {
  test('a task that needs the user, was given up, or is paused', async () => {
    const { orca, first, add, waiting, chatOf } = await newQueue({ goal: 'plan' })
    const second = await add()
    chatOf(first).state = 'blocked'
    assert.equal(await waiting(second), '"The first thing" needs you in one of its tabs.')
    chatOf(first).state = 'done'
    assert.equal(await waiting(second), 'The lead of "The first thing" stopped before an approval. Its tab shows why.')
    chatOf(first).isClosed = true
    assert.match(await waiting(second), /isn't approved yet, and its lead's tab is closed/)
    await updateRun(first, (run) => void (run.sent = [{ mark: 'r1a-ab12', letter: 'A', stopped: true }]))
    assert.match(await waiting(second), /is paused, because a reviewer was stopped\. Let it go on first\./)
    await resume(first, ['r1a-ab12'])
    assert.doesNotMatch(await waiting(second), /paused/)
    assert.equal(orca.launched.length, 2)
  })

  test('an approved task whose agents still work, or that was approved a moment ago', async () => {
    const { first, add, waiting, started, planned, chatOf } = await newQueue({ goal: 'plan' })
    const second = await add()
    await planned(first)
    chatOf(first).state = 'working'
    assert.equal(await waiting(second), '"The first thing" is approved, but the lead is still working.')
    // Orca only lists open tabs, but the chat goes on.
    chatOf(first).isClosed = true
    assert.equal(await waiting(second), '"The first thing" is approved, but the lead is still working.')
    chatOf(first).state = 'done'
    chatOf(first, 'A').state = 'waiting'
    assert.equal(await waiting(second), '"The first thing" is approved, but the reviewer needs you in its tab.')
    chatOf(first, 'A').state = 'done'
    assert.match(await waiting(second, { quietMs: 60_000 }), /has just been approved, and its lead may still have something to do/)
    await started(second)
  })

  test('a chat that nobody can say anything about', async () => {
    const { orca, first, add, waiting, started, planned, chatOf } = await newQueue({ goal: 'plan' })
    const second = await add({ goal: 'plan' })
    await planned(first)
    // Orca has no state when the last thing in there was a /compact, for example.
    Object.assign(chatOf(first), { isClosed: true, state: undefined })
    const unknown = '"The first thing" is approved, but nobody can tell if the lead is still working. If its tab is closed, open that chat again.'
    assert.equal(await waiting(second), unknown)
    // Or its answer got lost when it opened, and nobody knows which one it is.
    const { sessionId } = loadRun(first).lead
    await updateRun(first, (run) => void (run.lead.sessionId = null))
    assert.equal(await waiting(second), unknown)
    assert.equal(orca.launched.length, 2)
    // The stand-in gives the same names in every test.
    const chat = Object.assign(orca.chats.get(sessionId), { id: 'claude-lost', isClosed: false, state: 'working' })
    orca.chats.delete(sessionId)
    orca.chats.set('claude-lost', chat)
    assert.equal(await waiting(second), '"The first thing" is approved, but the lead is still working.')
    assert.equal(loadRun(first).lead.sessionId, 'claude-lost')
    // Or it isn't in Orca at all.
    await updateRun(first, (run) => void (run.lead.sessionId = 'this chat'))
    assert.equal(await waiting(second), unknown)
    await updateRun(first, (run) => void (run.lead.sessionId = 'claude-lost'))
    // One that Orca doesn't have any more can't be working.
    chatOf(first).state = 'done'
    chatOf(first, 'A').isGone = chatOf(first, 'A').isClosed = true
    await started(second)
  })

  test('a task that goes on while the next one gets ready', async () => {
    const world = await newQueue({ goal: 'plan' })
    const { orca, first, add, waiting, started, planned, chatOf } = world
    const second = await add({ goal: 'plan' })
    await planned(first)
    const { status } = loadRun(first)
    const goesOn = async () => {
      chatOf(first).state = 'working'
      await updateRun(first, (run) => void (run.status = 'running'))
    }
    for (const why of [() => waiting(second, { checkNode: goesOn }), () => whyInTheEnd(world, second, goesOn), () => whyInTheEnd(world, second, goesOn, 4)]) {
      assert.equal(await why(), '"The first thing" is still going.')
      assert.equal(orca.launched.length, 2)
      chatOf(first).state = 'done'
      await updateRun(first, (run) => void (run.status = status))
    }
    // Or it was even approved again, with something else.
    for (const look of [3, 4]) assert.equal(await whyInTheEnd(world, second, () => review(first, { orca, plan: write(newFolder(), 'plan.md', `${look}. Something else.\n`) }), look), 'Something about "The first thing" has just changed.')
    await started(second)
  })

  test('something that goes wrong in the last moment', async () => {
    const world = await newQueue()
    const { folder, hub, first, add, started, approved } = world
    const second = await add()
    const head = await approved(first, 'a')
    hub.set('a', { isDraft: false })
    const inTheEnd = (change) => whyInTheEnd(world, second, change)
    assert.match(await inTheEnd(() => hub.set('a', { checks: [{ name: 'build', bucket: 'fail' }] })), /has checks that didn't pass: build/)
    hub.set('a', { checks: [] })
    const later = hub.git('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'Later')
    assert.match(await inTheEnd(() => hub.git('update-ref', 'refs/heads/a', later)), /has other commits than the one that was approved/)
    hub.git('update-ref', 'refs/heads/a', head)
    assert.equal(isOn(folder).branch, 'a', 'and nothing was switched')
    // The default branch counts as well, because that's where this one starts.
    const more = hub.git('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'More')
    assert.equal(await inTheEnd(() => hub.git('update-ref', 'refs/heads/main', more)), 'Something about "The first thing" has just changed.')
    assert.equal(await inTheEnd(() => hub.merge('a', '--merge')), 'Something about "The first thing" has just changed.')
    await started(second)
    assert.equal(isOn(folder).head, hub.tip('main'), 'and then it has that')
  })

  test('commits that nobody approved', async () => {
    const { folder, hub, orca, first, add, waiting, started, approved } = await newQueue()
    const second = await add({ from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    const later = commit(folder, 'late.js', 'export {}\n')
    assert.match(await waiting(second), /a has new commits since the approval of "The first thing", which was for [0-9a-f]{7}\. Ask its lead to run the review again\./)
    git(folder, 'push', '-q', 'origin', 'a')
    git(folder, 'reset', '-q', '--hard', 'HEAD~1')
    assert.match(await waiting(second), /has other commits than the one that was approved/)
    git(folder, 'merge', '-q', '--ff-only', 'origin/a')
    assert.match(await review(first, { orca }), /^APPROVED/)
    await started(second)
    assert.equal(isOn(folder).head, later)
  })

  test('a branch below that moved on, until the review covers it', async () => {
    const { folder, hub, orca, first, add, waiting, started, approved } = await newQueue()
    const second = await add({ task: 'The second thing', from: 'previous' })
    const third = await add({ from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(second)
    await approved(second, 'b', 'a')
    hub.set('b', { isDraft: false })
    git(folder, 'switch', '-q', 'a')
    const moved = commit(folder, 'fix.js', 'export {}\n')
    git(folder, 'push', '-q', 'origin', 'a')
    git(folder, 'switch', '-q', 'b')
    assert.match(await waiting(third), /a has new commits, and "The second thing", which is built on it, doesn't have them\. Ask its lead to bring them in and run the review again\./)
    git(folder, 'merge', '-q', '--no-edit', 'a')
    git(folder, 'push', '-q', 'origin', 'b')
    assert.match(await review(second, { orca }), /^APPROVED/)
    assert.equal(loadRun(second).rounds.at(-1).commits[0].base, moved)
    await started(third)
  })

  test('nobody has to review again when the branch below is merged and gone', async () => {
    const { folder, hub, first, add, started, approved } = await newQueue()
    const second = await add({ task: 'The second thing', from: 'previous' })
    const third = await add({ from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(second)
    const b = await approved(second, 'b', 'a')
    hub.set('b', { isDraft: false })
    // What GitHub does when somebody merges that one and its branch is deleted.
    hub.change({ deletesBranches: true })
    hub.merge('a', '--merge')
    hub.set('b', { base: 'main' })
    await started(third)
    assert.deepEqual(isOn(folder), { branch: 'b', head: b })
  })

  test('another task, or another agent in the same folder', async () => {
    const { folder, orca, first, add, waiting, started, planned, chatOf } = await newQueue({ goal: 'plan' })
    const second = await add()
    await planned(first)
    assert.equal(await waiting(second, { isStarting: () => true }), 'Another task is just starting here.')
    const { first: other } = await newQueue({ goal: 'plan', task: 'Something else', folder, hub: null, orca })
    assert.match(await waiting(second), /"Something else" is still going here, and two at once would change the same files\. If you gave it up, close its lead's tab\./)
    // Also when Orca's answer got lost, and nobody knows yet which chat it is.
    const chat = chatOf(other)
    orca.chats.delete(chat.id)
    orca.chats.set('claude-other', Object.assign(chat, { id: 'claude-other' }))
    await updateRun(other, (run) => void (run.lead.sessionId = null))
    assert.match(await waiting(second), /"Something else" is still going here/)
    chatOf(other).isClosed = true
    orca.chats.set('stranger', { id: 'stranger', agent: 'codex', state: 'working', entries: [], worktreeId: `repo::${folder}`, title: 'Fix the tests' })
    assert.equal(await waiting(second), 'Another agent is working here now: Fix the tests.')
    orca.chats.get('stranger').state = 'done'
    await started(second)
  })

  test('no answer from GitHub is not an answer', async () => {
    const { hub, first, add, waiting, started, approved } = await newQueue()
    const second = await add()
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    hub.change({ trouble: 'error connecting to api.github.com' })
    assert.match(await waiting(second), /error connecting to api\.github\.com/)
    hub.change({ trouble: '' })
    await started(second)
  })

  test('nor for commits on a branch, which can have a pull request with checks', async () => {
    const { folder, hub, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch' })
    const second = await add({ goal: 'plan' })
    await committed(first, 'one.js')
    for (const trouble of ['error connecting to api.github.com', 'To get started with GitHub CLI, please run:  gh auth login']) {
      hub.change({ trouble })
      assert.match(await waiting(second), new RegExp(`Couldn't ask GitHub about the pull request.*${trouble.slice(0, 20)}`))
    }
    // A project somewhere else has none, and only then that's an answer.
    hub.change({ trouble: 'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`' })
    const address = git(folder, 'config', 'remote.origin.url')
    hub.useAddress()
    // It's the same repository, and only the stand-in makes it look like another one.
    await updateRun(first, (run) => void delete run.start.addresses)
    assert.match(await waiting(second), /known GitHub host/)
    git(folder, 'remote', 'set-url', 'origin', address)
    await started(second)
  })

  test('nor is it one that gh cannot see the repository with this branch', async () => {
    const folder = newProject()
    const hub = newHub(folder)
    hub.useAddress()
    const { first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch', folder, hub })
    const second = await add({ goal: 'plan' })
    await committed(first, 'one.js')
    git(folder, 'remote', 'add', 'gone', 'https://github.com/not/there.git')
    hub.open('main', 'release', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    hub.change({ isHidden: true, chosen: 'up/stream' })
    assert.match(await waiting(second), /Couldn't ask GitHub about the pull request\..*Could not resolve to a Repository/)
    hub.change({ isHidden: false })
    assert.match(await waiting(second), /is in https:\/\/github\.com\/up\/stream, and no remote here has that\./)
    git(folder, 'remote', 'add', 'upstream', anotherRemote(folder, 'up/stream'))
    await started(second)
  })

  test('a closed pull request does not matter for commits on a branch, but another open one does', async () => {
    const { folder, hub, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch' })
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-qu', 'origin', 'feature')
    await updateRun(first, (run) => void (run.start.branch = 'feature'))
    hub.open('feature', 'main')
    const second = await add({ goal: 'plan' })
    const head = await committed(first, 'one.js')
    hub.set('feature', { state: 'CLOSED', headRefOid: head })
    hub.open('feature', 'main', { checks: [{ name: 'build', bucket: 'fail' }] })
    assert.match(await waiting(second), /^Another pull request of "The first thing", https:\S+, has checks that didn't pass: build\.$/)
    hub.set('feature', { checks: [{ name: 'build', bucket: 'pass' }] })
    await started(second)
  })

  test('it finds pull requests wherever they go, and not only where gh looks', async () => {
    const { folder, hub, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch' })
    const reviewed = hub.open('main', 'release', { checks: [{ name: 'build', bucket: 'fail' }] })
    const second = await add({ goal: 'plan' })
    await committed(first, 'one.js')
    assert.equal(loadRun(first).pullRequests[''], reviewed)
    // Somebody tells gh to look somewhere else. Then the folder still knows the other repository, and the review its link.
    const theirs = hub.open('main', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7', checks: [{ name: 'lint', bucket: 'fail' }] })
    hub.change({ chosen: 'up/stream' })
    assert.equal(await waiting(second), 'The pull request of "The first thing" has checks that didn\'t pass: build.')
    hub.change({ chosen: null })
    hub.set(reviewed, { checks: [] })
    git(folder, 'remote', 'add', 'gone', 'https://github.com/not/there.git')
    for (const address of ['https://github.com/up/stream.git', 'git@github.com:Up/Stream.git', 'ssh://git@ssh.github.com:443/up/stream']) {
      git(folder, 'remote', 'add', 'upstream', address)
      assert.equal(await waiting(second), `Another pull request of "The first thing", ${theirs}, has checks that didn't pass: lint.`, address)
      git(folder, 'remote', 'remove', 'upstream')
    }
    // A server that gh isn't signed in to is never asked.
    git(folder, 'remote', 'add', 'upstream', 'https://git.example.com/up/stream.git')
    await started(second)
  })

  test("the same on a company's own server", async () => {
    const folder = newProject()
    const hub = newHub(folder)
    hub.useServer('github.example.com')
    const { first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch', folder, hub })
    const second = await add({ goal: 'plan' })
    await committed(first, 'one.js')
    git(folder, 'remote', 'add', 'upstream', 'https://github.example.com/up/stream.git')
    const theirs = hub.open('main', 'main', { into: 'up/stream', url: 'https://github.example.com/up/stream/pull/7', checks: [{ name: 'lint', bucket: 'fail' }] })
    // Also when it's the only one, and gh looks in the project itself.
    assert.equal(await waiting(second), `The pull request of "The first thing" has checks that didn't pass: lint.`)
    const own = hub.open('main', 'release')
    hub.git('branch', 'release', 'main')
    assert.ok((await waiting(second)).includes("has checks that didn't pass: lint."))
    hub.set(theirs, { checks: [] })
    hub.set(own, { checks: [{ name: 'build', bucket: 'pending' }] })
    assert.ok((await waiting(second)).includes("has checks that aren't done: build."))
    hub.set(own, { checks: [] })
    git(folder, 'config', `url.${anotherRemote(folder, 'up/stream')}.insteadOf`, 'https://github.example.com/up/stream.git')
    await started(second)
  })

  test('with more than one, the checks of all of them count', async () => {
    const { folder, hub, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch' })
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-qu', 'origin', 'feature')
    await updateRun(first, (run) => void (run.start.branch = 'feature'))
    hub.git('branch', 'release', 'main')
    const reviewed = hub.open('feature', 'main', { checks: [{ name: 'build', bucket: 'fail' }] })
    const second = await add({ goal: 'plan', from: 'previous' })
    await committed(first, 'one.js')
    const other = hub.open('feature', 'release', { checks: [{ name: 'build', bucket: 'pass' }] })
    assert.equal(await waiting(second), 'The pull request of "The first thing" has checks that didn\'t pass: build.')
    hub.set(reviewed, { checks: [] })
    hub.set(other, { checks: [{ name: 'lint', bucket: 'pending' }] })
    assert.equal(await waiting(second), `Another pull request of "The first thing", ${other}, has checks that aren't done: lint.`)
    hub.set(other, { checks: [] })
    await started(second)
    assert.equal(loadRun(second).about.pullRequest, reviewed, 'and the reviewed one is still the one')
  })

  test('one that took the place of a closed one, and one that was merged in spite of its checks', async () => {
    const { hub, orca, first, add, waiting, started, approved } = await newQueue()
    const second = await add()
    const head = await approved(first, 'a')
    hub.set('a', { state: 'CLOSED', headRefOid: head })
    const closed = /was closed without being merged\. If another one took its place, ask its lead to run the review again\./
    assert.match(await waiting(second), closed)
    hub.open('a', 'main', { isDraft: false, checks: [{ name: 'build', bucket: 'fail' }] })
    assert.match(await waiting(second), closed)
    // The commit is still the approved one, so nobody has to look at it again.
    const { length } = orca.sent
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.equal(orca.sent.length, length)
    assert.match(await waiting(second), /has checks that didn't pass: build/)
    hub.merge('a', '--merge')
    assert.match(await waiting(second), /has checks that didn't pass: build/)
    hub.set('a', { checks: [{ name: 'build', bucket: 'pass' }] })
    await started(second)
  })

  test('a local branch that is gone is no result, unless its work is in the default one', async () => {
    const { folder, first, add, waiting, started, approved } = await newQueue({ folder: newProject({ remote: false }), hub: null })
    const second = await add()
    const head = await approved(first, 'a')
    git(folder, 'switch', '-q', 'main')
    git(folder, 'branch', '-qD', 'a')
    assert.equal(await waiting(second), 'The branch of "The first thing", a, is gone, and its work isn\'t in main either.')
    git(folder, 'merge', '-q', '--ff-only', head)
    await started(second)
  })
})
