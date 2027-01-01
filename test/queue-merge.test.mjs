// Waiting for a merge, and having it merged. Nothing of that happens unless the user chose it.
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { approve, block, commit, git, newProject, write } from './helpers.mjs'
import { ago, anotherRemote, isOn, newHub, newQueue, startedEarlier, waitingForMerge, whyInTheEnd } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun, runFolder, updateRun } from '../src/store.mjs'
import { viewOf } from '../src/view.mjs'

/** A project on a branch that's on GitHub already. */
function onFeature() {
  const folder = newProject()
  const hub = newHub(folder)
  git(folder, 'switch', '-qc', 'feature')
  git(folder, 'push', '-qu', 'origin', 'feature')
  return { folder, hub }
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

  test('nothing is merged when another review ends in the last moment', async () => {
    const world = await waitingForMerge({ merge: true })
    const { hub, orca, first, second, started } = world
    const { answer } = orca
    const again = async () => {
      orca.answer = block
      assert.match(await review(first, { orca, note: 'I found something else.' }), /^BLOCKED/)
      orca.answer = answer
    }
    const isBack = async () => {
      assert.deepEqual([hub.asked(), hub.pulls().map(({ state }) => state)], [[], ['OPEN']])
      assert.match(await review(first, { orca, note: 'It was nothing.' }), /^APPROVED/)
    }
    for (const look of [2, 3]) {
      assert.match(await whyInTheEnd(world, second, again, look), /^The lead of "The first thing" stopped before an approval/)
      await isBack()
    }
    // Later than that, while GitHub is being asked. A chat is only read then when its tab is closed.
    world.chatOf(first, 'A').isClosed = true
    const { read } = orca
    let looks = 0
    orca.read = async (id, limit) => {
      if (limit === 1 && ++looks === 3) {
        orca.read = read
        await again()
      }
      return read(id, limit)
    }
    assert.equal(await world.waiting(second), 'Something about "The first thing" has just changed.')
    await isBack()
    await started(second)
    assert.equal(hub.asked().length, 1)
  })

  test('nor when a check fails in the last moment', async () => {
    const world = await waitingForMerge({ merge: true })
    const { hub, second, started } = world
    assert.equal(await whyInTheEnd(world, second, () => hub.set('a', { checks: [{ name: 'build', bucket: 'fail' }], mergeStateStatus: 'UNSTABLE' })), 'The pull request of "The first thing" has checks that didn\'t pass: build.')
    assert.deepEqual([hub.asked(), hub.pulls()[0].state], [[], 'OPEN'])
    hub.set('a', { checks: [{ name: 'build', bucket: 'pass' }], mergeStateStatus: 'CLEAN' })
    await started(second)
  })

  test('nor with anything that was not reviewed, because its base changed in the last moment', async () => {
    const folder = newProject()
    const hub = newHub(folder)
    const old = hub.tip('main')
    const newer = commit(folder, 'other.js', 'export {}\n')
    git(folder, 'push', '-q', 'origin', 'main')
    const world = await newQueue({ folder, hub })
    const second = await world.add({ when: 'merged', merge: true })
    await world.approved(world.first, 'a')
    hub.set('a', { isDraft: false })
    assert.match(await whyInTheEnd(world, second, () => hub.git('update-ref', 'refs/heads/main', old)), /^The pull request of "The first thing" is compared with something else since the approval/)
    assert.deepEqual([hub.asked(), hub.tip('main')], [[], old])
    hub.git('update-ref', 'refs/heads/main', newer)
    await world.started(second)
  })

  for (const look of [1, 2, 3]) {
    test(`nor when its pull request is another one by then, at look ${look}`, async () => {
      const world = await waitingForMerge({ merge: true })
      const { hub, orca, first, second, a } = world
      const [{ url }] = hub.pulls()
      const why = await whyInTheEnd(world, second, async () => {
        hub.set(url, { state: 'CLOSED', headRefOid: a })
        hub.open('a', 'main', { isDraft: false })
        assert.match(await review(first, { orca }), /^APPROVED/)
      }, look)
      const again = `"The first thing" isn't in the same pull request any more, but in ${hub.pulls()[1].url}, and this one merges it. Edit this task to choose again.`
      assert.deepEqual([why, await world.waiting(second)], [again, again])
      assert.deepEqual(hub.asked(), [])
    })
  }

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

  test('the default branch is the one that GitHub has now', async () => {
    const { folder, hub, second, waiting, started } = await waitingForMerge({ merge: true })
    hub.git('branch', 'trunk', 'main')
    hub.git('symbolic-ref', 'HEAD', 'refs/heads/trunk')
    assert.equal(git(folder, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/main', 'this folder does not know that yet')
    assert.match(await waiting(second), /goes into main, and not into trunk, so it isn't merged from here/)
    assert.deepEqual(hub.asked(), [])
    hub.set('a', { base: 'trunk' })
    // For the review it's another change now, but here only the merge counts.
    await started(second)
    assert.equal(isOn(folder).head, hub.tip('trunk'))
  })

  test('in a stack it counts once the work is in the default branch, also when it was squashed on the way', async () => {
    const { folder, hub, first, add, waiting, started, approved } = await newQueue()
    const second = await add({ from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(second)
    await approved(second, 'b', 'a')
    hub.set('b', { isDraft: false })
    const third = await add({ when: 'merged', deleteBranch: true })
    const old = hub.tip('main')
    hub.merge('b', '--squash')
    assert.match(await waiting(third), /was merged into a, but main doesn't have it yet/)
    hub.merge('a', '--squash')
    // Somebody takes it out of the default branch again.
    const merged = hub.tip('main')
    hub.git('update-ref', 'refs/heads/main', old)
    assert.match(await waiting(third), /was merged into a, but main doesn't have it yet/)
    assert.ok(hub.tip('b'), 'and what is not in there is not deleted')
    hub.git('update-ref', 'refs/heads/main', merged)
    await started(third)
    assert.equal(isOn(folder).head, hub.tip('main'))
  })

  test('a merge that was taken out again does not count, and its branch stays', async () => {
    const { folder, hub, second, a, waiting, started } = await waitingForMerge({ deleteBranch: true })
    const old = hub.tip('main')
    hub.merge('a', '--squash')
    const merged = hub.tip('main')
    hub.git('update-ref', 'refs/heads/main', old)
    assert.equal(await waiting(second), '"The first thing" was merged into main, but main doesn\'t have it any more.')
    assert.deepEqual([hub.tip('a'), isOn(folder).branch], [a, 'a'])
    hub.git('update-ref', 'refs/heads/main', merged)
    await started(second)
  })

  test('a merge that is taken out in the last moment does not count either', async () => {
    const world = await waitingForMerge({ deleteBranch: true })
    const { folder, hub, second, a, started } = world
    const old = hub.tip('main')
    hub.merge('a', '--squash')
    const merged = hub.tip('main')
    assert.equal(await whyInTheEnd(world, second, () => hub.git('update-ref', 'refs/heads/main', old)), '"The first thing" was merged into main, but main doesn\'t have it any more.')
    assert.deepEqual([isOn(folder), hub.tip('a'), git(folder, 'rev-parse', 'a')], [{ branch: 'a', head: a }, a, a])
    hub.git('update-ref', 'refs/heads/main', merged)
    await started(second)
    assert.equal(hub.tip('a'), null)
  })

  test('when the reviewed pull request is closed, no other one is merged', async () => {
    const { folder, hub, orca, first, add, change, waiting, started } = await newQueue()
    const second = await add({ when: 'merged', merge: true })
    hub.git('branch', 'release', 'main')
    git(folder, 'switch', '-qc', 'a')
    commit(folder, 'a.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'a')
    hub.open('a', 'main', { isDraft: false })
    const own = hub.pulls()[0].url
    const reviewed = hub.open('a', 'release', { isDraft: false })
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.match(await waiting(second), /goes into release, and not into main/)
    hub.set(reviewed, { state: 'CLOSED', headRefOid: hub.tip('a') })
    assert.match(await waiting(second), /was closed without being merged\. If another one took its place, ask its lead to run the review again\./)
    await review(first, { orca })
    assert.equal(await waiting(second), `"The first thing" isn't in the same pull request any more, but in ${own}, and this one merges it. Edit this task to choose again.`)
    assert.deepEqual(hub.asked(), [])
    await change(second, {})
    await started(second)
    assert.deepEqual(hub.pulls().map(({ state }) => state), ['MERGED', 'CLOSED'])
  })

  test('the same for commits on a branch', async () => {
    const { hub, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    hub.git('branch', 'release', 'main')
    hub.open('feature', 'main')
    const reviewed = hub.open('feature', 'release')
    const second = await add({ when: 'merged', merge: true })
    const head = await committed(first, 'one.js')
    hub.set(reviewed, { state: 'CLOSED', headRefOid: head })
    assert.equal(await waiting(second), '"The first thing" is finished, but its pull request was closed without being merged. If another one took its place, ask its lead to run the review again.')
    assert.deepEqual(hub.asked(), [])
    hub.set(reviewed, { state: 'OPEN', headRefOid: undefined, base: 'main' })
    await started(second)
  })

  test('after a merge into a project that is no remote here, it says which one to add', async () => {
    const { folder, hub, orca, first, add, waiting, started } = await newQueue()
    const second = await add({ when: 'merged' })
    git(folder, 'switch', '-qc', 'a')
    const head = commit(folder, 'a.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'a')
    const upstream = anotherRemote(folder, 'up/stream')
    const link = hub.open('a', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7', isDraft: false })
    hub.change({ chosen: 'up/stream' })
    assert.match(await review(first, { orca }), /^APPROVED/)
    git(upstream, 'update-ref', 'refs/heads/main', head)
    hub.set(link, { state: 'MERGED', headRefOid: head, mergeCommit: { oid: head } })
    assert.equal(await waiting(second), 'The last pull request before this task is in https://github.com/up/stream, and no remote here has that. Add it, so that its default branch can be checked: git remote add upstream https://github.com/up/stream')
    assert.equal(isOn(folder).branch, 'a')
    // Under its old name it's still the same one.
    hub.change({ renamed: { 'old/stream': 'up/stream' } })
    git(folder, 'config', `url.${upstream}.insteadOf`, 'https://github.com/old/stream.git')
    git(folder, 'remote', 'add', 'upstream', 'https://github.com/old/stream.git')
    await started(second)
    assert.deepEqual(isOn(folder), { branch: null, head })
  })

  /** A second task on a branch with a pull request into another project, and a third one that merges it. Then somebody opens one in the fork too, and that's what gh finds from now on. */
  async function withTwo() {
    const { folder, hub } = onFeature()
    const theirs = hub.open('feature', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    hub.change({ chosen: 'up/stream' })
    const world = await newQueue({ goal: 'current-branch', folder, hub })
    const second = await world.add({ task: 'Two', goal: 'current-branch', from: 'previous' })
    const third = await world.add({ task: 'Three', when: 'merged', merge: true })
    await world.committed(world.first, 'one.js')
    await world.started(second)
    const own = hub.open('feature', 'main')
    hub.change({ chosen: null })
    return { ...world, second, third, theirs, own }
  }

  test('another pull request of the same branch never takes the place of the one that is known', async () => {
    const { hub, first, second, third, theirs, own, look, waiting, committed } = await withTwo()
    await committed(second, 'two.js')
    assert.deepEqual([loadRun(first).pullRequests, loadRun(second).pullRequests], [{ '': theirs }, { '': theirs }])
    assert.equal(await waiting(third), `"Two" has an open pull request in another project too, ${own}. Nobody said which one to merge. Merge the right one yourself, or close the other one.`)
    assert.deepEqual(hub.asked(), [])
    hub.set(own, { state: 'CLOSED', headRefOid: hub.tip('feature') })
    await look()
    assert.deepEqual(hub.pulls().map(({ url, state }) => [url, state]), [[theirs, 'MERGED'], [own, 'CLOSED']])
    assert.equal(loadRun(third).status, 'queued')
  })

  test('nor after that one was merged, also when the lead asks for the review again', async () => {
    const { folder, hub, orca, second, third, theirs, own, committed, started } = await withTwo()
    await committed(second, 'two.js')
    hub.merge(theirs, '--merge')
    assert.match(await review(second, { orca }), /^APPROVED/)
    assert.deepEqual([loadRun(second).status, loadRun(second).pullRequests], ['approved', { '': theirs }])
    git(folder, 'remote', 'add', 'upstream', anotherRemote(folder, 'up/stream'))
    await started(third)
    assert.deepEqual([hub.asked(), hub.pulls().map(({ url, state }) => [url, state])], [[], [[theirs, 'MERGED'], [own, 'OPEN']]])
  })

  const NOT_KNOWN = '"The first thing" had no pull request yet when it was approved, so none is merged from here. Merge the right one yourself, or edit this task.'
  const cameLater = (link) => `"The first thing" only got a pull request after it was approved, ${link}, and this one merges it. Edit this task to choose again.`

  test('a pull request that came after the approval is only merged when the user says so again', async () => {
    const { hub, orca, first, add, change, waiting, started, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    await committed(first, 'one.js')
    const one = hub.open('feature', 'main', { checks: [{ name: 'build', bucket: 'pending' }] })
    assert.match(await waiting(second), /has checks that aren't done: build\./)
    hub.set(one, { checks: [] })
    assert.equal(await waiting(second), NOT_KNOWN)
    hub.set(one, { state: 'CLOSED', headRefOid: hub.tip('feature') })
    const other = hub.open('feature', 'main')
    assert.equal(await waiting(second), NOT_KNOWN)
    assert.deepEqual([hub.asked(), loadRun(first).pullRequests], [[], { '': null }])
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.equal(await waiting(second), cameLater(loadRun(first).pullRequests['']))
    assert.deepEqual(hub.asked(), [])
    await change(second, { task: 'Two', goal: 'plan' })
    await started(second)
    assert.deepEqual([hub.asked().length, hub.pulls().map(({ url, state }) => [url, state])], [1, [[one, 'CLOSED'], [other, 'MERGED']]])
  })

  test('the same after an approval from before the plugin kept that it had none', async () => {
    const { hub, orca, first, add, waiting, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    await committed(first, 'one.js')
    await updateRun(first, (run) => void delete run.pullRequests)
    const one = hub.open('feature', 'main')
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.equal(await waiting(second), cameLater(one))
    assert.deepEqual(hub.asked(), [])
  })

  test('one that came during the review is just the one of that task', async () => {
    const { folder, hub, orca, first, add, started } = await newQueue()
    const second = await add({ when: 'merged', merge: true })
    git(folder, 'switch', '-qc', 'a')
    commit(folder, 'a.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'a')
    orca.answer = block
    assert.match(await review(first, { orca }), /^BLOCKED/)
    assert.deepEqual(loadRun(first).pullRequests, { '': null })
    orca.answer = approve
    hub.open('a', 'main', { isDraft: false })
    commit(folder, 'b.js', 'export {}\n')
    git(folder, 'push', '-q')
    assert.match(await review(first, { orca }), /^APPROVED/)
    await started(second)
    assert.equal(hub.asked().length, 1)
  })

  test('nor when that one was merged before anybody looked', async () => {
    const { hub, first, add, started, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    await committed(first, 'one.js')
    const one = hub.open('feature', 'main')
    hub.merge(one, '--squash')
    const other = hub.open('feature', 'main')
    await started(second)
    assert.deepEqual([hub.asked(), hub.pulls().map(({ url, state }) => [url, state])], [[], [[one, 'MERGED'], [other, 'OPEN']]])
  })

  test('nor when the lead asks for the review again before anybody looked', async () => {
    const { hub, orca, first, add, change, waiting, started, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    await committed(first, 'one.js')
    const one = hub.open('feature', 'main')
    hub.merge(one, '--squash')
    const other = hub.open('feature', 'main')
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.deepEqual(loadRun(first).pullRequests, { '': other })
    assert.equal(await waiting(second), cameLater(loadRun(first).pullRequests['']))
    await change(second, { task: 'Two', goal: 'plan' })
    // What counts for the one that was merged doesn't change, only because there's another one.
    hub.set(one, { checks: [{ name: 'build', bucket: 'fail' }] })
    assert.equal(await waiting(second), `Another pull request of "The first thing", ${one}, has checks that didn't pass: build.`)
    hub.set(one, { checks: [] })
    await started(second)
    assert.deepEqual([hub.asked(), hub.pulls().map(({ url, state }) => [url, state])], [[], [[one, 'MERGED'], [other, 'OPEN']]])
  })

  test('nor when a pull request was approved before it was opened', async () => {
    const { folder, hub, orca, first, add, change, waiting, started } = await newQueue()
    const second = await add({ when: 'merged', merge: true })
    git(folder, 'switch', '-qc', 'a')
    commit(folder, 'a.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'a')
    assert.match(await review(first, { orca }), /^APPROVED/)
    const one = hub.open('a', 'main', { isDraft: false })
    hub.merge(one, '--squash')
    const other = hub.open('a', 'main', { isDraft: false })
    await review(first, { orca })
    assert.deepEqual([loadRun(first).status, loadRun(first).pullRequests], ['approved', { '': other }])
    assert.equal(await waiting(second), cameLater(loadRun(first).pullRequests['']))
    await change(second)
    await started(second)
    assert.deepEqual([hub.asked(), hub.pulls().map(({ url, state }) => [url, state])], [[], [[one, 'MERGED'], [other, 'OPEN']]])
  })

  test('nor one in the fork after the one in the project was merged', async () => {
    const { hub, orca, first, add, change, waiting, committed } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    const head = await committed(first, 'one.js')
    const theirs = hub.open('feature', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    hub.set(theirs, { state: 'MERGED', headRefOid: head, mergeCommit: { oid: head } })
    const folder = loadRun(first).workspace
    git(folder, 'config', `url.${anotherRemote(folder, 'up/stream')}.insteadOf`, 'https://github.com/up/stream.git')
    git(folder, 'remote', 'add', 'upstream', 'https://github.com/up/stream.git')
    const own = hub.open('feature', 'main')
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.equal(await waiting(second), cameLater(loadRun(first).pullRequests['']))
    await change(second, { task: 'Two', goal: 'plan' })
    assert.equal(await waiting(second), `"The first thing" was merged with ${theirs} already. ${own} goes into another project, so it isn't merged from here. Merge it yourself, or edit this task.`)
    assert.deepEqual(hub.asked(), [])
  })

  /** Commits on a branch that were approved without a pull request, in a fork. `theirs()` opens one into the original project, whose default branch is trunk. */
  async function inAFork() {
    const { folder, hub } = onFeature()
    hub.useAddress()
    const world = await newQueue({ goal: 'current-branch', folder, hub })
    const second = await world.add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    const head = await world.committed(world.first, 'one.js')
    const upstream = anotherRemote(folder, 'up/stream')
    git(upstream, 'branch', '-m', 'main', 'trunk')
    hub.change({ theirMain: 'trunk' })
    git(folder, 'config', `url.${upstream}.insteadOf`, 'https://github.com/up/stream.git')
    git(folder, 'remote', 'add', 'upstream', 'https://github.com/up/stream.git')
    const theirs = () => hub.open('feature', 'trunk', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    const mergeTheirs = (link) => {
      git(folder, 'push', '-q', upstream, `${head}:trunk`)
      hub.set(link, { state: 'MERGED', headRefOid: head, mergeCommit: { oid: head } })
    }
    return { ...world, second, head, theirs, mergeTheirs }
  }

  test('with one in each of two projects, nobody guesses which one to merge, also after another look of the review', async () => {
    const { hub, orca, first, second, theirs, mergeTheirs, change, waiting, started } = await inAFork()
    const own = hub.open('feature', 'main')
    const other = theirs()
    for (const chosen of [null, 'up/stream']) {
      hub.change({ chosen })
      assert.equal(await waiting(second), NOT_KNOWN)
    }
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.deepEqual(loadRun(first).pullRequests, { '': other })
    assert.equal(await waiting(second), cameLater(loadRun(first).pullRequests['']))
    await change(second, { task: 'Two', goal: 'plan' })
    assert.equal(await waiting(second), `"The first thing" has an open pull request in another project too, ${own}. Nobody said which one to merge. Merge the right one yourself, or close the other one.`)
    assert.deepEqual(hub.asked(), [])
    hub.set(own, { state: 'CLOSED', headRefOid: hub.tip('feature') })
    hub.set(other, { mergeStateStatus: 'BLOCKED' })
    assert.match(await waiting(second), /GitHub doesn't allow it yet/)
    mergeTheirs(other)
    await started(second)
    assert.deepEqual(hub.asked(), [])
  })

  /**
   * A branch whose commits go to two projects, each with its own pull request. `goal` is what the first task finishes
   * with, and `twin` the address of the second project. It can be one more place that `origin` pushes to, or a remote of its own.
   */
  async function inTwoPlaces({ goal, server = 'github.com', twin = 'twin/place', isRemote = false }) {
    const isPullRequest = goal === 'pr'
    const { folder, hub } = isPullRequest ? { folder: newProject(), hub: null } : onFeature()
    const world = { folder, hub: hub ?? newHub(folder) }
    const address = world.hub.useServer(server)
    const other = anotherRemote(folder, 'twin/place')
    git(folder, 'config', `url.${other}.insteadOf`, `https://${server}/${twin}.git`)
    if (isRemote) git(folder, 'remote', 'add', 'twin', `https://${server}/${twin}.git`)
    else for (const place of [address, `https://${server}/${twin}.git`]) git(folder, 'config', '--add', 'remote.origin.pushurl', place)
    world.hub.change({ renamed: { 'old/place': 'twin/place' } })
    const queue = await newQueue({ goal, ...world })
    const second = await queue.add({ task: 'Two', goal: 'plan', when: 'merged', merge: true })
    const branch = isPullRequest ? 'a' : 'feature'
    if (isPullRequest) git(folder, 'switch', '-qc', branch)
    const head = commit(folder, 'one.js', 'export {}\n')
    git(folder, 'push', '-q', 'origin', branch)
    if (isRemote) git(folder, 'push', '-q', 'twin', branch)
    assert.equal(git(other, 'rev-parse', branch), head)
    const own = world.hub.open(branch, 'main', { isDraft: false })
    const theirs = world.hub.open(branch, 'main', { isDraft: false, into: 'twin/place', url: `https://${server}/twin/place/pull/2`, isCrossRepository: false, headRepository: { name: 'place' }, headRepositoryOwner: { login: 'twin' } })
    assert.match(await review(queue.first, { orca: queue.orca }), /^APPROVED/)
    assert.deepEqual(loadRun(queue.first).pullRequests, { '': own })
    return { ...queue, second, head, own, theirs }
  }

  for (const [what, how] of Object.entries({
    'one remote': { goal: 'current-branch' },
    'one remote, for a pull request': { goal: 'pr' },
    'one remote, with an old name': { goal: 'current-branch', twin: 'old/place' },
    "one remote, on a company's own server": { goal: 'current-branch', server: 'github.example.com' },
    'two remotes': { goal: 'current-branch', isRemote: true }
  })) {
    test(`when a push goes to two projects, nobody guesses which pull request to merge: ${what}`, async () => {
      const { hub, second, head, own, theirs, waiting, started } = await inTwoPlaces(how)
      assert.equal(await waiting(second), `"The first thing" has an open pull request in another project too, ${theirs}. Nobody said which one to merge. Merge the right one yourself, or close the other one.`)
      hub.set(theirs, { state: 'MERGED', headRefOid: head, mergeCommit: { oid: head } })
      assert.equal(await waiting(second), `"The first thing" was merged with ${theirs} already. ${own} goes into another project, so it isn't merged from here. Merge it yourself, or edit this task.`)
      assert.deepEqual(hub.asked(), [])
      hub.set(theirs, { state: 'CLOSED' })
      await started(second)
      assert.deepEqual([hub.asked().length, hub.pulls().map(({ state }) => state)], [1, ['MERGED', 'CLOSED']])
    })
  }

  test('nor when gh cannot see one of the two projects', async () => {
    const { hub, second, waiting } = await inTwoPlaces({ goal: 'pr' })
    hub.change({ hides: 'twin/place' })
    assert.match(await waiting(second), /^Couldn't ask GitHub about the pull request\. .*'twin\/place'/)
    assert.deepEqual(hub.asked(), [])
  })

  test('a fork of somebody else does not count, also when it has the same commit in another project', async () => {
    const { hub, second, theirs, started } = await inTwoPlaces({ goal: 'current-branch' })
    hub.set(theirs, { isCrossRepository: true, headRepositoryOwner: { login: 'somebody' } })
    await started(second)
    assert.deepEqual([hub.asked().length, hub.pulls().map(({ state }) => state)], [1, ['MERGED', 'OPEN']])
  })

  test('once somebody has merged one of them, it goes on from the default branch of that project', async () => {
    const { hub, second, head, theirs, mergeTheirs, waiting, started } = await inAFork()
    hub.git('branch', 'release', 'main')
    const own = hub.open('feature', 'release')
    assert.match(await waiting(second), /goes into release, and not into main, so it isn't merged from here/)
    hub.merge(own, '--merge')
    assert.equal(await waiting(second), '"The first thing" was merged into release, but main doesn\'t have it yet.')
    const other = theirs()
    assert.match(await waiting(second), /doesn't have it yet/)
    mergeTheirs(other)
    const { before } = await started(second)
    assert.deepEqual(before.places.map(({ branch, commit, project }) => [branch, commit, project]), [['trunk', head, 'https://github.com/up/stream']])
    assert.deepEqual(hub.asked(), [])
  })

  test('but commits can go on in the open one', async () => {
    const { hub, first, add, started, committed, textFor } = await newQueue({ goal: 'current-branch', ...onFeature() })
    const second = await add({ task: 'Two', goal: 'current-branch', from: 'previous' })
    await committed(first, 'one.js')
    hub.merge(hub.open('feature', 'main'), '--squash')
    const other = hub.open('feature', 'main')
    await started(second)
    assert.ok(textFor(second).includes(other))
  })

  test('the same when its branch is gone by then', async () => {
    const { hub, orca, first, add, approved, started } = await newQueue()
    const second = await add({ when: 'merged' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    const { base } = loadRun(first).rounds[0].commits[0]
    hub.change({ deletesBranches: true })
    hub.merge('a', '--merge')
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.deepEqual([loadRun(first).status, loadRun(first).rounds.length, loadRun(first).rounds[0].commits[0].base], ['approved', 1, base])
    await started(second)
  })

  test('when it was merged before the last commits, whoever let it be merged is asked again about another one', async () => {
    const { hub, second, third, theirs, own, change, waiting, committed } = await withTwo()
    hub.merge(theirs, '--merge')
    await committed(second, 'two.js')
    assert.deepEqual([loadRun(second).pullRequests, loadRun(second).formerPullRequests], [{ '': own }, [theirs]])
    assert.equal(await waiting(third), `"Two" isn't in the same pull request any more, but in ${own}, and this one merges it. Edit this task to choose again.`)
    assert.deepEqual(hub.asked(), [])
    await change(third, { merge: false })
    assert.match(await waiting(third), /starts when somebody has merged its pull request/)
  })

  test('the same name on another GitHub is another repository', async () => {
    const { folder, hub } = onFeature()
    hub.useAddress()
    const { first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch', folder, hub })
    const second = await add({ when: 'merged', merge: true })
    await committed(first, 'one.js')
    const [owner, name] = git(folder, 'config', 'remote.origin.url').replace('.git', '').split('/').slice(-2)
    const other = hub.open('feature', 'main', { url: `https://example.ghe.com/${owner}/${name}/pull/1` })
    assert.match(await waiting(second), /it has no pull request that could be merged/)
    hub.set(other, { state: 'CLOSED' })
    const own = hub.open('feature', 'main')
    assert.equal(await waiting(second), NOT_KNOWN)
    hub.merge(own, '--merge')
    await started(second)
    assert.deepEqual([hub.asked(), hub.pulls()[0].state], [[], 'CLOSED'])
  })

  test('a fork can have a pull request with the same name and the same commit, but it is not the one', async () => {
    const { folder, hub, orca, first, add, change, waiting, started } = await newQueue()
    const second = await add({ when: 'merged', merge: true, deleteBranch: true })
    await startedEarlier(first)
    ago(30_000, () => git(folder, 'switch', '-qc', 'a'))
    commit(folder, 'a.js', 'export {}\n')
    ago(30_000, () => git(folder, 'push', '-qu', 'origin', 'a'))
    const ofFork = () => hub.open('a', 'main', { isDraft: false, isCrossRepository: true, headRepositoryOwner: { login: 'somebody' } })
    const old = ofFork()
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.match(await waiting(second), /was approved without a pull request\. Ask its lead to open one and run the review again\./)
    const own = hub.open('a', 'main', { isDraft: false, checks: [{ name: 'build', bucket: 'fail' }] })
    const other = ofFork()
    assert.match(await review(first, { orca }), /^APPROVED/)
    assert.deepEqual(loadRun(first).pullRequests, { '': own })
    assert.equal(await waiting(second), cameLater(own))
    await change(second)
    assert.match(await waiting(second), /has checks that didn't pass: build/)
    assert.deepEqual(hub.asked(), [])
    // Nor is it what takes the place of a closed one.
    hub.set(own, { state: 'CLOSED', headRefOid: hub.tip('a') })
    assert.match(await waiting(second), /was closed without being merged/)
    hub.set(own, { state: 'OPEN', headRefOid: undefined, checks: [] })
    await started(second)
    assert.deepEqual(hub.pulls().map(({ url, state }) => [url, state]), [[old, 'OPEN'], [own, 'MERGED'], [other, 'OPEN']])
    assert.equal(hub.tip('a'), null, 'the fork has a branch of its own')
  })

  test('while something else keeps it waiting, no file changes, so the worker can rest', async () => {
    const { folder, hub, first, second, waiting } = await waitingForMerge()
    hub.merge('a', '--merge')
    write(folder, 'a.js', 'mine\n')
    assert.match(await waiting(second), /changes that aren't committed: a\.js/)
    const saved = () => [first, second].map((id) => statSync(join(runFolder(id), 'run.json')).mtimeMs)
    const before = saved()
    await waiting(second)
    assert.deepEqual(saved(), before)
    assert.equal(loadRun(first).isMerged, true)
  })

  test('the task that was merged says so', async () => {
    const { first, second, started } = await waitingForMerge({ merge: true })
    assert.match(viewOf(loadRun(first)).notices[0].text, /Nothing was merged\.$/)
    await started(second)
    assert.match(viewOf(loadRun(first)).notices[0].text, /It was merged after that\.$/)
  })
})
