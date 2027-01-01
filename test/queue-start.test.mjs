// Where a task in the queue starts, and what it leaves alone.
import assert from 'node:assert/strict'
import { readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, folderWith, git, newFolder, newProject, write } from './helpers.mjs'
import { anotherRemote, isOn, newHub, newQueue } from './queue-helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun, updateRun } from '../src/store.mjs'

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

  test('a plan in between changes nothing about the branch and its pull request', async () => {
    const { folder, hub, orca, first, add, waiting, started, planned } = await newQueue()
    const second = await add({ task: 'Two', goal: 'plan', from: 'previous' })
    const third = await add({ task: 'Three', from: 'previous' })
    // It has another name on GitHub.
    git(folder, 'switch', '-qc', 'a')
    const head = commit(folder, 'a.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'a:me/a')
    const pullRequest = hub.open('me/a', 'main', { isDraft: false })
    assert.match(await review(first, { orca }), /^APPROVED/)
    await started(second)
    await planned(second)
    const main = hub.tip('main')
    hub.merge('me/a', '--merge')
    assert.equal(await waiting(third), "me/a was merged into main already, so what's added to it now would never get there. Edit this task to start from the default branch.")
    hub.git('update-ref', 'refs/heads/main', main)
    hub.set('me/a', { state: 'OPEN', headRefOid: undefined, mergeCommit: null })
    await started(third)
    assert.deepEqual(loadRun(third).start.onto, { branch: 'a', name: 'me/a', remote: 'origin', commit: head, pullRequest })
    assert.deepEqual(isOn(folder), { branch: 'a', head })
  })

  test('the default branch of a fork is not the one of the project that it came from', async () => {
    const folder = newProject()
    const hub = newHub(folder)
    // Both are called main, and the work is only in the fork.
    git(folder, 'remote', 'add', 'upstream', anotherRemote(folder, 'up/stream'))
    git(folder, 'branch', '-qu', 'origin/main')
    hub.change({ chosen: 'up/stream' })
    const link = hub.open('main', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    const { first, add, change, waiting, started, committed, textFor } = await newQueue({ folder, hub, goal: 'current-branch' })
    const second = await add({ from: 'previous' })
    const old = hub.tip('main')
    const head = await committed(first, 'one.js')
    assert.equal(loadRun(first).pullRequests[''], link)
    assert.equal(await waiting(second), "main is in a fork, so a pull request can't go into it. Edit this task to start from the default branch.")
    await change(second, { goal: 'current-branch' })
    await started(second)
    assert.deepEqual(isOn(folder), { branch: 'main', head })
    assert.ok(textFor(second).includes(`\`main\` has that work already, up to commit ${head.slice(0, 12)}. Your commits go into the same PR, ${link}.`))

    const third = await add({ task: 'Three' })
    await committed(second, 'two.js')
    await started(third)
    assert.deepEqual(isOn(folder), { branch: null, head: old })
    assert.ok(textFor(third).includes(`The work of the task before isn't in there. It's on \`main\` (PR ${link}) of another repository, and you leave that as it is.`))
  })

  test('no pull request goes into the branch of a fork, whatever that is called', async () => {
    const folder = newProject()
    const hub = newHub(folder)
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-qu', 'origin', 'feature')
    hub.change({ chosen: 'up/stream' })
    hub.open('feature', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    const { first, add, waiting, committed } = await newQueue({ folder, hub, goal: 'current-branch' })
    const second = await add({ from: 'previous' })
    await committed(first, 'one.js')
    assert.equal(await waiting(second), "feature is in a fork, so a pull request can't go into it. Edit this task to start from the default branch.")
  })

  test('commits go where the ones before are, also when Git would push somewhere else now', async () => {
    const { folder, hub, first, add, waiting, started, approved, committed, planned, textFor } = await newQueue()
    const second = await add({ task: 'Two', goal: 'current-branch', from: 'previous' })
    const third = await add({ task: 'Three', goal: 'plan', from: 'previous' })
    const fourth = await add({ task: 'Four', goal: 'current-branch', from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    const { url } = hub.pulls()[0]
    git(folder, 'remote', 'add', 'other', anotherRemote(folder, 'some/other'))
    for (const [id, finish] of [[second, () => committed(second, 'two.js')], [third, () => planned(third)], [fourth]]) {
      if (id !== third) {
        git(folder, 'config', 'remote.pushDefault', 'other')
        const was = isOn(folder)
        assert.equal(await waiting(id), `New commits would go to a on other now, and the ones before are in ${url}, which comes from somewhere else. Change where Git pushes a, or edit this task.`)
        assert.deepEqual(isOn(folder), was)
        git(folder, 'config', '--unset', 'remote.pushDefault')
      }
      await started(id)
      if (id !== third) {
        assert.deepEqual(loadRun(id).pullRequests, { '': url })
        assert.ok(textFor(id).includes('git push origin refs/heads/a:refs/heads/a'))
        assert.ok(textFor(id).includes(`Your commits go into the same PR, ${url}.`))
      }
      await finish?.()
    }
  })

  test('the same goes for commits without a pull request, but a plan has none yet', async () => {
    const { folder, first, add, waiting, started, committed } = await newQueue({ goal: 'current-branch' })
    const second = await add({ goal: 'current-branch', from: 'previous' })
    await committed(first, 'one.js')
    git(folder, 'remote', 'add', 'other', anotherRemote(folder, 'some/other'))
    git(folder, 'config', 'remote.pushDefault', 'other')
    assert.equal(await waiting(second), 'New commits would go to main on other now, and the ones before are on origin. Change where Git pushes main, or edit this task.')
    git(folder, 'config', '--unset', 'remote.pushDefault')
    await started(second)

    const plans = await newQueue({ goal: 'plan' })
    const plan = await plans.add({ task: 'Two', goal: 'plan' })
    const last = await plans.add({ task: 'Three', goal: 'current-branch', from: 'previous' })
    await plans.planned(plans.first)
    git(plans.folder, 'remote', 'add', 'other', anotherRemote(plans.folder, 'some/other'))
    git(plans.folder, 'config', 'remote.pushDefault', 'other')
    await plans.started(plan)
    await plans.planned(plan)
    await plans.started(last)
    assert.ok(plans.textFor(last).includes('git push other refs/heads/main:refs/heads/main') || plans.textFor(last).includes('git push -u other refs/heads/main:refs/heads/main'))
  })

  test('a remote that disappeared does not turn a pull request into a branch', async () => {
    const { folder, hub, first, add, change, waiting, started, approved, planned, textFor } = await newQueue()
    const second = await add({ task: 'Two', goal: 'plan', from: 'previous' })
    const third = await add({ task: 'Three', from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    const address = git(folder, 'remote', 'get-url', 'origin')
    const isGone = "There was a remote when you chose this, and now there's none, so the work would only stay here. Add the remote again, or edit this task if that's what you want."
    const addAgain = () => {
      git(folder, 'remote', 'add', 'origin', address)
      git(folder, 'fetch', '-q', 'origin')
      git(folder, 'branch', '-qu', 'origin/a', 'a')
    }
    git(folder, 'remote', 'remove', 'origin')
    assert.equal(await waiting(second), isGone)
    // The work before this one is still in a pull request, so that's not enough.
    await change(second, { goal: 'current-branch' })
    assert.match(await waiting(second), /^There's no remote here any more, so new commits would only stay here, and the ones before are in https:\S+\. Add it again, or edit this task\.$/)
    await change(second, { goal: 'pr' })
    assert.equal(await waiting(second), "a isn't on a remote as it is here, so a pull request can't go into it. Push it first.")
    await change(second, { goal: 'plan' })
    addAgain()
    await started(second)
    await planned(second)
    git(folder, 'remote', 'remove', 'origin')
    assert.equal(await waiting(third), isGone)
    await change(third, {})
    assert.equal(await waiting(third), "a isn't on a remote as it is here, so a pull request can't go into it. Push it first.")
    addAgain()
    await started(third)
    assert.equal(loadRun(third).goal, 'pr')
    assert.match(textFor(third), /Your PR has to go into `a`, not into `main`/)
  })

  test('after a plan, or in one of several repositories, a remote that disappeared is noticed too', async () => {
    const { folder, first, add, change, waiting, started, planned } = await newQueue({ goal: 'plan' })
    const second = await add()
    await planned(first)
    git(folder, 'remote', 'remove', 'origin')
    assert.match(await waiting(second), /^There was a remote when you chose this/)
    await change(second, {})
    await started(second)
    assert.equal(loadRun(second).goal, 'branch')

    const many = folderWith({ api: newProject(), site: newProject({ remote: false }) })
    const world = await newQueue({ goal: 'plan', folder: many, hub: null })
    const next = await world.add({ from: 'previous' })
    await world.planned(world.first)
    git(join(many, 'api'), 'remote', 'remove', 'origin')
    assert.match(await world.waiting(next), /^In api: There was a remote when you chose this/)
  })

  test('a branch that stayed here has to be pushed first, once there is a remote', async () => {
    const folder = newProject({ remote: false })
    const { first, add, waiting, started, approved } = await newQueue({ folder, hub: null })
    const second = await add({ from: 'previous' })
    await approved(first, 'a')
    const remote = anotherRemote(folder, 'own/project', folder)
    git(folder, 'remote', 'add', 'origin', remote)
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(remote, 'update-ref', '-d', 'refs/heads/a')
    assert.equal(await waiting(second), "a isn't on origin as it is here, so a pull request can't go into it. Push it first.")
    git(folder, 'push', '-qu', 'origin', 'a')
    await started(second)
    assert.deepEqual([loadRun(second).goal, loadRun(second).start.onto.remote], ['pr', 'origin'])
  })

  test('a plan in between does not forget which project it was about', async () => {
    const newer = (bare, text) => {
      const main = git(bare, 'rev-parse', 'refs/heads/main')
      const next = git(bare, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', `${main}^{tree}`, '-p', main, '-m', text)
      git(bare, 'update-ref', 'refs/heads/main', next)
      return next
    }
    for (const from of ['previous', 'default']) {
      const folder = newProject()
      const hub = newHub(folder)
      const upstream = anotherRemote(folder, 'up/stream')
      git(folder, 'remote', 'add', 'upstream', upstream)
      hub.change({ chosen: 'up/stream' })
      const { orca, first, add, started, planned, textFor } = await newQueue({ folder, hub })
      const second = await add({ task: 'Two', goal: 'plan' })
      const third = await add({ task: 'Three', goal: 'plan', from })
      const fourth = await add({ task: 'Four', from })
      git(folder, 'switch', '-qc', 'a')
      commit(folder, 'a.js', 'export {}\n')
      git(folder, 'push', '-qu', 'origin', 'a')
      hub.open('a', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7', isDraft: false })
      assert.match(await review(first, { orca }), /^APPROVED/)
      await started(second)
      await planned(second)
      await started(third)
      await planned(third)
      // Both go on by themselves, and both are called main.
      newer(hub.git('rev-parse', '--absolute-git-dir'), 'In the fork')
      const theirs = newer(upstream, 'In the project')
      await started(fourth)
      assert.deepEqual(isOn(folder), { branch: null, head: theirs }, from)
      assert.ok(textFor(fourth).includes(`Start from the latest \`main\`, commit ${theirs.slice(0, 12)}`), from)
    }
  })

  test('a project without a remote can have any branch', async () => {
    const folder = newProject({ remote: false })
    git(folder, 'branch', '-qm', 'main', 'trunk')
    const { first, add, change, waiting, started, planned, committed, textFor } = await newQueue({ folder, hub: null, goal: 'plan' })
    const second = await add({ goal: 'current-branch' })
    const third = await add({ from: 'previous' })
    await planned(first)
    assert.equal(await waiting(second), "This project has no remote and no branch called main or master, so it isn't clear where to start.")
    await change(second, { goal: 'current-branch', from: 'previous' })
    await started(second)
    assert.match(textFor(second), /The plan was about `trunk`, which is at commit [0-9a-f]{12} now\./)
    const head = await committed(second, 'two.js')
    await started(third)
    assert.deepEqual([isOn(folder), loadRun(third).goal], [{ branch: 'trunk', head }, 'branch'])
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

describe('where nothing may get lost or mixed up', { concurrency: 6 }, () => {
  test('an ignored file is not replaced, because it can have somebody\'s own settings', async () => {
    const { folder, hub, first, add, waiting, started, approved } = await newQueue()
    const second = await add()
    // The default branch got a file with that name in the meantime.
    commit(folder, 'local.json', '{}\n')
    git(folder, 'push', '-q', 'origin', 'main')
    git(folder, 'reset', '-q', '--hard', 'HEAD~1')
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    write(folder, '.git/info/exclude', 'local.json\n')
    const mine = write(folder, 'local.json', '{ "mine": true }\n')
    assert.match(await waiting(second), /Couldn't switch to main\.[^]*local\.json/)
    assert.deepEqual([readFileSync(mine, 'utf8'), isOn(folder).branch], ['{ "mine": true }\n', 'a'])
    rmSync(mine)
    await started(second)
  })

  test('a plan is not followed on a branch that does not have what it was about', async () => {
    for (const branch of ['feature', 'main']) {
      const folder = newProject()
      if (branch !== 'main') git(folder, 'switch', '-qc', branch)
      const before = isOn(folder).head
      const planned = commit(folder, 'feature.js', 'export {}\n')
      git(folder, 'push', '-qu', 'origin', branch)
      const world = await newQueue({ goal: 'plan', folder })
      const second = await world.add({ from: 'previous', goal: 'current-branch' })
      await world.planned(world.first)
      // Somebody makes it again, without that commit.
      git(folder, 'reset', '-q', '--hard', before)
      git(folder, 'push', '-qf', 'origin', branch)
      const why = `"The first thing" was about commit ${planned.slice(0, 7)}, and ${branch} doesn't have that here. Bring it up to date first.`
      assert.equal(await world.waiting(second), why)
      git(folder, 'merge', '-q', '--ff-only', planned)
      const later = commit(folder, 'later.js', 'export {}\n')
      git(folder, 'push', '-q', 'origin', branch)
      await world.started(second)
      assert.deepEqual(isOn(folder), { branch, head: later }, 'more on top of it is fine')
    }
  })

  test('another branch with the same commit is still another branch', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const api = join(folder, 'api')
    git(join(folder, 'site'), 'switch', '-q', '--detach')
    const { first, add, waiting, started, planned, textFor } = await newQueue({ goal: 'plan', folder, hub: null })
    const second = await add({ task: 'Two', from: 'previous', goal: 'plan' })
    const third = await add({ task: 'Three', from: 'previous', goal: 'current-branch' })
    await planned(first)
    git(api, 'switch', '-qc', 'unrelated')
    await started(second)
    assert.match(textFor(second), /- In api: This plan is about the latest `main`/)
    assert.equal(loadRun(second).about.repos.api.branch, 'main')
    await planned(second)
    assert.equal(await waiting(third), 'In api: "Two" was about main, and unrelated is checked out now. Switch to main first.')
    git(api, 'switch', '-q', 'main')
    git(join(folder, 'site'), 'switch', '-q', 'main')
    assert.match(await waiting(third), /^In site: "Two" was about commit [0-9a-f]{7} without a branch, and main is checked out now\. Go back to that commit first\.$/)
    git(join(folder, 'site'), 'switch', '-q', '--detach')
    await started(third)
  })

  test('nor without one of the repositories that it was about', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const { first, add, waiting, started, planned } = await newQueue({ goal: 'plan', folder, hub: null })
    const second = await add({ from: 'previous', goal: 'plan' })
    await planned(first)
    const away = join(newFolder(), 'site')
    renameSync(join(folder, 'site'), away)
    assert.equal(await waiting(second), '"The first thing" was also about site, and there\'s no repository there any more. Bring it back, or remove this task and start it as a new one.')
    renameSync(away, join(folder, 'site'))
    await started(second)

    const one = await newQueue({ goal: 'plan' })
    const next = await one.add({ from: 'previous', goal: 'plan' })
    await one.planned(one.first)
    renameSync(join(one.folder, '.git'), join(one.folder, 'not-git'))
    assert.match(await one.waiting(next), /^Nobody knows which branches "The first thing" was about\./)
  })

  test('a plan about several repositories is followed on the branches that it was about', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const inRepo = (name) => join(folder, name)
    const hub = newHub(inRepo('api'))
    git(inRepo('api'), 'switch', '-qc', 'feature')
    const head = commit(inRepo('api'), 'feature.js', 'export {}\n')
    git(inRepo('api'), 'push', '-qu', 'origin', 'feature')
    const { first, add, waiting, started, planned, textFor } = await newQueue({ goal: 'plan', folder, hub: null })
    await assert.rejects(add(), /Start it from what the plan was about/)
    const second = await add({ from: 'previous', goal: 'current-branch' })
    await planned(first)
    git(inRepo('api'), 'switch', '-qc', 'unrelated')
    assert.equal(await waiting(second), 'In api: "The first thing" was about feature, and unrelated is checked out now. Switch to feature first.')
    git(inRepo('api'), 'switch', '-q', 'feature')
    await started(second)
    assert.match(textFor(second), new RegExp(`- In api: The plan was about \`feature\`, which is at commit ${head.slice(0, 12)} now\\.`))
    assert.doesNotMatch(textFor(second), /- In site/)
    assert.equal(hub.tip('feature'), head)
  })

  test('a plan stays about its branch when another one becomes the default', async () => {
    const folder = folderWith({ api: newProject() })
    const hub = newHub(join(folder, 'api'))
    const { first, add, started, planned, textFor } = await newQueue({ goal: 'plan', folder, hub: null })
    const second = await add({ task: 'Two', goal: 'plan', from: 'previous' })
    await planned(first)
    const main = hub.tip('main')
    hub.git('update-ref', 'refs/heads/release', hub.git('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', `${main}^{tree}`, '-p', main, '-m', 'Newer'))
    hub.git('symbolic-ref', 'HEAD', 'refs/heads/release')
    await started(second)
    assert.match(textFor(second), /- In api: This plan is about `main`, commit/)
    const { branch, head } = loadRun(second).about.repos.api
    assert.deepEqual([branch, head], ['main', main])
  })

  test('what a plan was about is what it was told, and not what happened to be checked out', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const inRepo = (name) => join(folder, name)
    const hub = newHub(inRepo('api'))
    newHub(inRepo('site'))
    const { orca, first, add, waiting, started, planned, textFor } = await newQueue({ goal: 'current-branch', folder, hub: null })
    git(inRepo('api'), 'switch', '-qc', 'feature')
    await updateRun(first, (run) => void (run.start.repos.api.branch = 'feature'))
    const second = await add({ task: 'Two', goal: 'plan' })
    const third = await add({ task: 'Three', goal: 'plan', from: 'previous' })
    const fourth = await add({ task: 'Four', goal: 'current-branch', from: 'previous' })
    commit(inRepo('api'), 'feature.js', 'export {}\n')
    git(inRepo('api'), 'push', '-qu', 'origin', 'feature')
    assert.match(await review(first, { orca, repos: ['api'] }), /^APPROVED/)
    // Somebody else's work, which this folder doesn't have yet.
    const old = hub.tip('main')
    hub.git('update-ref', 'refs/heads/main', hub.git('-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit-tree', `${old}^{tree}`, '-p', old, '-m', 'Newer'))

    await started(second)
    assert.deepEqual([loadRun(second).about.repos.api.branch, loadRun(second).about.repos.api.head], ['main', hub.tip('main')])
    await planned(second)
    await started(third)
    assert.match(textFor(third), /- In api: This plan is about the latest `main`, commit [0-9a-f]{12}\. Something else is checked out now, so read the project at that commit/)
    assert.doesNotMatch(textFor(third), /- In site/)
    await planned(third)
    assert.equal(await waiting(fourth), 'In api: "Three" was about main, and feature is checked out now. Switch to main first.')
    git(inRepo('api'), 'switch', '-q', 'main')
    assert.equal(await waiting(fourth), `In api: "Three" was about commit ${hub.tip('main').slice(0, 7)}, and main doesn't have that here. Bring it up to date first.`)
    git(inRepo('api'), 'merge', '-q', '--ff-only', 'origin/main')
    await started(fourth)
  })

  test('a plan in between does not lose the pull request that the next one goes on top of', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const inRepo = (name) => join(folder, name)
    const hub = newHub(inRepo('api'))
    newHub(inRepo('site'))
    const { orca, first, add, started, planned, textFor } = await newQueue({ folder, hub: null })
    const second = await add({ task: 'Two', goal: 'plan', from: 'previous' })
    const third = await add({ task: 'Three', from: 'previous' })
    git(inRepo('api'), 'switch', '-qc', 'a')
    commit(inRepo('api'), 'a.js', 'export {}\n')
    git(inRepo('api'), 'push', '-qu', 'origin', 'a')
    const link = hub.open('a', 'main', { isDraft: false })
    assert.match(await review(first, { orca, repos: ['api'] }), /^APPROVED/)
    await started(second)
    await planned(second)
    await started(third)
    assert.ok(textFor(third).includes(`- In api: It builds on the branch that the plan was about. That's \`a\` (PR ${link})`))
    assert.equal(loadRun(third).start.repos.api.onto.pullRequest, link)
  })

  test('only what the task before changed has to be merged', async () => {
    const folder = folderWith({ api: newProject(), site: newProject() })
    const { orca, first, add, waiting, started } = await newQueue({ folder, hub: null })
    const inRepo = (name) => join(folder, name)
    const hubs = { api: newHub(inRepo('api')), site: newHub(inRepo('site')) }
    const deliver = (name, branch) => {
      git(inRepo(name), 'switch', '-qc', branch)
      commit(inRepo(name), `${branch}.js`, 'export {}\n')
      git(inRepo(name), 'push', '-qu', 'origin', branch)
      hubs[name].open(branch, 'main', { isDraft: false })
    }
    const second = await add({ task: 'Two' })
    const third = await add({ task: 'Three', when: 'merged' })
    deliver('api', 'a')
    deliver('site', 'a')
    await review(first, { orca, repos: ['api', 'site'] })
    await started(second)
    deliver('api', 'b')
    await review(second, { orca, repos: ['api'] })
    assert.match(await waiting(third), /starts when somebody has merged its pull request/)
    hubs.api.merge('b', '--merge')
    await started(third)
    assert.deepEqual([isOn(inRepo('api')).head, isOn(inRepo('site')).head], [hubs.api.tip('main'), hubs.site.tip('main')])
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

  test('nor can it go into a branch with that name somewhere else', async () => {
    const { folder, hub, id, check, push } = await onTop()
    git(folder, 'switch', '-qc', 'b')
    push('b')
    const theirs = hub.open('b', 'a', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    hub.change({ chosen: 'up/stream' })
    await assert.rejects(check(), /Your pull request goes into another repository than a, which it builds on\. Open one there instead\./)
    hub.set(theirs, { state: 'CLOSED' })
    hub.change({ chosen: null })
    hub.open('b', 'a')
    assert.match(await check(), /^APPROVED/)
    assert.equal(loadRun(id).status, 'approved')
  })

  test('nor after the one below was merged, when that branch has the same name too', async () => {
    const { folder, hub, id, check, push } = await onTop()
    git(folder, 'switch', '-qc', 'b')
    push('b')
    const theirs = hub.open('b', 'main', { into: 'up/stream', url: 'https://github.com/up/stream/pull/7' })
    hub.change({ chosen: 'up/stream' })
    hub.merge('a', '--merge')
    await assert.rejects(check(), /Your pull request goes into another repository than a, which it builds on\. Open one there instead\./)
    hub.set(theirs, { state: 'CLOSED' })
    hub.change({ chosen: null })
    hub.open('b', 'main')
    assert.match(await check(), /^APPROVED/)
    assert.equal(loadRun(id).status, 'approved')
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

  test('when the branch below goes into the one below that, so does this one', async () => {
    const { folder, hub, id, add, started, approved, orca } = await onTop()
    await approved(id, 'b', 'a')
    hub.set('b', { isDraft: false })
    const third = await add({ from: 'previous' })
    await started(third)
    git(folder, 'switch', '-qc', 'c')
    const c = commit(folder, 'c.js', 'export {}\n')
    git(folder, 'push', '-qu', 'origin', 'c')
    hub.open('c', 'b')
    const check = () => review(third, { orca })
    hub.merge('b', '--squash')
    hub.git('update-ref', '-d', 'refs/heads/b')
    hub.set('c', { base: 'main' })
    await assert.rejects(check(), /Your pull request goes into main, but b was merged, and that work is in a\. Change that first: gh pr edit https:\S+ --base a/)
    hub.set('c', { base: 'a' })
    assert.match(await check(), /^APPROVED/)
    // And from there into the default one.
    hub.merge('a', '--squash')
    hub.set('c', { base: 'main' })
    assert.match(await check(), /^APPROVED/)
    assert.equal(loadRun(third).rounds.at(-1).commits[0].id, c)
  })
})
