import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, git, newFolder, newProject, work, write } from './helpers.mjs'
import { commitToReview, EMPTY_TREE, lookAt } from '../src/git.mjs'

// Node stands in for GitHub's command line: a preloaded script gives the answers a project has in .git.
const stub = write(
  newFolder(),
  'gh.cjs',
  `const { argv } = process
const { existsSync, readFileSync, writeSync } = require('fs')
const isList = argv.includes('--head')
if (isList || argv.includes('--hostname')) {
  const fail = (text) => {
    writeSync(2, text)
    process.exit(1)
  }
  if (existsSync('.git/gh-fails')) fail(readFileSync('.git/gh-fails', 'utf8'))
  if (!existsSync('.git/github')) fail('none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use "gh auth login"')
  const { pullRequests, compared } = JSON.parse(readFileSync('.git/github', 'utf8'))
  const branch = argv[argv.indexOf('--head') + 1]
  const said = isList ? JSON.stringify(pullRequests.filter(({ headRefName }) => headRefName === branch)) : compared[argv.find((arg) => arg.startsWith('repos/'))]
  if (!said) fail('gh: Not Found (HTTP 404)')
  writeSync(1, said)
  process.exit(0)
}`
)
Object.assign(process.env, { GH_PATH: process.execPath, NODE_OPTIONS: `--require=${JSON.stringify(stub.replaceAll('\\', '/'))}` })

/** What a run remembers from its start. */
async function begin(workspace, goal = 'pr') {
  const project = await lookAt(workspace)
  return { workspace, goal, start: { head: project?.head ?? null, changes: project?.changes ?? {} } }
}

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

  /** A project that GitHub knows, on a branch made from a release branch. */
  async function onGitHub() {
    const folder = newProject()
    const main = git(folder, 'rev-parse', 'HEAD')
    git(folder, 'switch', '-qc', 'release/1.0')
    const release = commit(folder, 'release.js', 'x\n')
    git(folder, 'switch', '-qc', 'feature')
    const run = await begin(folder)
    const id = work(folder)
    const link = 'https://github.com/a/b/pull/1'
    const found = async (...pullRequests) => {
      const all = pullRequests.map((more) => ({ url: link, headRefName: 'feature', headRefOid: id, baseRefName: 'release/1.0', ...more }))
      const compared = { [`repos/a/b/compare/release%2F1.0...${id}`]: release, [`repos/a/b/compare/main...${id}`]: main }
      write(folder, '.git/github', JSON.stringify({ pullRequests: all, compared }))
      const { base, pullRequest } = await commitToReview(run)
      return [base, pullRequest]
    }
    return { folder, main, release, link, found }
  }

  test('is compared with the base of its open pull request', async () => {
    const { folder, main, release, link, found } = await onGitHub()
    assert.deepEqual(await found({}), [release, link])
    assert.deepEqual(await found(), [main, null])
    // Somebody else's branch can have the same name. This commit is what counts.
    const other = { url: 'another one', headRefOid: release }
    assert.deepEqual(await found(other), [main, null])
    assert.deepEqual(await found(other, {}), [release, link])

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

  test("doesn't take silence from GitHub for an answer", async () => {
    const { folder, main, found } = await onGitHub()
    const failing = (text) => write(folder, '.git/gh-fails', text)
    failing('Post "https://api.github.com/graphql": connection reset\nMore details')
    await assert.rejects(found({}), { message: /^Couldn't ask GitHub about the pull request\. Try again\. Post .*connection reset$/, isTemporary: true })
    rmSync(join(folder, '.git', 'gh-fails'))
    await assert.rejects(found({ baseRefName: 'gone' }), /Couldn't ask GitHub.*Not Found/)

    // Where the command line can't see the repository, there's nothing to wait for.
    for (const text of [
      'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.',
      "GraphQL: Could not resolve to a Repository with the name 'a/b'. (repository)"
    ]) {
      failing(text)
      assert.deepEqual(await found({}), [main, null])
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
