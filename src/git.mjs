// What Git says about the project. The review trusts this, never what the lead says.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Problem } from './problem.mjs'
import { shortList } from './text.mjs'

/** Runs a command, and says how it ended instead of failing. */
function run(command, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const options = {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true
    }
    execFile(command, args, options, (error, stdout, stderr) => resolve({ error, stdout: stdout.replace(/\r?\n$/, ''), stderr }))
  })
}

/** What Git answers, or null when it can't. */
async function git(cwd, ...args) {
  const { error, stdout } = await run('git', args, cwd, 60_000)
  return error ? null : stdout
}

/** GitHub's command line says one of these about a repository that isn't on GitHub, or that it can't see. */
const NOT_THERE = /gh auth login|Could not resolve to a Repository/

/**
 * What GitHub answers. When `isOptional`, null means that its command line isn't installed or can't
 * see this repository.
 */
async function gitHub(cwd, isOptional, ...args) {
  const { error, stdout, stderr } = await run(process.env.GH_PATH || 'gh', args, cwd, 20_000)
  if (!error) return stdout
  if (isOptional && (error.code === 'ENOENT' || NOT_THERE.test(stderr))) return null
  const reason = (stderr || error.message).split('\n', 1)[0]
  throw new Problem(`Couldn't ask GitHub about the pull request. Try again. ${reason}`, { isTemporary: true })
}

/** The base of a repository that had no commits when the run started. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** How many space-separated fields `git status` puts before the path of each kind of line. */
const FIELDS_BEFORE_PATH = { 1: 8, 2: 9, u: 10, '?': 1 }

/**
 * One look at the project: its commit, its branch, and the uncommitted files, each with a mark that
 * changes when the file does. Null when it isn't a Git repository.
 */
export async function lookAt(folder) {
  const status = await git(folder, 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z')
  if (status === null) return null
  const found = { head: null, branch: null, upstream: null, changes: {} }
  const lines = status.split('\0')
  const files = []
  for (let i = 0; i < lines.length; i++) {
    const [kind, second, ...rest] = lines[i].split(' ')
    if (kind === '#') {
      const value = rest.join(' ')
      if (second === 'branch.oid' && value !== '(initial)') found.head = value
      if (second === 'branch.head' && value !== '(detached)') found.branch = value
      if (second === 'branch.upstream') found.upstream = value
    } else if (kind in FIELDS_BEFORE_PATH) {
      files.push({ path: lines[i].split(' ').slice(FIELDS_BEFORE_PATH[kind]).join(' '), state: kind === '?' ? '?' : second })
      // A rename has its old name in the next one.
      if (kind === '2') i++
    }
  }
  if (files.length) {
    const root = await git(folder, 'rev-parse', '--show-toplevel')
    for (const { path, state } of files) found.changes[path] = `${state} ${contentMark(join(root ?? folder, path))}`
  }
  return found
}

/**
 * The repositories inside a folder that isn't one itself, by their path from there. It looks three
 * levels deep, so client/project is found too, and never inside a repository or through a link.
 */
export async function reposIn(folder, levels = 3) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  const folders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
  const found = await Promise.all(folders.map(async ({ name }) => {
    if (existsSync(join(folder, name, '.git'))) return [name]
    return levels > 1 ? (await reposIn(join(folder, name), levels - 1)).map((repo) => `${name}/${repo}`) : []
  }))
  return found.flat().sort()
}

/** The commit, the branch and the uncommitted files of each of these repositories, or null for one that Git can't read. */
async function lookAtEach(folder, repos, withRemotes = false) {
  const found = {}
  // Not all at once: there can be hundreds, and a Mac only lets a program have so many open files.
  for (let i = 0; i < repos.length; i += 16) {
    await Promise.all(repos.slice(i, i + 16).map(async (repo) => {
      const project = await lookAt(join(folder, repo))
      found[repo] = project && { head: project.head, branch: project.branch, changes: project.changes }
      if (project && withRemotes) found[repo].pushed = await whereItIs(join(folder, repo), project)
    }))
  }
  return found
}

/**
 * Where a branch could already be on the remotes, with names like origin/feature: the one it follows, and
 * those that are called the same. Read from this folder, so it needs no network.
 */
export async function whereItIs(folder, { branch, upstream }) {
  const sameName = branch && (await git(folder, 'for-each-ref', '--format=%(refname:lstrip=2)', `refs/remotes/*/${branch}`))
  return { upstream, sameName: sameName ? sameName.split('\n') : [] }
}

/**
 * What a run remembers about each repository in a folder. Null when the folder has none, or is one itself.
 * `withRemotes` adds where each branch already is on the remotes.
 */
export async function lookInside(folder, withRemotes = false) {
  if (existsSync(join(folder, '.git'))) return null
  const repos = await reposIn(folder)
  if (!repos.length) return null
  const found = await lookAtEach(folder, repos, withRemotes)
  if (!Object.values(found).some(Boolean)) throw new Problem(`Git can't read any of the repositories in this folder. Run git status in ${repos[0]} to see why.`)
  return found
}

/** The repositories that aren't as they were at the start, whoever changed them. */
export async function changedRepos(folder, start) {
  const now = await lookAtEach(folder, await reposIn(folder))
  const isSame = (a, b) => (!a || !b ? a === b : a.head === b.head && Object.keys({ ...a.changes, ...b.changes }).every((path) => a.changes[path] === b.changes[path]))
  return Object.keys(now).filter((repo) => !isSame(start[repo], now[repo])).sort()
}

function contentMark(file) {
  try {
    const { size, mtimeMs } = statSync(file)
    return size > 20_000_000 ? `${size}-${mtimeMs}` : createHash('sha1').update(readFileSync(file)).digest('hex')
  } catch {
    // Deleted, or another repository inside this one.
    return ''
  }
}

/** The names and addresses of the remotes, `origin` first. */
export async function remotesOf(folder) {
  const lines = await git(folder, 'config', '--get-regexp', '^remote\\..*\\.url$')
  return [...(lines ?? '').matchAll(/^remote\.(.*)\.url (.*)$/gm)]
    .map(([, name, url]) => ({ name, url }))
    .sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'))
}

async function mainBranchOf(folder, remote) {
  if (remote) {
    const known = await git(folder, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`)
    if (known) return known.slice(remote.length + 1)
    const asked = await git(folder, 'ls-remote', '--symref', remote, 'HEAD')
    const name = asked?.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
    if (name) return name
  }
  const names = await git(folder, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master')
  return names?.split('\n')[0] || null
}

/**
 * The exact commit to review, and what to compare it with. Refuses anything a reviewer couldn't
 * see or that could still change: uncommitted files, and commits missing from the remote.
 */
export async function commitToReview({ workspace, goal, start, pullRequest: known }) {
  const project = await lookAt(workspace)
  if (!project) {
    throw new Problem(existsSync(join(workspace, '.git'))
      ? "Git can't read this repository. Run git status in it to see why."
      : "This folder isn't a Git repository yet, so there's no commit to review.")
  }
  const { head, branch, upstream, changes } = project
  if (!head) throw new Problem("There's no commit to review yet.")
  if (!branch) throw new Problem("You're not on a branch. Switch to the one with your work.")
  const remotes = await remotesOf(workspace)
  const remote = remotes[0]?.name
  const mainBranch = await mainBranchOf(workspace, remote)
  const isOnTheirBranch = goal === 'current-branch'
  if (isOnTheirBranch) await refuseAnotherBranch(workspace, branch, start)
  else if (branch === mainBranch && start.head) throw new Problem(`You're on ${branch}. Move your work to its own branch first.`)
  refuseLooseChanges(changes, start.changes)

  let pullRequest = null
  if (goal === 'pr' || (isOnTheirBranch && remote)) {
    const before = isOnTheirBranch ? pushedBefore({ branch, remotes, mainBranch, start }) : undefined
    const { pushedTo, name } = await branchOnTheRemote(workspace, { head, branch, upstream, remotes, mainBranch, before })
    const address = isOnTheirBranch ? await git(workspace, 'remote', 'get-url', '--push', pushedTo) : null
    pullRequest = await openPullRequest(workspace, name, head, known, address)
  }
  let base
  // The branch can have a lot from before this task, and so can its pull request.
  if (isOnTheirBranch) base = start.head ?? EMPTY_TREE
  // What counts is what the pull request changes, and only GitHub knows that for sure.
  else base = pullRequest ? await baseOnGitHub(workspace, pullRequest, head) : await baseOf(workspace, remote, mainBranch, start)
  if (base === head) throw new Problem(isOnTheirBranch ? `${branch} has no new commits since this task started.` : `${branch} has no commits of its own yet.`)
  return { id: head, base, branch, changes, pullRequest: pullRequest?.url ?? null }
}

/** For work on the branch that the user chose. What was already there has to stay there. */
async function refuseAnotherBranch(workspace, branch, start) {
  if (start.branch && branch !== start.branch) throw new Problem(`You're on ${branch}, but the user wants this task on ${start.branch}. Move your work there.`)
  if (!start.head || (await git(workspace, 'merge-base', '--is-ancestor', start.head, 'HEAD')) !== null) return
  throw new Problem(`${branch} no longer has the commit that this task started from, ${start.head.slice(0, 12)}. If you rewrote the branch, bring that commit back. If the user did, tell them to start a new task from here.`)
}

/** Where the branch left the main one, or the commit this run started from. */
async function baseOf(workspace, remote, mainBranch, start) {
  if (!start.head) return EMPTY_TREE
  const main = remote ? `refs/remotes/${remote}/${mainBranch}` : `refs/heads/${mainBranch}`
  return (mainBranch && (await git(workspace, 'merge-base', main, 'HEAD'))) || start.head
}

/** A name like origin/feature, as the remote and its branch. Nothing if there's no such remote. */
function splitName(onRemote, remotes) {
  const pushedTo = remotes.find(({ name }) => onRemote?.startsWith(`${name}/`))?.name
  return pushedTo && { pushedTo, name: onRemote.slice(pushedTo.length + 1) }
}

/**
 * Where the user's branch was already pushed when the task started, if that's clear. Its pull request comes
 * from there, so that's where the work has to go, whatever the branch follows now.
 */
function pushedBefore({ branch, remotes, mainBranch, start: { pushed } }) {
  if (!pushed) return undefined
  const followed = splitName(pushed.upstream, remotes)
  // A branch that follows the main one only came from there.
  if (followed && (followed.name === branch || followed.name !== mainBranch)) return pushed.upstream
  const places = pushed.sameName.filter((place) => splitName(place, remotes))
  return places.length === 1 ? places[0] : undefined
}

/** The remote and the branch's name there, where its newest commit has to be. `before` is where it already was. */
async function branchOnTheRemote(workspace, { head, branch, upstream: now, remotes, mainBranch, before }) {
  const upstream = before ?? now
  // Usually origin, under the same name. If the branch follows another one there, or a fork, that one
  // counts, except for the main branch, which is only where it came from.
  const followed = splitName(upstream, remotes)
  const pushedTo = followed?.pushedTo ?? remotes[0].name
  const followedBranch = followed?.name
  const isElsewhere = followedBranch && ![branch, mainBranch].includes(followedBranch)
  const name = isElsewhere ? followedBranch : branch
  const listed = await git(workspace, 'ls-remote', pushedTo, `refs/heads/${name}`)
  if (listed === null) {
    throw new Problem(`Couldn't reach ${pushedTo} to check that your commit is pushed. Try again.`, { isTemporary: true })
  }
  if (listed.split('\t')[0] === head) return { pushedTo, name }
  if (before && isElsewhere) {
    throw new Problem(`Your latest commit, ${head.slice(0, 12)}, isn't on ${before}, where ${branch} already was when this task started. Push it there: git push ${pushedTo} ${branch}:${name}`)
  }
  const push = `git push -u ${pushedTo} ${branch}`
  throw new Problem(
    `Your latest commit, ${head.slice(0, 12)}, isn't on ${isElsewhere
      ? `${upstream}, which ${branch} follows. If the PR comes from there, push it there. If not: ${push}`
      : `${pushedTo} yet. Push it first: ${push}`}`
  )
}

/**
 * The open pull request that ends in this commit.
 * Once a run knows its pull request, no longer seeing the repository isn't an answer. With the `address`
 * that the branch is pushed to, one from there counts as known from the start.
 */
async function openPullRequest(workspace, branch, commit, known, address) {
  const fields = `url,headRefOid,baseRefName${address ? ',headRepository,headRepositoryOwner' : ''}`
  const found = await gitHub(workspace, !known, 'pr', 'list', '--head', branch, '--state', 'open', '--json', fields)
  const open = JSON.parse(found ?? '[]')
  const pullRequest = open.find(({ headRefOid }) => headRefOid === commit)
  if (!pullRequest) {
    const late = open.find(({ url }) => url === known) ?? open.find((one) => address && comesFrom(one, address))
    if (!late) return null
    throw new Problem(`${late.url} doesn't have your latest commit, ${commit.slice(0, 12)}, yet. GitHub can take a moment after a push. Try again.`, { isTemporary: true })
  }
  return pullRequest
}

/** Whether a pull request's branch is in the repository at this address. A fork can have one with the same name. */
function comesFrom({ headRepository, headRepositoryOwner }, address) {
  const repo = `${headRepositoryOwner?.login}/${headRepository?.name}`.toLowerCase()
  return address.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).slice(-2).join('/') === repo
}

/** Where the work of a pull request left the branch it goes into. */
async function baseOnGitHub(workspace, { url, baseRefName }, commit) {
  const { hostname, pathname } = new URL(url)
  const [, owner, repo] = pathname.split('/')
  const compare = `repos/${owner}/${repo}/compare/${encodeURIComponent(baseRefName)}...${commit}`
  return gitHub(workspace, false, 'api', '--hostname', hostname, compare, '--jq', '.merge_base_commit.sha')
}

/**
 * Files that were already uncommitted when the run started belong to the user, so they don't block
 * the review as long as nobody touches them.
 */
function refuseLooseChanges(now, before) {
  const loose = Object.keys(now).filter((path) => now[path] !== before[path])
  if (!loose.length) return
  const theirs = loose.filter((path) => path in before)
  const ours = loose.filter((path) => !(path in before))
  const list = (paths) => shortList(paths, '\n  ')
  const parts = []
  if (ours.length) {
    parts.push(`These files aren't committed, and the reviewer only sees commits:\n  ${list(ours)}\nCommit the ones that belong to the task. Ask the user about any you didn't create.`)
  }
  if (theirs.length) {
    parts.push(`These files had the user's own uncommitted changes before this run, and have changed since:\n  ${list(theirs)}\nCommit only your part. Never discard or stash theirs: ask the user if you can't separate them.`)
  }
  throw new Problem(parts.join('\n\n'))
}

/** The newest commit of a branch, or null when the branch is gone. */
export const tipOf = (folder, branch) => git(folder, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
