// Deleting the branch of a merged pull request, which only happens when the user chose it, and never when something could get lost.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { git, newFolder } from './helpers.mjs'
import { isOn, waitingForMerge } from './queue-helpers.mjs'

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
