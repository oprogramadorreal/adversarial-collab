// The queue from the first task to the last, with real branches and stand-ins for GitHub and Orca.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { block, commit, git, newProject, write } from './helpers.mjs'
import { isOn, newHub, newQueue } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun } from '../src/store.mjs'

describe('one after the other', { concurrency: 6 }, () => {
  test('three pull requests, each one on top of the one before', async () => {
    const { folder, hub, orca, first, add, look, waiting, started, approved, chatOf, textFor } = await newQueue()
    const main = hub.tip('main')
    const second = await add({ task: 'The second thing', from: 'previous' })
    const third = await add({ task: 'The third thing', from: 'previous' })
    chatOf(first).state = 'working'
    assert.equal(await waiting(second), '"The first thing" is still going.')
    chatOf(first).state = 'done'

    // The approval alone isn't the end.
    const a = await approved(first, 'a', 'main')
    assert.match(await waiting(second), /still a draft/)
    hub.set('a', { isDraft: false, checks: [{ name: 'test (windows)', bucket: 'pending' }] })
    assert.match(await waiting(second), /checks that aren't done: test \(windows\)/)
    hub.set('a', { checks: [{ name: 'test (windows)', bucket: 'fail' }] })
    assert.match(await waiting(second), /checks that didn't pass: test \(windows\)/)
    hub.set('a', { checks: [{ name: 'test (windows)', bucket: 'pass' }] })
    assert.equal(orca.launched.length, 2)

    await started(second)
    assert.deepEqual(isOn(folder), { branch: 'a', head: a })
    assert.match(textFor(second), /Your PR has to go into `a`, not into `main`/)
    assert.match(await waiting(third), /"The second thing"/)
    const b = await approved(second, 'b', 'a')
    assert.equal(loadRun(second).rounds[0].commits[0].base, a, 'only its own work is reviewed')
    assert.match(await waiting(third), /"The second thing" is still a draft/)
    hub.set('b', { isDraft: false })

    await started(third)
    assert.deepEqual(isOn(folder), { branch: 'b', head: b })
    assert.match(textFor(third), /Your PR has to go into `b`, not into `main`/)
    await approved(third, 'c', 'b')
    hub.set('c', { isDraft: false })
    assert.equal(await look(), false, 'nothing waits any more')

    assert.deepEqual(hub.pulls().map(({ head, base, state }) => [head, base, state]), [['a', 'main', 'OPEN'], ['b', 'a', 'OPEN'], ['c', 'b', 'OPEN']])
    assert.deepEqual([hub.asked(), hub.tip('main')], [[], main], 'nothing was merged')
    assert.deepEqual(['a', 'b'].map(hub.tip), [a, b])
    // Six chats, each one for one task, and all still open. Only the first task was started by hand, so only its lead came to the front.
    assert.equal(new Set([first, second, third].flatMap((id) => [chatOf(id).id, chatOf(id, 'A').id])).size, 6)
    assert.deepEqual(orca.launched.map(({ focus }) => focus), [false, true, false, false, false, false])
    assert.equal((await orca.agents()).length, 6)
  })

  test('commits on the same branch, where each task needs its own approval', async () => {
    const folder = newProject()
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-qu', 'origin', 'feature')
    const hub = newHub(folder)
    const { orca, first, add, waiting, started, committed, textFor } = await newQueue({ folder, hub, goal: 'current-branch' })
    const second = await add({ goal: 'current-branch', from: 'previous' })
    const third = await add({ goal: 'current-branch', from: 'previous' })
    const one = await committed(first, 'one.js')
    hub.open('feature', 'main', { checks: [{ name: 'build', bucket: 'pending' }] })
    assert.match(await waiting(second), /checks that aren't done: build/, 'an open pull request on that branch counts')
    hub.set('feature', { checks: [{ name: 'build', bucket: 'pass' }] })

    await started(second)
    assert.deepEqual(isOn(folder), { branch: 'feature', head: one })
    assert.match(textFor(second), /`feature` has that work already, up to commit [0-9a-f]{12}\. Your commits go into the same PR, https:\S+\. Its approval doesn't cover yours\./)
    // The first approval was for another commit, so it says nothing about this one.
    commit(folder, 'two.js', 'export {}\n')
    git(folder, 'push', '-q', 'origin', 'HEAD')
    orca.answer = block
    assert.match(await review(second, { orca }), /^BLOCKED/)
    assert.match(await waiting(third), /"The next thing" .*stopped before an approval|lead of "The next thing" stopped before an approval/)
    orca.answer = (text) => `Fine.\n\n${text.match(/^VERDICT: APPROVE .*$/m)[0]}`
    const two = await committed(second, 'three.js')
    assert.equal(loadRun(second).rounds.at(-1).commits[0].base, one, 'only what is new since that task started')
    const { start } = await started(third)
    assert.deepEqual([start.head, start.branch], [two, 'feature'])
    assert.deepEqual([hub.pulls().length, hub.asked()], [1, []])
  })

  test('a plan, then its pull request, then another plan', async () => {
    const { folder, hub, first, add, waiting, started, approved, planned, textFor } = await newQueue({ goal: 'plan' })
    const second = await add()
    const third = await add({ goal: 'plan', from: 'previous' })
    assert.match(await waiting(second), /lead of "The first thing" stopped before an approval/)
    await planned(first)
    const { before } = await started(second)
    assert.match(textFor(second), new RegExp(`Its approved plan is in ${before.plan}`))
    assert.equal(readFileSync(before.plan, 'utf8'), '1. Do it.\n')

    const a = await approved(second, 'a')
    hub.set('a', { isDraft: false })
    git(folder, 'switch', '-q', 'main')
    write(folder, 'notes.txt', 'mine')
    const { about } = await started(third)
    assert.deepEqual(isOn(folder).branch, 'main', 'a plan switches nothing, so it does not mind loose files either')
    assert.deepEqual([about.branch, about.head], ['a', a])
    assert.match(textFor(third), /This plan is about `a` \(PR https:\S+\), commit [0-9a-f]{12}, which has that work\. Something else is checked out now/)
    assert.equal(hub.pulls().length, 1)
  })

  test('without a remote, local branches are on top of each other', async () => {
    const { folder, first, add, started, approved, textFor } = await newQueue({ folder: newProject({ remote: false }), hub: null })
    const second = await add({ from: 'previous' })
    await assert.rejects(add({ when: 'merged' }), /no remote, so there's no pull request that could be merged/)
    const a = await approved(first, 'a')
    assert.equal(loadRun(first).goal, 'branch')
    const { goal } = await started(second)
    assert.equal(goal, 'branch')
    assert.deepEqual(isOn(folder), { branch: 'a', head: a })
    assert.match(textFor(second), /Make your own branch from there\. Leave `a` as it is\./)
    await approved(second, 'b')
    assert.equal(loadRun(second).rounds[0].commits[0].base, a)
  })
})
