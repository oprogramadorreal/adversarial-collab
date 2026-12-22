// "Commits on this branch": the work stays on the branch that was checked out at the start.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { approve, block, commit, fakeGitHub, fakeOrca, folderWith, git, newProject, newRun, projectOnGitHub, work, write } from './helpers.mjs'
import { review } from '../src/review.mjs'
import { loadRun } from '../src/store.mjs'

fakeGitHub()

const headOf = (folder) => git(folder, 'rev-parse', 'HEAD')
/** Commits on whatever branch this is. The number of the commit makes each one different. */
let commits = 0
const add = (folder) => commit(folder, 'app.js', `export const answer = ${++commits}\n`)
function addAndPush(folder) {
  const id = add(folder)
  git(folder, 'push', '-q', 'origin', 'HEAD')
  return id
}

async function begin(workspace, answer = approve) {
  const { id, orca } = await newRun({ goal: 'current-branch', workspace, orca: fakeOrca(answer) })
  return { id, orca, start: loadRun(id).start, check: (...repos) => review(id, { orca, repos }) }
}

describe('without an open pull request', { concurrency: 4 }, () => {
  test('commits that are pushed to main are reviewed there, and nobody is told to open a pull request', async () => {
    const folder = newProject()
    const { id, orca, start, check } = await begin(folder)
    assert.deepEqual([start.head, start.branch], [headOf(folder), 'main'])
    // Somebody's fork can have a pull request from a branch called main.
    write(folder, '.git/github', JSON.stringify({ pullRequests: [{ url: 'from a fork', headRefName: 'main', headRefOid: start.head, baseRefName: 'main' }], compared: {} }))

    await assert.rejects(check(), /main has no new commits since this task started/)
    const first = add(folder)
    await assert.rejects(check(), /isn't on origin yet\. Push it first: git push -u origin main$/)
    git(folder, 'push', '-q', 'origin', 'main')
    const text = await check()
    assert.match(text, new RegExp(`^APPROVED: commit ${first} [^]*Next: tell the user that the work is on main\\. Don't open a PR\\.$`))
    assert.match(orca.sent[0].text, new RegExp(`Commit: ${first}\nBranch: main\nEverything it changes since the task started: git diff ${start.head} ${first}\n`))
    assert.deepEqual(loadRun(id).pullRequests, { '': null })

    const second = addAndPush(folder)
    orca.answer = block
    assert.match(await check(), new RegExp(`^BLOCKED: commit ${second} .*round 2 of 3`))
    assert.match(orca.sent[1].text, new RegExp(`git diff ${start.head} ${second}\n`), 'still everything since the start')
    assert.equal(loadRun(id).status, 'running', 'the old approval is gone')
  })

  test('without a remote there is nothing to push', async () => {
    const folder = newProject({ remote: false })
    const { check } = await begin(folder)
    const id = add(folder)
    assert.match(await check(), new RegExp(`^APPROVED: commit ${id} [^]*the work is on main\\. Don't open a PR\\.$`))
  })

  test('what the branch had before is not part of the review', async () => {
    const folder = newProject()
    work(folder, 'an earlier task\n')
    const before = headOf(folder)
    const { orca, check } = await begin(folder)
    const id = addAndPush(folder)
    assert.match(await check(), /^APPROVED[^]*the work is on feature\./)
    assert.match(orca.sent[0].text, new RegExp(`git diff ${before} ${id}\n`))
  })

  test('another branch is refused, before a review and during one', async () => {
    const folder = newProject()
    const { orca, check } = await begin(folder)
    work(folder)
    await assert.rejects(check(), /You're on feature, but the user wants this task on main\. Move your work there/)
    assert.equal(orca.sent.length, 0)
    git(folder, 'switch', '-q', 'main')
    addAndPush(folder)
    orca.answer = (text) => {
      git(folder, 'switch', '-q', 'feature')
      return approve(text)
    }
    assert.match(await check(), /^OUTDATED: .*Something changed during the review\. You're on feature/)
  })

  test('a branch that lost what it had at the start is refused', async () => {
    const folder = newProject({ remote: false })
    add(folder)
    const { orca, start, check } = await begin(folder)
    git(folder, 'commit', '-q', '--amend', '-m', 'Rewritten')
    add(folder)
    await assert.rejects(check(), new RegExp(`main no longer has the commit that this task started from, ${start.head.slice(0, 12)}\\. .*start a new task`))
    assert.equal(orca.sent.length, 0)

    // Commits that somebody else made are fine once they're merged.
    git(folder, 'reset', '-q', '--hard', start.head)
    git(folder, 'switch', '-qc', 'theirs')
    commit(folder, 'other.js', 'x\n')
    git(folder, 'switch', '-q', 'main')
    add(folder)
    git(folder, 'merge', '-q', '--no-edit', 'theirs')
    assert.match(await check(), /^APPROVED/)
  })

  test('a commit during the review cancels the approval', async () => {
    const folder = newProject()
    const { id, orca, check } = await begin(folder)
    addAndPush(folder)
    orca.answer = (text) => {
      addAndPush(folder)
      return approve(text)
    }
    assert.match(await check(), /^OUTDATED: .*The latest commit changed during the review/)
    assert.equal(loadRun(id).status, 'running')
  })

  test('the branch that it follows is where the commits have to be, unless that is main', async () => {
    const folder = newProject()
    // This is how Orca makes the branch of a new workspace.
    git(folder, 'switch', '-qc', 'feature', 'origin/main')
    const { check } = await begin(folder)
    add(folder)
    git(folder, 'push', '-q', 'origin', 'feature:main')
    await assert.rejects(check(), /isn't on origin yet\. Push it first: git push -u origin feature$/)
    git(folder, 'push', '-qu', 'origin', 'feature:me/feature')
    assert.match(await check(), /^APPROVED/)
    add(folder)
    git(folder, 'push', '-q', 'origin', 'feature')
    await assert.rejects(check(), /isn't on origin\/me\/feature, which feature follows/)
  })
})

/** As GitHub describes the repository that this remote is, for a pull request from there. */
function repositoryAt(folder, remote = 'origin') {
  const [login, name] = git(folder, 'remote', 'get-url', remote).split('/').slice(-2)
  return { headRepository: { name }, headRepositoryOwner: { login } }
}

describe('with an open pull request', { concurrency: 4 }, () => {
  test('it is waited for in the first review too, but one from a fork is not', async () => {
    const { folder, link, has } = projectOnGitHub()
    const { orca, start, check } = await begin(folder)
    const head = addAndPush(folder)
    // GitHub still shows the commit before.
    has({ headRefOid: start.head, ...repositoryAt(folder) })
    await assert.rejects(check(), { message: /pull\/1 doesn't have your latest commit, [0-9a-f]{12}, yet.*Try again/, isTemporary: true })
    assert.equal(orca.sent.length, 0)
    has({ headRefOid: head, ...repositoryAt(folder) })
    assert.match(await check(), new RegExp(`^APPROVED: [^]*the latest commit of ${link} is still ${head} `))

    addAndPush(folder)
    const fork = { headRepository: { name: 'b' }, headRepositoryOwner: { login: 'somebody' } }
    has({ url: `${link}2`, headRefOid: start.head, ...fork })
    assert.match(await check(), /^APPROVED: [^]*Don't open a PR\.$/)
  })

  test('the work goes where the pull request comes from, whatever the branch follows later', async () => {
    const { folder, link, has } = projectOnGitHub()
    git(folder, 'push', '-qu', 'origin', 'feature:me/feature')
    has({ headRefName: 'me/feature' })
    const { orca, start, check } = await begin(folder)
    assert.deepEqual(start.pushed, { upstream: 'origin/me/feature', sameName: ['origin/feature'] })
    const head = add(folder)
    git(folder, 'push', '-qu', 'origin', 'feature')
    await assert.rejects(check(), /isn't on origin\/me\/feature, where feature already was when this task started\. Push it there: git push origin feature:me\/feature$/)
    assert.equal(orca.sent.length, 0)
    git(folder, 'push', '-q', 'origin', 'feature:me/feature')
    has({ headRefName: 'me/feature', headRefOid: head })
    assert.match(await check(), new RegExp(`^APPROVED: [^]*the latest commit of ${link} is still ${head} `))
  })

  test('a branch that was pushed without following anything stays there too', async () => {
    const { folder, has } = projectOnGitHub()
    git(folder, 'branch', '-q', '--unset-upstream')
    has({})
    const { start, check } = await begin(folder)
    assert.deepEqual(start.pushed, { upstream: null, sameName: ['origin/feature'] })
    const head = add(folder)
    git(folder, 'push', '-qu', 'origin', 'feature:another-name')
    await assert.rejects(check(), /isn't on origin yet\. Push it first: git push -u origin feature$/)
    git(folder, 'push', '-q', 'origin', 'feature')
    has({ headRefOid: head })
    assert.match(await check(), /^APPROVED/)
  })

  test('it has to have the approved commit, and it stays as the user left it', async () => {
    const { folder, link, has } = projectOnGitHub()
    has({})
    const { id, orca, start, check } = await begin(folder)
    const first = addAndPush(folder)
    has({ headRefOid: first })
    const text = await check()
    assert.match(text, new RegExp(`^APPROVED: commit ${first} [^]*Next: confirm that the latest commit of ${link} is still ${first} and that the checks pass\\. Then tell the user that the work is on feature\\. Leave the PR as a draft or ready, as it is, and don't merge it\\.$`))
    // The pull request also has earlier work. This is only what the task added.
    assert.match(orca.sent[0].text, new RegExp(`git diff ${start.head} ${first}\n`))
    assert.deepEqual(loadRun(id).pullRequests, { '': link })

    const second = addAndPush(folder)
    await assert.rejects(check(), { message: /pull\/1 doesn't have your latest commit, [0-9a-f]{12}, yet.*Try again/, isTemporary: true })
    assert.equal(orca.sent.length, 1)
    has({ headRefOid: second })
    assert.match(await check(), new RegExp(`^APPROVED: commit ${second} .*round 2 of 3`))
  })

  test('one that only shows up during the review changes nothing about the approval', async () => {
    const { folder, link, has } = projectOnGitHub()
    has()
    const { id, orca, check } = await begin(folder)
    const head = addAndPush(folder)
    orca.answer = (text) => {
      has({ headRefOid: head })
      return approve(text)
    }
    assert.match(await check(), new RegExp(`^APPROVED: .*round 1 of 3[^]*the latest commit of ${link} is still ${head} `))
    assert.deepEqual(loadRun(id).pullRequests, { '': link })
  })
})

describe('in a folder with several repositories', { concurrency: 4 }, () => {
  test('each one stays on its own branch, with and without a remote', async () => {
    const site = newProject({ remote: false })
    git(site, 'switch', '-qc', 'redesign')
    const folder = folderWith({ api: newProject(), site })
    const at = (repo) => join(folder, repo)
    const { id, orca, start, check } = await begin(folder)
    assert.deepEqual([start.repos.api.branch, start.repos.site.branch], ['main', 'redesign'])
    add(at('api'))
    git(at('site'), 'switch', '-q', 'main')
    add(at('site'))
    await assert.rejects(check('site'), /In site: You're on main, but the user wants this task on redesign/)
    git(at('site'), 'switch', '-q', 'redesign')
    add(at('site'))
    await assert.rejects(check('api', 'site'), /In api: Your latest commit, \w+, isn't on origin yet/)
    git(at('api'), 'push', '-q', 'origin', 'main')
    assert.match(await check('api', 'site'), /^APPROVED: commits [^]*Next: tell the user that the work is on main, redesign\. Don't open a PR\.$/)
    assert.deepEqual(loadRun(id).rounds[0].commits.map(({ repo, branch, isPushed }) => [repo, branch, isPushed]), [['api', 'main', true], ['site', 'redesign', false]])
    assert.match(orca.sent[0].text, new RegExp(`/api" diff ${start.repos.api.head} [^]*/site" diff ${start.repos.site.head} `))
  })

  test('each open pull request is named', async () => {
    const [one, two] = [projectOnGitHub(), projectOnGitHub()]
    const folder = folderWith({ api: one.folder, site: two.folder, docs: newProject({ remote: false }) })
    const { check } = await begin(folder)
    const heads = ['api', 'site'].map((repo) => addAndPush(join(folder, repo)))
    for (const [index, repo] of ['api', 'site'].entries()) {
      const pullRequests = [{ url: `${one.link}${index}`, headRefName: 'feature', headRefOid: heads[index], baseRefName: 'main' }]
      write(folder, `${repo}/.git/github`, JSON.stringify({ pullRequests, compared: {} }))
    }
    assert.match(await check('api', 'site'), /Next: for each PR \(\S+pull\/10, \S+pull\/11\), confirm that its latest commit is still the one above [^]*Leave the PRs as drafts or ready, as they are, and don't merge them\.$/)
    add(join(folder, 'docs'))
    assert.match(await check('docs', 'site'), new RegExp(`Next: confirm that the latest commit of \\S+pull/11 is still ${heads[1]} `))
  })
})
