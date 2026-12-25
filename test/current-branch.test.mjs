// "Commits on this branch": the work stays on the branch that was checked out at the start.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { approve, block, commit, fakeGitHub, fakeOrca, folderWith, git, newProject, newRun, projectOnGitHub, work, write } from './helpers.mjs'
import { pushCommand } from '../src/git.mjs'
import { review } from '../src/review.mjs'
import { seePrompts } from '../src/start.mjs'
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
    assert.deepEqual([start.head, start.branch, start.remote, start.isNew], [headOf(folder), 'main', 'origin', undefined])
    // Somebody's fork can have a pull request from a branch called main.
    write(folder, '.git/github', JSON.stringify({ pullRequests: [{ url: 'https://github.com/a/b/pull/9', headRefName: 'main', headRefOid: start.head, headRepository: { name: 'b' }, headRepositoryOwner: { login: 'somebody' } }], compared: { [`repos/${repoAt(folder)}`]: repoAt(folder) } }))

    await assert.rejects(check(), /main has no new commits since this task started/)
    const first = add(folder)
    await assert.rejects(check(), /isn't on origin yet\. Push it first: git push origin refs\/heads\/main:refs\/heads\/main$/)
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

  test('a new branch goes to the branch with the same name, not to the main one it was made from', async () => {
    const folder = newProject()
    // This is how Orca makes the branch of a new workspace.
    git(folder, 'switch', '-qc', 'feature', 'origin/main')
    const { start, check } = await begin(folder)
    assert.deepEqual([start.remote, start.isNew], ['origin', true])
    add(folder)
    const isMissing = /isn't on origin yet\. Push it first: git push -u origin refs\/heads\/feature:refs\/heads\/feature$/
    git(folder, 'push', '-q', 'origin', 'feature:main')
    await assert.rejects(check(), isMissing)
    git(folder, 'push', '-qu', 'origin', 'feature:another-name')
    await assert.rejects(check(), isMissing)
    // Without write access to origin, it goes to a fork.
    git(folder, 'clone', '-q', '--bare', '.', `${folder}-fork`)
    git(folder, 'remote', 'add', 'fork', `${folder}-fork`)
    git(folder, 'push', '-qu', 'fork', 'feature')
    assert.match(await check(), /^APPROVED/)
  })
})

describe('where the branch goes', { concurrency: 4 }, () => {
  const starts = (workspace) => begin(workspace).then(({ start }) => start.remote)

  test('the remote that has it stays the one, whatever it follows later', async () => {
    const folder = newProject()
    git(folder, 'clone', '-q', '--bare', '.', `${folder}-fork`)
    git(folder, 'remote', 'add', 'fork', `${folder}-fork`)
    git(folder, 'switch', '-qc', 'feature', 'origin/main')
    git(folder, 'push', '-q', 'fork', 'feature')
    // It follows main on origin, but only the fork has it.
    const { start, orca, check } = await begin(folder)
    assert.equal(start.remote, 'fork')
    add(folder)
    git(folder, 'push', '-qu', 'origin', 'feature')
    await assert.rejects(check(), /isn't on fork yet\. Push it first: git push fork refs\/heads\/feature:refs\/heads\/feature$/)
    assert.equal(orca.sent.length, 0)
    git(folder, 'push', '-q', 'fork', 'feature')
    assert.match(await check(), /^APPROVED/)

    git(folder, 'branch', '-q', '--unset-upstream')
    await assert.rejects(starts(folder), /It isn't clear where to push feature, because there's fork\/feature and origin\/feature\. Choose the one to follow, like this: git branch -u fork\/feature\. Then start again/)
    git(folder, 'branch', '-qu', 'fork/feature')
    assert.equal(await starts(folder), 'fork')
  })

  /** Adds a fork, and does exactly what the lead was told to do to push. */
  function withFork() {
    const folder = newProject()
    git(folder, 'branch', '-qu', 'origin/main')
    const fork = `${folder}-fork`.replaceAll('\\', '/')
    git(folder, 'clone', '-q', '--bare', '.', fork)
    git(folder, 'remote', 'add', 'fork', fork)
    const at = (remote, branch) => git(folder, 'ls-remote', remote, `refs/heads/${branch}`).split('\t')[0]
    const pushAsTold = (orca) => git(folder, ...orca.launched[1].prompt.match(/goes to the right place: `git (push [^`]+)`/)[1].split(' '))
    return { folder, fork, at, pushAsTold }
  }

  test("Git's own settings for where to push count, and the lead knows the place before it pushes", async () => {
    for (const setting of ['branch.main.pushRemote', 'remote.pushDefault']) {
      const { folder, at, pushAsTold } = withFork()
      git(folder, 'config', setting, 'fork')
      onGitHub(folder, [])
      const { id, orca, start, check } = await begin(folder)
      assert.equal(start.remote, 'fork')
      const head = add(folder)
      await assert.rejects(check(), /isn't on fork yet\. Push it first: git push fork refs\/heads\/main:refs\/heads\/main$/)
      pushAsTold(orca)
      assert.deepEqual([at('fork', 'main'), at('origin', 'main')], [head, start.head], setting)
      assert.equal(git(folder, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main', 'it still reads from there')
      onGitHub(folder, [{ headRefName: 'main', repo: repoAt(folder, 'fork'), headRefOid: head }])
      assert.match(await check(), /^APPROVED/)
      assert.deepEqual(loadRun(id).pullRequests, { '': LINK })
    }
    const { folder } = withFork()
    git(folder, 'config', 'remote.pushDefault', 'gone')
    await assert.rejects(begin(folder), /Git's pushRemote or pushDefault setting says gone, and there's no remote with that name/)
  })

  test('a remote can be pushed to another address than it is read from, and to several', async () => {
    const { folder, fork, at, pushAsTold } = withFork()
    git(folder, 'remote', 'set-url', '--push', 'origin', fork)
    const { id, orca, start, check } = await begin(folder)
    const head = add(folder)
    await assert.rejects(check(), /isn't on origin yet/)
    pushAsTold(orca)
    assert.deepEqual([at('fork', 'main'), at('origin', 'main')], [head, start.head])
    onGitHub(folder, [{ headRefName: 'main', repo: repoAt(folder, 'fork'), headRefOid: head }])
    assert.match(await check(), /^APPROVED/)
    assert.deepEqual(loadRun(id).pullRequests, { '': LINK })

    git(folder, 'remote', 'set-url', '--push', '--add', 'origin', git(folder, 'remote', 'get-url', 'origin'))
    const next = add(folder)
    git(folder, 'push', '-q', 'fork', 'main')
    await assert.rejects(check(), /isn't on origin yet/, 'only one of them has it')
    pushAsTold(orca)
    assert.equal(at('origin', 'main'), next)
    onGitHub(folder, [{ headRefName: 'main', repo: repoAt(folder, 'fork'), headRefOid: next }])
    assert.match(await check(), /^APPROVED/)
  })

  test('no setting can send the push to another branch', async () => {
    const { folder, at, pushAsTold } = withFork()
    git(folder, 'config', 'remote.origin.push', 'refs/heads/main:refs/heads/release')
    git(folder, 'config', 'push.default', 'upstream')
    const { orca, check } = await begin(folder)
    const head = add(folder)
    pushAsTold(orca)
    assert.deepEqual([at('origin', 'main'), at('origin', 'release')], [head, ''])
    assert.match(await check(), /^APPROVED/)
  })

  test('a name that a shell would run is only a name, in PowerShell too', async () => {
    assert.equal(pushCommand({ remote: 'origin', branch: 'fix/a_b-1.0' }), 'git push origin refs/heads/fix/a_b-1.0:refs/heads/fix/a_b-1.0')
    assert.equal(pushCommand({ remote: 'team$docs', branch: '$(id);x' }), "git push 'team$docs' 'refs/heads/$(id);x:refs/heads/$(id);x'")
    // Every shell has another way to write a quote inside of quotes.
    for (const name of ["o'neil", 'o"neil', 'o\u2019neil']) {
      for (const names of [{ remote: 'origin', branch: name }, { remote: name, branch: 'main' }]) assert.throws(() => pushCommand(names), /can't go in a command safely.*Give it a simpler name, then start again/)
    }
    assert.throws(() => pushCommand({ remote: '--all', branch: 'main' }), /can't go in a command safely/)

    const folder = newProject()
    git(folder, 'switch', '-qc', "team/o'neil")
    const orca = fakeOrca()
    await assert.rejects(newRun({ goal: 'current-branch', workspace: folder, orca }), /o'neil\S* can't go in a command safely/)
    assert.equal(orca.launched.length, 0)
  })

  test('when it follows a branch with another name, the user has to say what that is, before any chat opens', async () => {
    const { folder } = projectOnGitHub()
    git(folder, 'push', '-q', 'origin', 'release/1.0', 'feature:me/feature')
    for (const upstream of ['origin/release/1.0', 'origin/me/feature']) {
      git(folder, 'branch', '-qu', upstream)
      const orca = fakeOrca()
      await assert.rejects(newRun({ goal: 'current-branch', workspace: folder, orca }), new RegExp(`It isn't clear where to push feature, because it follows ${upstream}\\..*git branch -m ${upstream.slice(7)}\\..*git branch --unset-upstream\\. Then start again`))
      assert.equal(orca.launched.length, 0)
    }
    // Both of the ways out that it names work.
    git(folder, 'branch', '-qm', 'me/feature')
    assert.equal(await starts(folder), 'origin')
    git(folder, 'branch', '-qm', 'feature')
    git(folder, 'branch', '-q', '--unset-upstream')
    assert.equal(await starts(folder), 'origin')
  })
})

/** The repository of a remote, as GitHub writes it. */
const repoAt = (folder, remote = 'origin') => git(folder, 'remote', 'get-url', remote).split('/').slice(-2).join('/')
/** Sets what GitHub has: pull requests from a branch called feature, and the names that it knows for repositories. */
function onGitHub(folder, pullRequests, names = {}) {
  const described = pullRequests.map(({ repo, ...more }) => {
    const [login, name] = repo.split('/')
    return { url: LINK, headRefName: 'feature', headRepository: { name }, headRepositoryOwner: { login }, ...more }
  })
  write(folder, '.git/github', JSON.stringify({ pullRequests: described, compared: Object.fromEntries(Object.entries(names).map(([name, now]) => [`repos/${name}`, now])) }))
}
const LINK = 'https://github.com/a/b/pull/1'
const FORK = { url: 'https://github.com/a/b/pull/2', repo: 'somebody/b' }

/** A branch called feature that was already pushed. */
function pushedBranch() {
  const folder = newProject()
  work(folder, 'an earlier task\n')
  return { folder, repo: repoAt(folder) }
}

describe('with an open pull request', { concurrency: 4 }, () => {
  test('it has to have the approved commit, and it stays as the user left it', async () => {
    const { folder, repo } = pushedBranch()
    const { id, orca, start, check } = await begin(folder)
    const first = addAndPush(folder)
    // Right after a push, GitHub can still show the commit before, also in the first review.
    onGitHub(folder, [{ repo, headRefOid: start.head }])
    const isLate = { message: /pull\/1 doesn't have your latest commit, [0-9a-f]{12}, yet.*Try again/, isTemporary: true }
    await assert.rejects(check(), isLate)
    onGitHub(folder, [{ repo, headRefOid: first }])
    const text = await check()
    assert.match(text, new RegExp(`^APPROVED: commit ${first} [^]*Next: confirm that the latest commit of ${LINK} is still ${first} and that the checks pass\\. Then tell the user that the work is on feature\\. Leave the PR as a draft or ready, as it is, and don't merge it\\.$`))
    // The pull request also has earlier work. This is only what the task added.
    assert.match(orca.sent[0].text, new RegExp(`git diff ${start.head} ${first}\n`))
    assert.deepEqual(loadRun(id).pullRequests, { '': LINK })

    const second = addAndPush(folder)
    await assert.rejects(check(), isLate)
    assert.equal(orca.sent.length, 1)
    onGitHub(folder, [{ repo, headRefOid: second }])
    assert.match(await check(), new RegExp(`^APPROVED: commit ${second} .*round 2 of 3`))
  })

  test('one that is opened during the review changes nothing about the approval', async () => {
    const { folder, repo } = pushedBranch()
    onGitHub(folder, [])
    const { id, orca, check } = await begin(folder)
    const head = addAndPush(folder)
    orca.answer = (text) => {
      onGitHub(folder, [{ repo, headRefOid: head }])
      return approve(text)
    }
    assert.match(await check(), new RegExp(`^APPROVED: .*round 1 of 3[^]*the latest commit of ${LINK} is still ${head} `))
    assert.deepEqual(loadRun(id).pullRequests, { '': LINK })
  })

  test('one from a fork never counts, not even with the same commit', async () => {
    const { folder, repo } = pushedBranch()
    const { id, orca, start, check } = await begin(folder)
    const head = addAndPush(folder)
    const fork = { ...FORK, headRefOid: head }
    onGitHub(folder, [fork, { repo, headRefOid: start.head }])
    await assert.rejects(check(), { message: /pull\/1 doesn't have your latest commit/, isTemporary: true })
    assert.equal(orca.sent.length, 0)
    onGitHub(folder, [fork, { repo, headRefOid: head }])
    assert.match(await check(), /^APPROVED/)
    assert.deepEqual(loadRun(id).pullRequests, { '': LINK })

    addAndPush(folder)
    onGitHub(folder, [{ ...FORK, headRefOid: headOf(folder) }], { [repo]: repo })
    assert.match(await check(), /^APPROVED: [^]*Don't open a PR\.$/)
    assert.deepEqual(loadRun(id).pullRequests, { '': null })
  })

  test('it is found when the repository has a new name on GitHub, and silence is no answer', async () => {
    const { folder, repo } = pushedBranch()
    const { id, orca, check } = await begin(folder)
    const head = addAndPush(folder)
    const renamed = [{ repo: 'New-Owner/New-Name', headRefOid: head }]
    onGitHub(folder, renamed)
    await assert.rejects(check(), { message: /Couldn't ask GitHub about the pull request\. Try again/, isTemporary: true })
    assert.equal(orca.sent.length, 0)
    onGitHub(folder, renamed, { [repo]: 'new-owner/new-name' })
    assert.match(await check(), /^APPROVED/)
    assert.deepEqual(loadRun(id).pullRequests, { '': LINK })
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

  test('the lead hears about every one that is pushed in another way, however many there are', async () => {
    const names = Array.from({ length: 18 }, (_, index) => `repo-${String(index).padStart(2, '0')}`)
    const folder = folderWith(Object.fromEntries(names.map((name) => [name, newProject({ remote: false })])))
    for (const [index, name] of names.entries()) {
      // Written directly, because starting Git this often is slow on Windows.
      const config = readFileSync(join(folder, name, '.git', 'config'), 'utf8') + `\n[remote "${index ? 'fork' : 'team$docs'}"]\n\turl = nowhere\n`
      write(folder, `${name}/.git/config`, index === 16 ? `${config}[remote]\n\tpushDefault = gone\n` : config)
    }
    write(folder, 'repo-17/.git/HEAD', "ref: refs/heads/o'neil\n")
    const [lead] = await seePrompts({ lead: 'claude', reviewers: 1, goal: 'current-branch', workspace: folder })
    assert.equal(lead.problem, '')
    const [{ text }] = lead.results
    assert.ok(text.includes("repo-00: `git push -u 'team$docs' refs/heads/main:refs/heads/main`, "))
    for (const name of names.slice(1, 16)) assert.ok(text.includes(`${name}: \`git push -u fork refs/heads/main:refs/heads/main\``), name)
    assert.match(text, /Also repo-16, repo-17: it isn't clear where to push/)
    assert.doesNotMatch(text, /and \d+ more/)
  })

  test('one where nobody knows where to push is left out, and the others go on', async () => {
    const site = newProject()
    git(site, 'switch', '-qc', 'redesign')
    git(site, 'push', '-qu', 'origin', 'redesign:me/redesign')
    const docs = newProject()
    git(docs, 'remote', 'rename', 'origin', 'mirror')
    const folder = folderWith({ api: newProject({ remote: false }), site, docs })
    const { orca, check } = await begin(folder)
    assert.match(orca.launched[1].prompt, /`git push origin refs\/heads\/<branch>:refs\/heads\/<branch>`\. In these, use this instead: docs: `git push mirror refs\/heads\/main:refs\/heads\/main`\. If there's no remote, just commit as you go\./)
    assert.match(orca.launched[1].prompt, /Leave the other repositories alone\. Also site: it isn't clear where to push the branch there, so if the task needs it, stop and tell me\. One review/)
    addAndPush(join(folder, 'site'))
    await assert.rejects(check('site'), /^Problem: In site: It isn't clear where to push redesign, because it follows origin\/me\/redesign\. .*Then start again\. Tell the user\.$/)
    add(join(folder, 'api'))
    assert.match(await check('api'), /^APPROVED/)
  })

  test('each open pull request is named', async () => {
    const folder = folderWith({ api: pushedBranch().folder, site: pushedBranch().folder, docs: newProject({ remote: false }) })
    const { check } = await begin(folder)
    const heads = ['api', 'site'].map((repo) => addAndPush(join(folder, repo)))
    for (const [index, repo] of ['api', 'site'].entries()) {
      onGitHub(join(folder, repo), [{ url: `${LINK}${index}`, repo: repoAt(join(folder, repo)), headRefOid: heads[index] }])
    }
    assert.match(await check('api', 'site'), /Next: for each PR \(\S+pull\/10, \S+pull\/11\), confirm that its latest commit is still the one above [^]*Leave the PRs as drafts or ready, as they are, and don't merge them\.$/)
    add(join(folder, 'docs'))
    assert.match(await check('docs', 'site'), new RegExp(`Next: confirm that the latest commit of \\S+pull/11 is still ${heads[1]} `))
  })
})
