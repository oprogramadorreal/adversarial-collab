import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, test } from 'node:test'
import { commit, git, newFolder, newProject, work, write } from './helpers.mjs'
import { commitToReview, EMPTY_TREE, lookAt } from '../src/git.mjs'

// Node stands in for GitHub's command line: a preloaded script gives the answers a project has in .git.
const stub = write(
  newFolder(),
  'gh.cjs',
  `const { argv } = process
const { readFileSync, writeSync } = require('fs')
const answer = (name, pick) => {
  writeSync(1, pick(JSON.parse(readFileSync('.git/' + name, 'utf8'))))
  process.exit(0)
}
if (argv.includes('--head')) {
  const branch = argv[argv.indexOf('--head') + 1]
  answer('pull-requests', (all) => JSON.stringify(all.filter(({ headRefName }) => headRefName === branch)))
}
if (argv.includes('--hostname')) answer('compared', (all) => all[argv.find((arg) => arg.startsWith('repos/'))])`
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

  test('is compared with the base of its open pull request', async () => {
    const folder = newProject()
    const url = git(folder, 'remote', 'get-url', 'origin')
    renameSync(url, `${url}-github`)
    git(folder, 'remote', 'set-url', 'origin', `${url}-github`)
    const main = git(folder, 'rev-parse', 'HEAD')
    git(folder, 'switch', '-qc', 'release/1.0')
    const release = commit(folder, 'release.js', 'x\n')
    const run = await begin(folder)
    git(folder, 'switch', '-qc', 'feature')
    const id = work(folder)
    write(folder, '.git/compared', JSON.stringify({ [`repos/a/b/compare/release%2F1.0...${id}`]: release }))

    const link = 'https://github.com/a/b/pull/1'
    const found = async (...pullRequests) => {
      const all = pullRequests.map((more) => ({ url: link, headRefName: 'feature', headRefOid: id, baseRefName: 'release/1.0', ...more }))
      write(folder, '.git/pull-requests', JSON.stringify(all))
      const { base, pullRequest } = await commitToReview(run)
      return [base, pullRequest]
    }
    assert.deepEqual(await found({}), [release, link])
    assert.deepEqual(await found({ baseRefName: 'main' }), [main, link])
    assert.deepEqual(await found(), [main, null])
    // Somebody else's branch can have the same name. This commit is what counts.
    const other = { url: 'another one', headRefOid: release }
    assert.deepEqual(await found(other), [main, null])
    assert.deepEqual(await found(other, {}), [release, link])

    // The branch can have another name there.
    git(folder, 'push', '-qu', 'origin', 'feature:me/feature')
    assert.deepEqual(await found({ headRefName: 'me/feature' }), [release, link])

    // Without GitHub's answer, nobody here can tell what the pull request changes.
    rmSync(join(folder, '.git', 'compared'))
    await assert.rejects(found({ headRefName: 'me/feature' }), { message: /goes into release\/1\.0[^]*Try again/, isTemporary: true })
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
