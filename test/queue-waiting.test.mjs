// What keeps a task in the queue waiting, and what the panel says about it.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { commit, git } from './helpers.mjs'
import { isOn, newQueue } from './queue-helpers.mjs'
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
    chatOf(first).state = 'done'
    chatOf(first, 'A').state = 'waiting'
    assert.equal(await waiting(second), '"The first thing" is approved, but the reviewer needs you in its tab.')
    chatOf(first, 'A').state = 'done'
    assert.match(await waiting(second, { quietMs: 60_000 }), /has just been approved, and its lead may still have something to do/)
    await started(second)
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
})
