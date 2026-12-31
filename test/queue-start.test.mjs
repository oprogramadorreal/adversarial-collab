// Where a task in the queue starts, and what it leaves alone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, folderWith, git, newProject, write } from './helpers.mjs'
import { isOn, newHub, newQueue } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun } from '../src/store.mjs'

describe('where the next one starts', { concurrency: 6 }, () => {
  test('from the newest default branch, whatever it is called, and nothing happens to the task before', async () => {
    const folder = newProject()
    const hub = newHub(folder)
    const { first, add, started, approved, textFor } = await newQueue({ folder, hub })
    const second = await add()
    const a = await approved(first, 'a')
    hub.set('a', { isDraft: false })
    // Meanwhile somebody renamed it, and added to it.
    hub.git('branch', '-m', 'main', 'trunk')
    hub.git('symbolic-ref', 'HEAD', 'refs/heads/trunk')
    hub.set('a', { base: 'trunk' })
    const other = newProject()
    git(other, 'fetch', '-q', hub.git('rev-parse', '--absolute-git-dir'), 'trunk')
    git(other, 'switch', '-qC', 'trunk', 'FETCH_HEAD')
    const newest = commit(other, 'other.js', 'export {}\n')
    git(other, 'push', '-q', hub.git('rev-parse', '--absolute-git-dir'), 'trunk')

    await started(second)
    assert.deepEqual(isOn(folder), { branch: null, head: newest })
    assert.match(textFor(second), new RegExp(`Start from the latest \`trunk\`, commit ${newest.slice(0, 12)}, which is checked out now\\. The work of the task before isn't in there\\. It's on \`a\` \\(PR https:\\S+\\), and you leave that as it is\\.`))
    assert.deepEqual([hub.tip('a'), hub.pulls()[0].state], [a, 'OPEN'])
    await approved(second, 'b', 'trunk')
    assert.equal(loadRun(second).rounds[0].commits[0].base, newest)
  })

  test('commits can go on the default branch itself', async () => {
    const { folder, hub, first, add, started, approved, committed, textFor } = await newQueue()
    const second = await add({ goal: 'current-branch' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(second)
    assert.deepEqual(isOn(folder), { branch: 'main', head: hub.tip('main') })
    assert.match(textFor(second), /Its branch is the latest `main`, commit [0-9a-f]{12}, and I want the commits right there\./)
    await committed(second, 'more.js')
  })

  test('a pull request on top of the branch that a plan was about', async () => {
    const folder = newProject()
    git(folder, 'switch', '-qc', 'release')
    const release = commit(folder, 'release.js', 'export {}\n')
    const { hub, first, add, waiting, started, approved, planned, textFor } = await newQueue({ folder, goal: 'plan' })
    const second = await add({ from: 'previous' })
    await planned(first)
    assert.match(await waiting(second), /release isn't on origin as it is here, so a pull request can't go into it\. Push it first\./)
    git(folder, 'push', '-qu', 'origin', 'release')
    await started(second)
    assert.match(textFor(second), /It builds on the branch that the plan was about\. That's `release`, commit [0-9a-f]{12}, which is checked out now\. Make your own branch from there\. Your PR has to go into `release`, not into `main`/)
    await approved(second, 'b', 'release')
    assert.equal(loadRun(second).rounds[0].commits[0].base, release)
    assert.equal(hub.tip('release'), release)
  })

  test('it never takes uncommitted work along, except what was there before', async () => {
    const folder = newProject()
    write(folder, 'notes.txt', 'mine, from before')
    const { hub, first, add, waiting, started, approved } = await newQueue({ folder })
    const second = await add()
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    write(folder, 'app.js', 'half done')
    assert.match(await waiting(second), /these files have changes that aren't committed: app\.js\. Commit them or put them away first\./)
    assert.equal(isOn(folder).branch, 'a')
    git(folder, 'restore', 'app.js')
    await started(second)
    assert.equal(readFileSync(join(folder, 'notes.txt'), 'utf8'), 'mine, from before')
  })

  test('a branch with commits of its own here is not overwritten', async () => {
    const { folder, hub, first, add, waiting, approved } = await newQueue()
    const second = await add({ goal: 'current-branch' })
    git(folder, 'commit', '-q', '--allow-empty', '-m', 'Mine')
    const mine = isOn(folder).head
    git(folder, 'switch', '-qc', 'other', 'origin/main')
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    assert.match(await waiting(second), /main has commits here that aren't on origin\. Push them or move them to another branch first\./)
    assert.equal(git(folder, 'rev-parse', 'main'), mine)
  })

  test('in a folder with several repositories, each one goes on by itself', async () => {
    const [api, site, docs] = [newProject(), newProject(), newProject()]
    for (const project of [api, site, docs]) newHub(project)
    const folder = folderWith({ api, site, docs })
    const { orca, first, add, waiting, started, textFor } = await newQueue({ folder, hub: null })
    const inRepo = (name) => join(folder, name)
    const hubs = { api: newHub(inRepo('api')), site: newHub(inRepo('site')) }
    const second = await add({ from: 'previous' })
    await assert.rejects(add({ when: 'merged', merge: true }), /in a folder with several repositories, merging is up to you/i)
    const heads = {}
    for (const [name, hub] of Object.entries(hubs)) {
      git(inRepo(name), 'switch', '-qc', 'a')
      heads[name] = commit(inRepo(name), 'a.js', 'export {}\n')
      git(inRepo(name), 'push', '-qu', 'origin', 'a')
      hub.open('a', 'main', { isDraft: false })
    }
    assert.match(await review(first, { orca, repos: ['api', 'site'] }), /^APPROVED/)
    hubs.site.set('a', { isDraft: true })
    assert.match(await waiting(second), /^In site: The pull request of "The first thing" is still a draft/)
    hubs.site.set('a', { isDraft: false })
    await started(second)
    assert.match(textFor(second), /- In api: It builds on that work[^]*- In site: It builds on that work/)
    assert.deepEqual(isOn(inRepo('docs')).branch, 'main', 'it changed nothing where the first task did nothing')

    for (const [name, hub] of Object.entries(hubs)) {
      git(inRepo(name), 'switch', '-qc', 'b')
      commit(inRepo(name), 'b.js', 'export {}\n')
      git(inRepo(name), 'push', '-qu', 'origin', 'b')
      hub.open('b', 'a')
    }
    assert.match(await review(second, { orca, repos: ['api', 'site'] }), /^APPROVED/)
    assert.deepEqual(loadRun(second).rounds[0].commits.map(({ repo, base }) => [repo, base]), [['api', heads.api], ['site', heads.site]])
  })
})

describe('the review of work that builds on another task', { concurrency: 6 }, () => {
  /** A second task that started on top of the first one's branch. */
  async function onTop() {
    const world = await newQueue()
    const id = await world.add({ from: 'previous' })
    const a = await world.approved(world.first, 'a')
    world.hub.set('a', { isDraft: false })
    await world.started(id)
    const { folder, hub, orca } = world
    return {
      ...world, a, id, check: () => review(id, { orca }),
      push: (branch, base) => {
        const head = commit(folder, `${branch}.js`, 'export {}\n')
        git(folder, 'push', '-qu', 'origin', 'HEAD')
        if (base) hub.open(branch, base)
        return head
      }
    }
  }

  test('it needs its own branch, with everything from the one below', async () => {
    const { folder, orca, id, check, push } = await onTop()
    commit(folder, 'more.js', 'export {}\n')
    await assert.rejects(check(), /You're on a, which belongs to the task before this one\. Move your work to its own branch, made from there\./)
    git(folder, 'reset', '-q', '--hard', 'HEAD~1')
    git(folder, 'switch', '-qc', 'b', 'origin/main')
    push('b', 'a')
    await assert.rejects(check(), /a has commits that your branch doesn't have, so nobody can review yours on top of it\. Bring them in first\./)
    git(folder, 'merge', '-q', '--no-edit', 'a')
    git(folder, 'push', '-q', 'origin', 'b')
    assert.match(await check(), /^APPROVED/)
    assert.match(orca.sent.at(-1).text, /On top of: a, from https:/)
    assert.equal(loadRun(id).status, 'approved')
  })

  test('its pull request has to go where the user wants it', async () => {
    const { folder, hub, a, id, check, push } = await onTop()
    git(folder, 'switch', '-qc', 'b')
    push('b', 'main')
    await assert.rejects(check(), /Your pull request goes into main, but the user wants it to go into a\. Change that first: gh pr edit https:\S+ --base a/)
    hub.set('b', { base: 'a' })
    assert.match(await check(), /^APPROVED/)
    assert.equal(loadRun(id).rounds.at(-1).commits[0].base, a)
  })

  test('a branch below that is gone says so, unless it was merged', async () => {
    const { folder, hub, a, check, push } = await onTop()
    git(folder, 'switch', '-qc', 'b')
    push('b', 'main')
    hub.git('update-ref', '-d', 'refs/heads/a')
    hub.set('a', { headRefOid: a, state: 'CLOSED' })
    await assert.rejects(check(), /a, the branch that this builds on, is no longer on origin, and it wasn't merged\. Tell the user\./)
    hub.set('a', { state: 'MERGED' })
    assert.match(await check(), /^APPROVED/, 'then it can go into the default branch')
  })
})
