// Deleting the branch of a merged pull request, which only happens when the user chose it, and never when something could get lost.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, folderWith, git, newFolder, newProject, write } from './helpers.mjs'
import { isOn, newHub, newQueue, startedEarlier, waitingForMerge } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'

describe('deleting its branch', { concurrency: 6 }, () => {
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

  test('in a folder with several repositories, only where the task had a pull request, and one that has to stay keeps the next task waiting', async () => {
    const folder = folderWith({ api: newProject(), site: newProject(), docs: newProject() })
    const inRepo = (name) => join(folder, name)
    const [api, site, docs] = ['api', 'site', 'docs'].map((name) => newHub(inRepo(name)))
    const { orca, first, add, waiting, started } = await newQueue({ folder, hub: null })
    const second = await add({ when: 'merged', deleteBranch: true })
    await startedEarlier(first)
    for (const name of ['api', 'site', 'docs']) {
      git(inRepo(name), 'switch', '-qc', 'a')
      commit(inRepo(name), 'a.js', 'export {}\n')
      git(inRepo(name), 'push', '-qu', 'origin', 'a')
    }
    // What's in docs isn't from the task.
    git(inRepo('docs'), 'switch', '-q', 'main')
    for (const hub of [api, site]) hub.open('a', 'main', { isDraft: false })
    assert.match(await review(first, { orca, repos: ['api', 'site'] }), /^APPROVED/)
    const isHere = (name) => git(inRepo(name), 'for-each-ref', 'refs/heads/a') !== ''

    api.merge('a', '--merge')
    await waiting(second)
    assert.ok(api.tip('a') && isHere('api'), 'nothing is deleted before all of them are merged')
    site.merge('a', '--merge')
    write(inRepo('site'), 'app.js', 'half done')
    assert.match(await waiting(second), /^In site: This needs another branch, and these files have changes that aren't committed: app\.js\./)
    git(inRepo('site'), 'restore', 'app.js')
    site.git('branch', 'other', 'a')
    const theirs = site.open('other', 'a')
    assert.ok((await waiting(second)).startsWith(`In site: a was merged, but it can't be deleted. Another open pull request needs it: ${theirs}.`))
    assert.ok(site.tip('a') && isHere('site'))
    site.set('other', { state: 'CLOSED' })
    await started(second)
    assert.deepEqual([api.tip('a'), isHere('api'), site.tip('a'), isHere('site')], [null, false, null, false])
    assert.ok(docs.tip('a') && isHere('docs'))
    assert.deepEqual([api.asked(), site.asked()], [[], []], 'merging was up to the user')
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
    process.env.GIT_COMMITTER_DATE = new Date(Date.now() - before).toISOString()
    try {
      git(folder, 'switch', '-qc', 'release')
      commit(folder, 'release.js', 'export {}\n')
      git(folder, 'push', '-qu', 'origin', 'release')
    } finally {
      delete process.env.GIT_COMMITTER_DATE
    }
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
    git(folder, 'switch', '-qc', 'work', '--track', 'origin/release')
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
