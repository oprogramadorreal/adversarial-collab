import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, fakeGitHub, fakeSsh, folderWith, git, newFolder, newProject, projectOnGitHub, work, write } from './helpers.mjs'
import { changedRepos, commitToReview, EMPTY_TREE, isAt, isSamePlace, knownMainBranch, lookAt, lookInside, reposIn, withoutSecrets } from '../src/git.mjs'

fakeGitHub()

/** What a run remembers from its start. */
async function begin(workspace, goal = 'pr') {
  const project = await lookAt(workspace)
  return { workspace, goal, start: { head: project?.head ?? null, changes: project?.changes ?? {} } }
}

test('an address is a repository on one host, however it is written', async () => {
  const link = 'https://github.com/Owner/project/pull/7'
  for (const address of ['https://github.com/owner/Project', 'https://me:secret@github.com/owner/project.git/', 'http://www.github.com/owner/project', 'git@github.com:owner/project.git', 'github.com:owner/project', 'ssh://git@github.com:22/owner/project.git', 'ssh://git@ssh.github.com:443/owner/project', 'git://github.com/owner/project.git']) {
    assert.equal(await isAt(address, link), true, address)
    assert.equal(await isAt(address, link.replace('github.com', 'example.ghe.com')), false, address)
    assert.equal(await isAt(address, link.replace('project', 'other')), false, address)
  }
  assert.equal(await isAt('git@example.ghe.com:owner/project.git', 'https://example.ghe.com/owner/project/pull/7'), true)
  assert.equal(await isAt('https://git.example.com/owner/project.git', 'https://git.example.com/owner/project/pull/7'), true)
  for (const address of ['https://gitlab.com/owner/project', 'https://notgithub.com/owner/project', 'https://github.com.example.com/owner/project']) assert.equal(await isAt(address, link), false, address)
  // A folder has no host.
  for (const address of ['/srv/owner/project.git', '../owner/project', 'file:///srv/owner/project']) assert.equal(await isAt(address, link), true, address)
})

test('a name from the SSH settings is the host that SSH says, and never any host', async () => {
  const link = 'https://github.com/owner/project/pull/7'
  fakeSsh({ work: 'github.com', Work: 'gitlab.com', w: 'github.com', C: 'gitlab.com' })
  for (const address of ['work:owner/project.git', 'git@work:owner/project', 'ssh://git@work/owner/project', 'ssh://git@work:22/owner/project.git', 'git@w:owner/project']) assert.equal(await isAt(address, link), true, address)
  for (const address of ['Work:owner/project.git', 'git@Work:owner/project', 'work:owner/other']) assert.equal(await isAt(address, link), false, address)
  // Git takes a single letter for a drive, but only on Windows.
  assert.equal(await isAt('C:/git/owner/project', link), process.platform === 'win32')
  fakeSsh(null)
  for (const address of ['lost:owner/project', 'git@lost:owner/project', 'ssh://lost/owner/project']) await assert.rejects(isAt(address, link), /Couldn't find out which server "lost" is, so it isn't clear which repository that means\. Look at what this says: ssh -G lost/, address)
})

test('the same repository can have several addresses, and the same name can be several repositories', async () => {
  const folder = newFolder()
  const isSame = (one, other) => isSamePlace(folder, [one], ['https://example.com/a/b', other])
  assert.equal(await isSame('https://github.com/owner/project.git', 'git@github.com:Owner/Project'), true)
  assert.equal(await isSame('https://git.example.com/group/one/project', 'https://me:secret@git.example.com/group/one/project.git'), true)
  assert.equal(await isSame('https://git.example.com/group/one/project', 'https://git.example.com/other/one/project'), false)
  assert.equal(await isSame('https://git.example.com/one/project', 'https://github.com/one/project'), false)
  assert.equal(await isSame('/srv/one/project', '/srv/one/project'), true)
  assert.equal(await isSame('/srv/one/project', '/home/one/project'), false)
  assert.equal(withoutSecrets('https://me:secret@github.com/owner/project'), 'https://github.com/owner/project')
  assert.equal(withoutSecrets('git@github.com:owner/project'), 'git@github.com:owner/project')
})

test('the default branch only has a name when every remote agrees about it', async () => {
  const folder = newProject()
  assert.equal(await knownMainBranch(folder), 'main')
  git(folder, 'remote', 'add', 'upstream', 'https://github.com/up/stream')
  assert.equal(await knownMainBranch(folder), null)
  for (const name of ['main', 'trunk']) {
    git(folder, 'symbolic-ref', 'refs/remotes/upstream/HEAD', `refs/remotes/upstream/${name}`)
    assert.equal(await knownMainBranch(folder), name === 'main' ? 'main' : null)
  }
})

describe('a folder with several repositories', { concurrency: 4 }, () => {
  test('they are found a few levels deep, but not inside each other or in hidden folders', async () => {
    const local = () => newProject({ remote: false })
    const folder = folderWith({ 'my api': local(), 'my api/vendor/lib': local(), 'client/site': local(), 'a/b/c/too-deep': local(), 'node_modules/package': local(), '.cache/copy': local() })
    write(folder, 'notes.txt', 'not a folder')
    assert.deepEqual(await reposIn(folder), ['client/site', 'my api'])
    assert.deepEqual(await reposIn(join(folder, 'gone')), [])
    assert.equal(await lookInside(newFolder()), null)
    assert.equal(await lookInside(join(folder, 'my api')), null, 'a repository is not a folder of repositories')
  })

  test('what was there at the start is remembered for each one, and any change shows', async () => {
    const folder = folderWith({ api: newProject({ remote: false }), site: newProject({ remote: false }), docs: newProject({ remote: false }) })
    write(join(folder, 'site'), 'notes.txt', 'mine')
    const start = await lookInside(folder)
    assert.deepEqual(Object.entries(start).map(([repo, { head, changes }]) => [repo, head.length, Object.keys(changes)]).sort(), [['api', 40, []], ['docs', 40, []], ['site', 40, ['notes.txt']]])
    assert.deepEqual(await changedRepos(folder, start), [])
    write(join(folder, 'site'), 'notes.txt', 'changed')
    work(join(folder, 'api'))
    git(folder, 'init', '-q', 'new')
    assert.deepEqual(await changedRepos(folder, start), ['api', 'new', 'site'])
  })

  test('one that Git cannot read is not taken for a folder without repositories', async () => {
    const folder = newFolder()
    mkdirSync(join(folder, 'api', '.git'), { recursive: true })
    const some = folderWith({ api: newProject({ remote: false }), site: newProject({ remote: false }) })
    const config = readFileSync(join(some, 'site', '.git', 'config'), 'utf8')
    write(some, 'site/.git/config', '[broken')
    const start = await lookInside(some)
    assert.deepEqual([start.api.head.length, start.site], [40, null])
    assert.deepEqual(await changedRepos(some, start), [])
    write(some, 'site/.git/config', config)
    assert.deepEqual(await changedRepos(some, start), ['site'])
    await assert.rejects(lookInside(folder), /Git can't read any of the repositories in this folder\. Run git status in api/)
    await assert.rejects(commitToReview({ workspace: join(folder, 'api'), goal: 'pr', start: { head: null, changes: {} } }), /Git can't read this repository/)
  })
})

describe('the commit to review', { concurrency: 4 }, () => {
  test('is the pushed head of the branch, compared with where it left main', async () => {
    const folder = newProject()
    const run = await begin(folder)
    const base = git(folder, 'rev-parse', 'HEAD')
    work(folder, 'one\n')
    const id = work(folder, 'two\n')
    assert.deepEqual(await commitToReview(run), { id, base, branch: 'feature', changes: {}, pullRequest: null })

    // Main moving on doesn't change what this branch adds.
    git(folder, 'switch', '-q', 'main')
    commit(folder, 'other.js', 'x\n')
    git(folder, 'push', '-q', 'origin', 'main')
    git(folder, 'switch', '-q', 'feature')
    assert.equal((await commitToReview(run)).base, base)
  })

  test('must be complete: committed, pushed, on its own branch', async () => {
    const folder = newProject()
    const run = await begin(folder)
    await assert.rejects(commitToReview(run), /You're on main\. Move your work to its own branch/)
    git(folder, 'switch', '-qc', 'feature')
    git(folder, 'push', '-q', 'origin', 'feature')
    await assert.rejects(commitToReview(run), /feature has no commits of its own yet/)
    work(folder, 'local only\n', { push: false })
    await assert.rejects(commitToReview(run), /isn't on origin yet\. Push it first/)
    git(folder, 'push', '-qu', 'origin', 'feature')
    write(folder, 'new file.js', 'x')
    write(folder, 'app.js', 'half done')
    await assert.rejects(commitToReview(run), /These files aren't committed[^]*app\.js[^]*new file\.js/)
    commit(folder, 'app.js', 'done\n')
    rmSync(join(folder, 'new file.js'))
    await assert.rejects(commitToReview(run), /Push it first/)
    git(folder, 'push', '-q')
    assert.equal((await commitToReview(run)).branch, 'feature')
    git(folder, 'switch', '-q', '--detach')
    await assert.rejects(commitToReview(run), /not on a branch/)
  })

  test('only the branch itself counts as pushed, not another one with the same commit', async () => {
    const folder = newProject()
    const run = await begin(folder)
    work(folder, 'one\n')
    const id = work(folder, 'two\n', { push: false })
    git(folder, 'push', '-q', 'origin', 'feature:backup')
    await assert.rejects(commitToReview(run), /isn't on origin yet\. Push it first: git push -u origin feature$/)

    // It can have another name there. The one it follows is the one that counts.
    git(folder, 'push', '-qu', 'origin', 'feature:me/feature')
    assert.equal((await commitToReview(run)).id, id)
    commit(folder, 'app.js', 'three\n')
    git(folder, 'push', '-q', 'origin', 'feature')
    await assert.rejects(commitToReview(run), /isn't on origin\/me\/feature, which feature follows/)
  })

  test('needs a repository with a commit', async () => {
    const folder = newFolder()
    const run = await begin(folder, 'branch')
    await assert.rejects(commitToReview(run), /isn't a Git repository yet/)
    git(folder, 'init', '-qb', 'main')
    await assert.rejects(commitToReview(run), /no commit to review yet/)
    git(folder, 'config', 'user.name', 'Test')
    git(folder, 'config', 'user.email', 'test@example.com')
    const id = commit(folder, 'app.js', 'first\n')
    assert.deepEqual(await commitToReview(run), { id, base: EMPTY_TREE, branch: 'main', changes: {}, pullRequest: null })
    assert.match(git(folder, 'diff', '--stat', EMPTY_TREE, id), /app\.js/)
  })

  test("the user's own uncommitted files are fine until somebody touches them", async () => {
    const folder = newProject()
    write(folder, 'notes.txt', 'mine')
    write(folder, 'app.js', 'export const answer = 41 // my note\n')
    mkdirSync(join(folder, 'drafts'))
    write(folder, 'drafts/idea.txt', 'mine')
    const run = await begin(folder)
    git(folder, 'switch', '-qc', 'feature')
    commit(folder, 'other.js', 'x\n')
    git(folder, 'push', '-qu', 'origin', 'feature')
    assert.deepEqual(Object.keys((await commitToReview(run)).changes).sort(), ['app.js', 'drafts/idea.txt', 'notes.txt'])
    const extra = write(folder, 'drafts/needed.js', 'x')
    await assert.rejects(commitToReview(run), /These files aren't committed[^]*drafts\/needed\.js/)
    rmSync(extra)
    write(folder, 'notes.txt', 'changed')
    await assert.rejects(commitToReview(run), /had the user's own uncommitted changes[^]*notes\.txt[^]*Never discard or stash theirs/)
  })

  test('a branch can follow origin/main, or live in a fork', async () => {
    const folder = newProject()
    const run = await begin(folder)
    // This is how Orca makes the branch of a new workspace.
    git(folder, 'switch', '-qc', 'feature', 'origin/main')
    assert.equal((await lookAt(folder)).upstream, 'origin/main')
    const first = commit(folder, 'app.js', 'one\n')
    await assert.rejects(commitToReview(run), /isn't on origin yet/)
    git(folder, 'push', '-q', 'origin', 'feature')
    assert.equal((await commitToReview(run)).id, first)

    git(folder, 'clone', '-q', '--bare', '.', '../' + basename(folder) + '-fork')
    git(folder, 'remote', 'add', 'fork', '../' + basename(folder) + '-fork')
    const second = commit(folder, 'app.js', 'two\n')
    git(folder, 'push', '-qu', 'fork', 'feature')
    assert.equal((await commitToReview(run)).id, second)
  })

  /** What the review finds out about a branch when GitHub has these pull requests for it. */
  async function onGitHub() {
    const project = projectOnGitHub()
    const run = await begin(project.folder)
    const found = async (...pullRequests) => {
      project.has(...pullRequests)
      const { base, pullRequest } = await commitToReview(run)
      return [base, pullRequest]
    }
    return { ...project, run, found }
  }

  test('is compared with the base of its open pull request', async () => {
    const { folder, main, release, link, compared, run, has, found } = await onGitHub()
    assert.deepEqual(await found({}), [release, link])
    assert.deepEqual(await found(), [main, null])
    // Somebody else's branch can have the same name. This commit is what counts.
    const other = { url: 'another one', headRefOid: release }
    assert.deepEqual(await found(other), [main, null])
    assert.deepEqual(await found(other, {}), [release, link])

    // A fork can even have the same commit. Then it's about where the branch was pushed.
    const fork = { url: `${link}3`, baseRefName: 'main', headRepositoryOwner: { login: 'somebody' } }
    assert.deepEqual(await found(fork, {}), [release, link])
    assert.deepEqual(await found(fork), [main, null], 'also when nobody opened one for this branch')
    // And the other way around, when this one is in a fork.
    const mine = join(newFolder(), 'mine.git').replaceAll('\\', '/')
    const login = basename(dirname(mine))
    compared[`repos/${login}/mine`] = `${login}/mine`
    git(folder, 'clone', '-q', '--bare', '.', mine)
    git(folder, 'remote', 'add', 'mine', mine)
    git(folder, 'push', '-qu', 'mine', 'feature')
    const ofMine = { ...fork, baseRefName: 'release/1.0', headRepository: { name: 'mine' }, headRepositoryOwner: { login } }
    assert.deepEqual(await found({}), [main, null])
    assert.deepEqual(await found({}, ofMine), [release, ofMine.url])
    git(folder, 'branch', '-q', '--set-upstream-to', 'origin/feature')

    // Right after a push, GitHub can still show the commit before.
    has({ headRefOid: main })
    await assert.rejects(commitToReview({ ...run, pullRequest: link }), { message: /pull\/1 doesn't have your latest commit, [0-9a-f]{12}, yet.*Try again/, isTemporary: true })

    // The branch can have another name there.
    git(folder, 'push', '-qu', 'origin', 'feature:me/feature')
    assert.deepEqual(await found({ headRefName: 'me/feature' }), [release, link])

    // It can bring something that main already has to the release branch.
    git(folder, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    assert.deepEqual(await found({ headRefName: 'me/feature' }), [release, link])
    // Only GitHub knows where it left main when this folder doesn't have it.
    git(folder, 'update-ref', '-d', 'refs/remotes/origin/main')
    assert.deepEqual(await found({ headRefName: 'me/feature', baseRefName: 'main' }), [main, link])
  })

  test('a pull request that is known stays the one while it is open', async () => {
    const { main, release, link, run, found } = await onGitHub()
    run.pullRequest = link
    const other = { url: `${link}2`, baseRefName: 'main' }
    assert.deepEqual(await found({ isElsewhere: true }, other), [release, link])
    await assert.rejects(found({ headRefOid: main }, other), /pull\/1 doesn't have your latest commit/)
    assert.deepEqual(await found({ state: 'CLOSED', isElsewhere: true }, other), [main, other.url])
  })

  test("doesn't take silence from GitHub for an answer", async () => {
    const { folder, main, link, run, found } = await onGitHub()
    const failing = (text) => write(folder, '.git/gh-fails', text)
    failing('Post "https://api.github.com/graphql": connection reset\nMore details')
    await assert.rejects(found({}), { message: /^Couldn't ask GitHub about the pull request\. Try again\. Post .*connection reset$/, isTemporary: true })
    rmSync(join(folder, '.git', 'gh-fails'))
    await assert.rejects(found({ baseRefName: 'gone' }), /Couldn't ask GitHub.*Bad credentials/)

    // Where the command line can't see the repository, there's nothing to wait for.
    for (const text of [
      'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.',
      "GraphQL: Could not resolve to a Repository with the name 'a/b'. (repository)"
    ]) {
      failing(text)
      assert.deepEqual(await found({}), [main, null])
      await assert.rejects(commitToReview({ ...run, pullRequest: link }), { isTemporary: true }, 'it could see it before')
    }
  })

  test('works without a remote', async () => {
    const folder = newProject({ remote: false })
    const run = await begin(folder, 'branch')
    const base = git(folder, 'rev-parse', 'HEAD')
    const id = work(folder)
    assert.deepEqual(await commitToReview(run), { id, base, branch: 'feature', changes: {}, pullRequest: null })
  })

  test('renamed, deleted and oddly named files are all noticed', async () => {
    const folder = newProject()
    commit(folder, 'über & "x".txt'.replaceAll('"', "'"), 'x\n')
    commit(folder, 'old.js', 'some text that is long enough to be a rename\n')
    git(folder, 'mv', 'old.js', 'new.js')
    rmSync(join(folder, 'app.js'))
    assert.deepEqual(Object.keys((await lookAt(folder)).changes).sort(), ['app.js', 'new.js'])
    write(folder, "über & 'x'.txt", 'y\n')
    assert.ok("über & 'x'.txt" in (await lookAt(folder)).changes)
  })
})
