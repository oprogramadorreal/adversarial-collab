// Waiting for a merge, having it merged, and deleting its branch. Nothing of that happens unless the user chose it.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { git } from './helpers.mjs'
import { isOn, newQueue } from './queue-helpers.mjs'
import { loadRun, updateRun } from '../src/store.mjs'

/** A first task with its pull request ready, and one that waits for it to be merged. */
async function waitingForMerge(more) {
  const world = await newQueue()
  const second = await world.add({ when: 'merged', ...more })
  const a = await world.approved(world.first, 'a')
  world.hub.set('a', { isDraft: false })
  return { ...world, second, a }
}
const asLongAgo = (id) => updateRun(id, ({ queue }) => void (queue.asked.at -= 6 * 60_000))

describe('waiting for a merge', { concurrency: 6 }, () => {
  test('somebody else merges it, in any way, and it starts from there', async () => {
    const { folder, hub, second, a, waiting, started, textFor } = await waitingForMerge()
    assert.equal(await waiting(second), '"The first thing" is finished. This starts when somebody has merged its pull request.')
    assert.equal(await waiting(second), '"The first thing" is finished. This starts when somebody has merged its pull request.')
    hub.merge('a', '--squash')
    await started(second)
    assert.deepEqual(isOn(folder), { branch: null, head: hub.tip('main') })
    assert.match(textFor(second), /It has the work of the task before, which was merged with PR https:\S+\./)
    assert.deepEqual([hub.asked(), hub.tip('a'), git(folder, 'rev-parse', 'a')], [[], a, a], 'nothing was merged or deleted from here')
  })

  test('a merge that nobody approved, or that went somewhere else, does not count', async () => {
    const { folder, hub, second, waiting } = await waitingForMerge()
    hub.set('a', { state: 'CLOSED', headRefOid: hub.tip('a') })
    assert.match(await waiting(second), /was closed without being merged/)
    hub.set('a', { state: 'MERGED', headRefOid: hub.tip('main') })
    assert.match(await waiting(second), /was merged with commits that nobody approved/)

    hub.git('branch', 'release', 'main')
    hub.set('a', { state: 'OPEN', base: 'release', headRefOid: undefined })
    assert.match(await waiting(second), /This starts when somebody has merged its pull request, and that work is in main\. It goes into release for now\./)
    hub.merge('a', '--merge')
    assert.match(await waiting(second), /was merged into release, but main doesn't have it yet/)
    hub.git('update-ref', 'refs/heads/main', hub.tip('release'))
    assert.equal(isOn(folder).branch, 'a')
  })

  test('commits on a branch can wait for the merge of its pull request too', async () => {
    const world = await newQueue({ goal: 'current-branch' })
    const { folder, hub, first, add, waiting, started } = world
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-qu', 'origin', 'feature')
    await updateRun(first, (run) => Object.assign(run.start, { branch: 'feature' }))
    const second = await add({ when: 'merged' })
    await world.committed(first, 'one.js')
    assert.match(await waiting(second), /is finished, but it has no pull request that could be merged/)
    hub.open('feature', 'main')
    assert.match(await waiting(second), /This starts when somebody has merged its pull request/)
    hub.merge('feature', '--merge')
    await started(second)
  })
})

describe('merging it from here', { concurrency: 6 }, () => {
  test('exactly the approved commit, once, the way the repository does it, and the branch stays', async () => {
    const { folder, hub, second, a, started } = await waitingForMerge({ merge: true })
    hub.change({ method: 'SQUASH' })
    await started(second)
    assert.deepEqual(hub.asked(), [['--squash', '--match-head-commit', a]])
    assert.deepEqual([hub.pulls()[0].state, hub.tip('a'), git(folder, 'rev-parse', 'a')], ['MERGED', a, a])
    assert.deepEqual(isOn(folder), { branch: null, head: hub.tip('main') })
  })

  test('its branch is deleted there and here, when that was chosen too', async () => {
    const { folder, hub, second, started } = await waitingForMerge({ merge: true, deleteBranch: true })
    await started(second)
    assert.deepEqual([hub.tip('a'), git(folder, 'for-each-ref', 'refs/heads/a')], [null, ''])
    assert.ok(hub.tip('main'))
  })

  test('deleting without merging waits for somebody else to merge', async () => {
    const { hub, second, a, waiting, started } = await waitingForMerge({ deleteBranch: true })
    await waiting(second)
    assert.deepEqual([hub.asked(), hub.tip('a')], [[], a])
    hub.merge('a', '--merge')
    await started(second)
    assert.deepEqual([hub.asked(), hub.tip('a')], [[], null])
  })

  test('when GitHub refuses, it says why, and does not ask again and again', async () => {
    const { hub, second, waiting, started } = await waitingForMerge({ merge: true })
    hub.change({ refuses: 'X Pull request #1 is not mergeable: the base branch policy prohibits the merge.' })
    assert.equal(await waiting(second), "GitHub didn't merge it. X Pull request #1 is not mergeable: the base branch policy prohibits the merge.")
    await waiting(second)
    assert.equal(hub.asked().length, 1)
    await asLongAgo(second)
    await waiting(second)
    assert.equal(hub.asked().length, 2)
    // Then somebody with more rights does it.
    hub.change({ refuses: '' })
    hub.merge('a', '--merge')
    await started(second)
    assert.equal(hub.asked().length, 2)
  })

  test('nothing is asked of GitHub while it says that it would refuse', async () => {
    const { hub, second, waiting } = await waitingForMerge({ merge: true })
    for (const [mergeStateStatus, why] of [['BLOCKED', /GitHub doesn't allow it yet/], ['DIRTY', /It has conflicts with main/], ['BEHIND', /wants it to have the latest main first/], ['UNKNOWN', /still working out/]]) {
      hub.set('a', { mergeStateStatus })
      assert.match(await waiting(second), why)
    }
    hub.git('branch', 'release', 'main')
    hub.set('a', { mergeStateStatus: 'CLEAN', base: 'release' })
    assert.match(await waiting(second), /goes into release, and not into main, so it isn't merged from here/)
    assert.deepEqual(hub.asked(), [])
  })

  test('a merge queue takes its time', async () => {
    const { hub, second, waiting, started } = await waitingForMerge({ merge: true })
    hub.change({ isQueue: true })
    assert.match(await waiting(second), /GitHub was asked to merge "The first thing", and it hasn't done it yet/)
    hub.change({ isQueue: false })
    hub.merge('a', '--merge')
    await started(second)
    assert.equal(hub.asked().length, 1)
  })

  test('a worker that stopped right after it asked does not ask again', async () => {
    const { hub, second, a, started } = await waitingForMerge({ merge: true })
    await updateRun(second, ({ queue }) => void (queue.asked = { commit: a, at: Date.now() }))
    hub.merge('a', '--merge')
    await started(second)
    assert.deepEqual(hub.asked(), [])
  })

  test('a branch that somebody still needs is not deleted, and the task waits until the user decides', async () => {
    const { folder, hub, second, change, waiting, started } = await waitingForMerge({ merge: true, deleteBranch: true })
    hub.git('branch', 'other', 'a')
    hub.open('other', 'a')
    assert.match(await waiting(second), /a was merged, but it can't be deleted\. Another open pull request needs it: https:\S+\. Delete it yourself, or edit this task to leave it\./)
    hub.set('other', { state: 'CLOSED' })
    const { head } = isOn(folder)
    git(folder, 'commit', '-q', '--allow-empty', '-m', 'Later')
    git(folder, 'push', '-q', 'origin', 'HEAD:refs/heads/a')
    git(folder, 'switch', '-q', '--detach', head)
    assert.match(await waiting(second), /can't be deleted\. It has other commits on origin now\./)
    assert.notEqual(hub.tip('a'), null)
    await change(second, { deleteBranch: false })
    await started(second)
    assert.equal(hub.asked().length, 1)
    assert.notEqual(hub.tip('a'), null)
  })
})
