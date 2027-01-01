// Deleting the branch of a merged pull request, which only happens when the user chose it, and never when something could get lost.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, git, newFolder, newProject } from './helpers.mjs'
import { ago, isOn, newHub, newQueue, startedEarlier, waitingForMerge, whyInTheEnd } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { updateRun } from '../src/store.mjs'

describe('deleting its branch', { concurrency: 6 }, () => {
  test('its branch is deleted there and here, when that was chosen too', async () => {
    const { folder, hub, second, started } = await waitingForMerge({ merge: true, deleteBranch: true })
    await started(second)
    assert.deepEqual([hub.tip('a'), git(folder, 'for-each-ref', 'refs/heads/a')], [null, ''])
    assert.ok(hub.tip('main'))
    const calls = hub.calls()
    assert.match(calls[calls.findIndex((call) => call.startsWith('api graphql')) - 1], /activity_type=branch_creation/, 'nothing comes between the last look and the deletion')
  })

  test('deleting without merging waits for somebody else to merge', async () => {
    const { hub, second, a, waiting, started } = await waitingForMerge({ deleteBranch: true })
    await waiting(second)
    assert.deepEqual([hub.asked(), hub.tip('a')], [[], a])
    hub.merge('a', '--merge')
    await started(second)
    assert.deepEqual([hub.asked(), hub.tip('a')], [[], null])
  })

  test('a branch that somebody still needs is not deleted, and the task waits until the user decides', async () => {
    const { folder, hub, second, change, waiting, started } = await waitingForMerge({ merge: true, deleteBranch: true })
    hub.git('branch', 'other', 'a')
    hub.open('other', 'a')
    assert.match(await waiting(second), /a was merged, but it can't be deleted\. Another open pull request needs it: https:\S+\. Delete it yourself, or edit this task to leave it\./)
    hub.set('other', { state: 'CLOSED' })
    // The branch of a fork can also have one that goes into the original project.
    git(folder, 'remote', 'add', 'upstream', 'git@github.com:up/stream.git')
    const theirs = hub.open('a', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    assert.ok((await waiting(second)).includes(`can't be deleted. Another open pull request needs it: ${theirs}.`))
    hub.set(theirs, { state: 'CLOSED' })
    const { head } = isOn(folder)
    git(folder, 'commit', '-q', '--allow-empty', '-m', 'Later')
    git(folder, 'push', '-q', 'origin', 'HEAD:refs/heads/a')
    git(folder, 'switch', '-q', '--detach', head)
    assert.match(await waiting(second), /can't be deleted\. It has other commits on GitHub now\./)
    assert.notEqual(hub.tip('a'), null)
    await change(second, { deleteBranch: false })
    await started(second)
    assert.equal(hub.asked().length, 1)
    assert.notEqual(hub.tip('a'), null)
  })

  test("the same on a company's own server", async () => {
    const world = await newQueue()
    const { folder, hub, first, add, approved, waiting, started } = world
    const address = hub.useServer('github.example.com')
    const second = await add({ when: 'merged', deleteBranch: true })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    git(folder, 'remote', 'add', 'upstream', 'https://github.example.com/up/stream.git')
    const [own] = hub.pulls()
    assert.ok(own.url.startsWith(address.replace(/\.git$/, '')))
    const theirs = hub.open('a', 'main', { into: 'up/stream', url: 'https://github.example.com/up/stream/pull/7' })
    hub.merge(own.url, '--merge')
    assert.ok((await waiting(second)).includes(`can't be deleted. Another open pull request needs it: ${theirs}.`))
    assert.notEqual(hub.tip('a'), null)
    hub.set(theirs, { state: 'CLOSED' })
    await started(second)
    assert.equal(hub.tip('a'), null)
  })

  /** A branch that was there `before` the task, which is on it in the end, with a task after it that merges and deletes. */
  async function withOldBranch({ before = 3_600_000, startsOn = 'main' } = {}) {
    const folder = newProject()
    const hub = newHub(folder)
    ago(before, () => {
      git(folder, 'switch', '-qc', 'release')
      commit(folder, 'release.js', 'export {}\n')
      git(folder, 'push', '-qu', 'origin', 'release')
    })
    git(folder, 'switch', '-q', startsOn)
    const world = await newQueue({ folder, hub })
    git(folder, 'switch', '-q', 'release')
    const second = await world.add({ when: 'merged', merge: true, deleteBranch: true })
    hub.open('release', 'main', { isDraft: false })
    const isLeft = async (branch) => {
      assert.equal(await world.waiting(second), `release was merged, but it can't be deleted. It was there before that task, or nobody knows when it was made. Delete it yourself, or edit this task to leave it.`)
      assert.ok(git(folder, 'rev-parse', branch))
      await world.change(second, { deleteBranch: false })
      await world.started(second)
      assert.ok(git(folder, 'rev-parse', branch))
    }
    return { ...world, second, isLeft }
  }

  test('a branch that was there before the task is not its own', async () => {
    const { hub, orca, first, isLeft } = await withOldBranch()
    assert.match(await review(first, { orca }), /^APPROVED/)
    await isLeft('release')
    assert.ok(hub.tip('release'))
  })

  test('also when somebody made it right before, or the task started on it and the clock was wrong', async () => {
    for (const how of [{ before: 0 }, { before: -3_600_000, startsOn: 'release' }]) {
      const { hub, orca, first, isLeft } = await withOldBranch(how)
      assert.match(await review(first, { orca }), /^APPROVED/)
      await isLeft('release')
      assert.ok(hub.tip('release'))
    }
  })

  test('nor is it when GitHub deleted it after the merge, and only the one here is left', async () => {
    const { hub, orca, first, isLeft } = await withOldBranch()
    hub.change({ deletesBranches: true })
    assert.match(await review(first, { orca }), /^APPROVED/)
    await isLeft('release')
    assert.equal(hub.tip('release'), null)
  })

  test('nor is the one on GitHub when only the one here is new', async () => {
    const { folder, hub, orca, first, isLeft } = await withOldBranch()
    await startedEarlier(first)
    ago(30_000, () => git(folder, 'switch', '-qc', 'work', '--track', 'origin/release'))
    commit(folder, 'more.js', 'export {}\n')
    git(folder, 'push', '-q', 'origin', 'HEAD:release')
    assert.match(await review(first, { orca }), /^APPROVED/)
    await isLeft('work')
    assert.ok(hub.tip('release'))
  })

  test('without a word from GitHub about when it was made, it stays', async () => {
    const { hub, second, a, waiting } = await waitingForMerge({ merge: true, deleteBranch: true })
    hub.change({ isForgetful: true })
    assert.match(await waiting(second), /a was merged, but it can't be deleted\. It was there before that task, or nobody knows when it was made\./)
    assert.equal(hub.tip('a'), a)
  })

  const BROUGHT_BACK = "a was merged, but it can't be deleted. Somebody seems to have made it again after that task was approved. Delete it yourself, or edit this task to leave it."

  test('one that somebody brought back is not deleted a second time, when the start had to wait after the first', async () => {
    const world = await waitingForMerge({ deleteBranch: true })
    const { folder, hub, first, second, a, chatOf, waiting, started } = world
    hub.merge('a', '--merge')
    git(folder, 'branch', '-c', 'a', 'backup')
    assert.match(await whyInTheEnd(world, second, () => void (chatOf(first).state = 'working'), 4), /"The first thing"/)
    chatOf(first).state = 'done'
    const isLeft = () => [hub.tip('a'), git(folder, 'for-each-ref', '--format=%(objectname)', 'refs/heads/a')]
    assert.deepEqual(isLeft(), [null, ''])
    // As if Orca had stopped the worker before it could save that.
    await updateRun(second, (run) => void delete run.queue.isDeleted)
    hub.git('branch', 'a', a)
    assert.equal(await waiting(second), BROUGHT_BACK)
    assert.deepEqual(isLeft(), [a, ''])
    // A copy comes with the log of the old one.
    hub.git('branch', '-D', 'a')
    git(folder, 'branch', '-c', 'backup', 'a')
    assert.equal(await waiting(second), BROUGHT_BACK)
    assert.deepEqual(isLeft(), [null, a])
    hub.git('branch', 'a', a)
    await updateRun(second, (run) => void (run.queue.isDeleted = true))
    await started(second)
    assert.deepEqual(isLeft(), [a, a])
  })

  test('nor one that comes back here while GitHub deletes it there', async () => {
    const { folder, hub, second, a, waiting } = await waitingForMerge({ deleteBranch: true })
    git(folder, 'switch', '-q', '--detach')
    git(folder, 'branch', '-qD', 'a')
    hub.merge('a', '--merge')
    hub.change({ madeMeanwhile: 'a' })
    assert.equal(await waiting(second), BROUGHT_BACK)
    assert.deepEqual([hub.tip('a'), git(folder, 'rev-parse', 'a')], [null, a])
  })

  test('nor when nobody can tell if it came back before or after the approval, because GitHub took so long to answer', async () => {
    const { hub, second, a, waiting } = await waitingForMerge({ deleteBranch: true })
    hub.merge('a', '--merge')
    hub.git('branch', '-D', 'a')
    hub.git('branch', 'a', a)
    hub.change({ slowBy: 10_000 })
    assert.equal(await waiting(second), BROUGHT_BACK)
    assert.equal(hub.tip('a'), a)
  })

  test('another name that it got during the task makes no difference', async () => {
    const { folder, hub, orca, first, add, started } = await newQueue()
    const second = await add({ when: 'merged', deleteBranch: true })
    await startedEarlier(first)
    ago(30_000, () => git(folder, 'switch', '-qc', 'draft'))
    commit(folder, 'a.js', 'export {}\n')
    ago(20_000, () => {
      git(folder, 'branch', '-m', 'a')
      git(folder, 'push', '-qu', 'origin', 'a')
    })
    hub.open('a', 'main', { isDraft: false })
    assert.match(await review(first, { orca }), /^APPROVED/)
    hub.merge('a', '--merge')
    await started(second)
    assert.deepEqual([hub.tip('a'), git(folder, 'for-each-ref', 'refs/heads/a')], [null, ''])
  })

  test('without a word about when the task was approved, it stays too', async () => {
    const { hub, first, second, a, waiting } = await waitingForMerge({ merge: true, deleteBranch: true })
    await updateRun(first, (run) => void delete run.rounds[0].approvedAt)
    assert.match(await waiting(second), /a was merged, but it can't be deleted\. It was there before that task, or nobody knows when it was made\./)
    assert.equal(hub.tip('a'), a)
  })

  test('the clocks of GitHub and of this computer can be different', async () => {
    const world = await waitingForMerge({ merge: true, deleteBranch: true })
    world.hub.change({ clock: -7_200_000 })
    await world.started(world.second)
    assert.equal(world.hub.tip('a'), null)
  })

  test('commits that come in the last moment are never lost', async () => {
    const { folder, hub, second, a, waiting } = await waitingForMerge({ merge: true, deleteBranch: true })
    const later = hub.git('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', `${a}^{tree}`, '-p', a, '-m', 'Later')
    hub.change({ pushedMeanwhile: later })
    assert.match(await waiting(second), /a was merged, but it can't be deleted\. .*not at the expected commit/)
    assert.deepEqual([hub.tip('a'), git(folder, 'rev-parse', 'a')], [later, a])
  })

  test('only the repository of the pull request loses its branch, wherever a push would go', async () => {
    const { folder, hub, second, a, started } = await waitingForMerge({ merge: true, deleteBranch: true })
    const elsewhere = join(newFolder(), 'other.git')
    git(folder, 'clone', '-q', '--bare', '.', elsewhere)
    git(folder, 'remote', 'set-url', '--push', 'origin', elsewhere)
    await started(second)
    assert.deepEqual([hub.tip('a'), git(elsewhere, 'rev-parse', 'a')], [null, a])
  })
})
