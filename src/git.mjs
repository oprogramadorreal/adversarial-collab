// What Git says about the project. The review trusts this, never what the lead says.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Problem } from './problem.mjs'
import { shortList } from './text.mjs'

/** Runs a command, and says how it ended instead of failing. */
export function run(command, args, cwd, timeoutMs) {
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
export async function git(cwd, ...args) {
  const { error, stdout } = await run('git', args, cwd, 60_000)
  return error ? null : stdout
}

/** Has Git change something. Checking out a big project can take minutes. If it refuses, what it says comes after `what`. */
export async function changeGit(cwd, what, ...args) {
  const { error, stderr } = await run('git', args, cwd, 10 * 60_000)
  if (error) throw new Problem(`${what} ${(stderr || error.message).trim().split('\n').slice(0, 6).join('\n').replace(/^(error|fatal): /, 'Git says: ')}`)
}

export const ghProgram = () => process.env.GH_PATH || 'gh'

/** GitHub's command line says one of these about a repository that isn't on GitHub, or that it can't see. */
const NOT_THERE = /gh auth login|Could not resolve to a Repository/

/**
 * What GitHub answers. When `isOptional`, null means that its command line isn't installed or can't
 * see this repository.
 */
export async function gitHub(cwd, isOptional, ...args) {
  const { error, stdout, stderr } = await run(ghProgram(), args, cwd, 20_000)
  if (!error) return stdout
  if (isOptional && (error.code === 'ENOENT' || NOT_THERE.test(stderr))) return null
  const reason = error.code === 'ENOENT' ? "Its command line, gh, isn't installed." : (stderr || error.message).split('\n', 1)[0]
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

/**
 * The commit, the branch and the uncommitted files of each of these repositories, or null for one that Git
 * can't read. `staysHere` adds the remote that the branch goes to, or why that's unclear.
 */
async function lookAtEach(folder, repos, staysHere = false) {
  const found = {}
  // Not all at once: there can be hundreds, and a Mac only lets a program have so many open files.
  for (let i = 0; i < repos.length; i += 16) {
    await Promise.all(repos.slice(i, i + 16).map(async (repo) => {
      const project = await lookAt(join(folder, repo))
      found[repo] = project && { head: project.head, branch: project.branch, changes: project.changes }
      if (!project || !staysHere) return
      try {
        Object.assign(found[repo], await remoteFor(join(folder, repo), project))
      } catch (error) {
        if (!(error instanceof Problem)) throw error
        found[repo].unclear = error.message
      }
    }))
  }
  return found
}

/** What a run remembers about each repository in a folder. Null when the folder has none, or is one itself. */
export async function lookInside(folder, staysHere = false) {
  if (existsSync(join(folder, '.git'))) return null
  const repos = await reposIn(folder)
  if (!repos.length) return null
  const found = await lookAtEach(folder, repos, staysHere)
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

/** A name like origin/feature, as the remote and its branch. Nothing if there's no such remote. */
function splitName(place, remotes) {
  const remote = remotes.find(({ name }) => place?.startsWith(`${name}/`))?.name
  return remote && { remote, name: place.slice(remote.length + 1) }
}

/**
 * Where work on the user's branch goes: always to the branch with the same name on this `remote`. `addresses` say where
 * that leads now, because it can be changed later. `isNew` says that none has it yet, so another one is fine too.
 * Nothing without remotes. When it could belong to a branch with another name, only the user knows if that's the same
 * one, or the one this was made from.
 */
export async function remoteFor(folder, { branch, upstream }) {
  const found = await findRemote(folder, { branch, upstream })
  if (!found.remote) return found
  // Names that can't go in this command are refused now, and not after all the work.
  pushCommand({ ...found, branch })
  return { ...found, addresses: (await addressesOf(folder, found.remote)).map(withoutSecrets) }
}

async function findRemote(folder, { branch, upstream }) {
  const remotes = await remotesOf(folder)
  if (!branch || !remotes.length) return {}
  // What the user told Git comes first. That's how people work who read from one repository and push to a fork.
  const chosen = (await git(folder, 'config', '--get', `branch.${branch}.pushRemote`)) || (await git(folder, 'config', '--get', 'remote.pushDefault'))
  if (chosen && !remotes.some(({ name }) => name === chosen)) {
    throw new Problem(`It isn't clear where to push ${branch}: Git's pushRemote or pushDefault setting says ${chosen}, and there's no remote with that name. Change the setting, then start again.`)
  }
  const followed = splitName(upstream, remotes)
  if (followed && (!chosen || followed.remote === chosen)) {
    if (followed.name === branch) return { remote: followed.remote }
    if (followed.name !== (await mainBranchOf(folder, followed.remote))) {
      throw new Problem(`It isn't clear where to push ${branch}, because it follows ${upstream}. If that's the same branch, give it that name here too: git branch -m ${inAShell(followed.name)}. If ${branch} was only made from it: git branch --unset-upstream. Then start again.`)
    }
  }
  if (chosen) return { remote: chosen }
  const sameName = await git(folder, 'for-each-ref', '--format=%(refname:lstrip=2)', `refs/remotes/*/${branch}`)
  const places = (sameName ?? '').split('\n').filter((place) => splitName(place, remotes)?.name === branch)
  if (places.length > 1) throw new Problem(`It isn't clear where to push ${branch}, because there's ${places.join(' and ')}. Choose the one to follow, like this: git branch -u ${inAShell(places[0])}. Then start again.`)
  return places.length ? { remote: splitName(places[0], remotes).remote } : { remote: remotes[0].name, isNew: true }
}

/**
 * How to push it there. With both ends in full, none of Git's settings can send it somewhere else. What the
 * branch follows only changes when it's new there.
 */
export const pushCommand = ({ remote, branch, isNew }) =>
  `git push ${isNew ? '-u ' : ''}${inAShell(remote)} ${inAShell(`refs/heads/${branch}:refs/heads/${branch}`)}`

/** A name for a command line. In single quotes, PowerShell and the others all take everything as it is, but not a quote itself. */
function inAShell(name) {
  if (/^\w[\w./:-]*$/.test(name)) return name
  if (/^-|["'\u2018-\u201B]/.test(name)) throw new Problem(`${name} can't go in a command safely, because of a character in that name. Give it a simpler name, then start again.`)
  return `'${name}'`
}

/**
 * The default branch's name, if this folder knows it without asking anybody. With several remotes, like in a fork, it
 * isn't clear yet which one will count. Then it's only known when it has the same name in all of them.
 */
export async function knownMainBranch(folder) {
  const remotes = await remotesOf(folder)
  if (!remotes.length) return mainBranchOf(folder)
  const names = await Promise.all(remotes.map(async ({ name }) => (await git(folder, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${name}/HEAD`))?.slice(name.length + 1)))
  return names.every((name) => name && name === names[0]) ? names[0] : null
}

export async function mainBranchOf(folder, remote) {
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
 * The default branch right now. The remote says so, because it can be another one than this folder knows. Without a remote,
 * there can be none.
 */
export async function mainOn(folder, remote) {
  if (!remote) return mainBranchOf(folder)
  const branch = (await git(folder, 'ls-remote', '--symref', remote, 'HEAD'))?.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
  if (!branch) throw new Problem(`Couldn't ask ${remote} for its default branch.`, { isTemporary: true })
  return branch
}

/** The newest commit of a branch on this remote, which is here after that. Without a remote, it's the one here. */
export async function latestOf(folder, remote, branch) {
  if (!remote) return tipOf(folder, branch)
  await changeGit(folder, `Couldn't get the latest ${branch} from ${remote}.`, 'fetch', '--quiet', remote, trackingSpec(remote, branch)).catch(({ message }) => {
    throw new Problem(message, { isTemporary: true })
  })
  return git(folder, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`)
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
  if (goal === 'current-branch') {
    const pullRequest = await checkTheirBranch({ workspace, project, start, known })
    // The branch can have a lot from before this task, and so can its pull request.
    return { id: head, base: start.head ?? EMPTY_TREE, branch, changes, pullRequest }
  }
  const remotes = await remotesOf(workspace)
  const remote = remotes[0]?.name
  const mainBranch = await mainBranchOf(workspace, remote)
  if (branch === mainBranch && start.head) throw new Problem(`You're on ${branch}. Move your work to its own branch first.`)
  refuseLooseChanges(changes, start.changes)

  const { onto } = start
  if (onto?.branch === branch) throw new Problem(`You're on ${branch}, which belongs to the task before this one. Move your work to its own branch, made from there.`)

  let pullRequest = null
  if (goal === 'pr') {
    const its = await lookAtKnown(workspace, known)
    const { url, baseRefName: into } = its ?? {}
    if (isMergedWith(its, head)) pullRequest = { url, into, base: await mergeBaseOf(workspace, url, await baseBefore(workspace, url), head) }
    else pullRequest = await openPullRequest(workspace, { ...(await branchOnTheRemote(workspace, { head, branch, upstream, remotes, mainBranch })), commit: head, its })
  }
  const parent = onto && (await lookAtParent(workspace, { onto, commit: head, into: pullRequest?.into, url: pullRequest?.url }))
  if (parent?.trouble) throw new Problem(stackTrouble(parent, onto, pullRequest))
  // What counts is what the pull request changes, and only GitHub knows that for sure.
  const base = pullRequest?.base ?? parent?.tip ?? (await baseOf(workspace, remote, mainBranch, start))
  if (base === head) throw new Problem(`${branch} has no commits of its own yet.`)
  return { id: head, base, branch, changes, pullRequest: pullRequest?.url ?? null }
}

/**
 * For work that stays on the user's branch: it's still that one, with all it had, and the new commits are
 * where its pull request comes from. Returns the link of that one, or null when none is open.
 */
async function checkTheirBranch({ workspace, project: { head, branch, upstream, changes }, start, known }) {
  if (start.branch && branch !== start.branch) throw new Problem(`You're on ${branch}, but the user wants this task on ${start.branch}. Move your work there.`)
  if (start.head && (await git(workspace, 'merge-base', '--is-ancestor', start.head, 'HEAD')) === null) {
    throw new Problem(`${branch} no longer has the commit that this task started from, ${start.head.slice(0, 12)}. If you rewrote the branch, bring that commit back. If the user did, tell them to start a new task from here.`)
  }
  refuseLooseChanges(changes, start.changes)
  if (head === start.head) throw new Problem(`${branch} has no new commits since this task started.`)
  const its = await lookAtKnown(workspace, known)
  if (isMergedWith(its, head)) return its.url

  const remotes = await remotesOf(workspace)
  const followed = splitName(upstream, remotes)
  let { remote, isNew = !remote } = start
  if (isNew) remote = followed?.name === branch ? followed.remote : (remote ?? remotes[0]?.name)
  if (!remote) return null
  const { addresses, tips } = await wherePushed(workspace, remote, branch)
  for (const tip of tips) {
    if (tip !== head) throw new Problem(`Your latest commit, ${head.slice(0, 12)}, isn't on ${remote} yet. Push it first: ${pushCommand({ remote, branch, isNew })}`)
  }
  return pullRequestFrom({ workspace, addresses, branch, commit: head, its })
}

/** The link of the open pull request that comes from this branch at one of these addresses. */
async function pullRequestFrom({ workspace, addresses, branch, commit, its }) {
  const own = (await isStillOpen(workspace, { its, addresses, branch })) ? [its] : await pullRequestsFrom({ workspace, addresses, branch, isOptional: !its })
  if (!own.length) return null
  const { url } = own.find(({ headRefOid }) => headRefOid === commit) ?? {}
  if (url) return url
  throw new Problem(`${own[0].url} doesn't have your latest commit, ${commit.slice(0, 12)}, yet. GitHub can take a moment after a push. Try again.`, { isTemporary: true })
}

/** The pull request that a run knows already, as it is on GitHub now. */
const lookAtKnown = async (workspace, known) =>
  known ? JSON.parse(await gitHub(workspace, false, 'pr', 'view', known, '--json', 'url,state,headRefName,headRefOid,baseRefName,headRepository,headRepositoryOwner')) : null

/** Then it's over, and its branch can be gone. No other one takes its place. */
const isMergedWith = (its, commit) => its?.state === 'MERGED' && its.headRefOid === commit

/** As long as it is, it stays the one for this branch, whatever gh finds first. */
async function isStillOpen(workspace, { its, addresses, branch }) {
  if (its?.state !== 'OPEN' || its.headRefName !== branch) return false
  if (!(await comingFrom(workspace, addresses, [its])).length) throw new Problem(`${its.url} comes from another repository than the one that ${branch} is pushed to now. Somebody changed that, so tell the user.`)
  return true
}

/**
 * The pull requests that come from this branch at one of these addresses. Forks can have the same name, and even the
 * same commit. `into` is the repository where they go, or else the one that gh chooses for this folder.
 */
export async function pullRequestsFrom({ workspace, addresses, branch, state = 'open', isOptional, into }) {
  const fields = 'url,state,headRefOid,baseRefName,headRepository,headRepositoryOwner'
  const all = JSON.parse((await gitHub(workspace, isOptional, 'pr', 'list', ...(into ? ['--repo', into] : []), '--head', branch, '--state', state, '--limit', '1000', '--json', fields)) ?? '[]')
  return comingFrom(workspace, addresses, all)
}

/** The host in an address. A folder has none, and for Git on Windows a single letter is a drive. */
function hostIn(address) {
  const [, scheme, named] = /^([a-z][\w+.-]+):\/\/(?:[^/]*@)?([^/:]*)/i.exec(address) ?? []
  const isDrive = process.platform === 'win32' && /^[a-z]:/i.test(address)
  const host = scheme ? named : isDrive ? null : /^(?:[^/@]+@)?(\[[^/]+\]|[^/:@]+):/.exec(address)?.[1]
  return { host: host || null, isSsh: !scheme || /ssh/i.test(scheme) }
}

/**
 * The repository at an address, as { host, name, isOnGitHub }. `name` is owner/name, and `host` is null for a folder. The
 * SSH settings can have a name of their own for a host, like for a second account. Only SSH knows which one that
 * means, and Git always finds the SSH that it uses itself. Without an answer, it could be any repository.
 */
export async function repositoryAt(address) {
  const path = address.replace(/\/+$/, '').replace(/\.git$/, '')
  const name = path.split(/[/:]/).slice(-2).join('/')
  const onGitHub = (host) => /(?:^|\.)(github\.com|[\w-]+\.ghe\.com)$/i.exec(host)?.[1]
  let { host, isSsh } = hostIn(address)
  if (isSsh && /^\w[\w.-]*$/.test(host ?? '') && !onGitHub(host)) {
    const said = await git(undefined, '-c', 'alias.ask-ssh=!ssh -G', 'ask-ssh', host)
    const meant = /^hostname (.+)$/im.exec(said)?.[1].trim()
    if (!meant) throw new Problem(`Couldn't find out which server "${host}" is, so it isn't clear which repository that means. Look at what this says: ssh -G ${host}`, { isTemporary: true })
    host = meant
  }
  return { host: (onGitHub(host) ?? host)?.toLowerCase() ?? null, name, path: path.replace(/^[a-z][\w+.-]+:\/\/[^/]*\/|^[^/]*?:/i, ''), isOnGitHub: Boolean(onGitHub(host)) }
}

/** An address as a run can keep it. */
export const withoutSecrets = (address) => address.replace(/^([a-z][\w+.-]+:\/\/)[^/]*@/i, '$1')

/**
 * Whether these are still where a remote leads, as far as an earlier look at its addresses can say. The same remote can
 * lead somewhere else later. The same repository can have another address too, or a new name on GitHub.
 */
export async function isSamePlace(folder, before, now) {
  const isSame = async (one, other) => {
    if (one === other) return true
    const [a, b] = await Promise.all([one, other].map(repositoryAt))
    if (!a.host || !b.host) return false
    if (a.host === b.host && a.path.toLowerCase() === b.path.toLowerCase()) return true
    return a.isOnGitHub && a.host === b.host && goesInto(folder, one, `https://${b.host}/${b.name}`)
  }
  for (const one of before) if (!(await Promise.all(now.map((other) => isSame(one, withoutSecrets(other))))).includes(true)) return false
  return true
}

/** Whether this address is the repository of this pull request. A folder has no host, so its name has to do. */
export async function isAt(address, url) {
  const [{ host, name }, wanted] = await Promise.all([address, repositoryOf(url)].map(repositoryAt))
  return name.toLowerCase() === wanted.name.toLowerCase() && (!host || host === wanted.host)
}

/** Git can be told to use a folder in place of an address. Then the address says more about which repository it is. */
const moreTelling = (used, configured) => (hostIn(used).host ? used : (configured ?? used))

/** Where this remote is read from. */
export const addressOf = async (folder, { name, url }) => moreTelling((await git(folder, 'remote', 'get-url', name)) ?? '', url)

/** The remote that has the repository of this pull request, or null when none has it. Without a pull request it's the first one. */
export async function remoteOf(folder, url) {
  const remotes = await remotesOf(folder)
  if (!url) return remotes[0]?.name ?? null
  // Only when no address fits as it is, GitHub is asked if one of them is an old name.
  for (const isIt of [isAt, goesInto.bind(null, folder)]) for (const remote of remotes) if (await isIt(await addressOf(folder, remote), url)) return remote.name
  return null
}

/** Whether this pull request goes into the repository at this address, also when that has a new name on GitHub. */
export async function goesInto(folder, address, url) {
  const [, login, name] = new URL(url).pathname.split('/')
  return (await comingFrom(folder, [address], [{ url, headRepositoryOwner: { login }, headRepository: { name } }])).length > 0
}

/** Whether a push to this remote goes where this pull request comes from. */
export const isPushedTo = async (folder, remote, pullRequest) => (await comingFrom(folder, await addressesOf(folder, remote), [pullRequest])).length > 0

/** Those of these pull requests whose branch is in the repository at one of these addresses. All of them are on the same host. */
async function comingFrom(workspace, addresses, all) {
  if (!all.length) return []
  const { hostname } = new URL(all[0].url)
  const sourceOf = ({ headRepository, headRepositoryOwner }) => `${headRepositoryOwner?.login}/${headRepository?.name}`.toLowerCase()
  // A folder can have a name that nothing on GitHub has.
  const places = (await Promise.all(addresses.map(repositoryAt))).filter(({ host, name }) => (!host || host === hostname) && /^[\w.-]+\/[\w.-]+$/.test(name))
  const names = [...new Set(places.map(({ name }) => name))]
  const from = (repos) => all.filter((one) => repos.some((repo) => repo?.toLowerCase() === sourceOf(one)))
  const own = from(names)
  const rest = names.filter((name) => !own.some((one) => sourceOf(one) === name.toLowerCase()))
  if (own.length === all.length || !rest.length) return own
  // An address can have an old name, which GitHub still knows. If it doesn't, that's an answer too.
  const renamed = await Promise.all(rest.map((repo) => gitHub(workspace, false, 'api', '--hostname', hostname, `repos/${repo}`, '--jq', '.full_name').catch((error) => {
    if (/HTTP 404/.test(error.message)) return null
    throw error
  })))
  return from([...names, ...renamed])
}

const stackTrouble = ({ trouble, target }, { name, remote }, pullRequest) =>
  ({
    behind: `${name} has commits that your branch doesn't have, so nobody can review yours on top of it. Bring them in first.`,
    elsewhere: `Your pull request goes into ${pullRequest?.into}, but ${target === name ? 'the user wants it to go into' : `${name} was merged, and that work is in`} ${target}. Change that first: gh pr edit ${pullRequest?.url} --base ${inAShell(target)}`,
    moved: `No remote here leads to ${target} any more, and that's where ${name} is, which your branch builds on. Somebody changed that, so tell the user.`,
    foreign: `Your pull request goes into another repository than ${name}, which it builds on. Open one there instead.`,
    gone: `${name}, the branch that this builds on, is no longer ${remote ? `on ${remote}` : 'there'}, and it wasn't merged. Tell the user.`
  })[trouble]

/**
 * What a task keeps about the branch that it builds on. Without a pull request, only the address says later which
 * repository that is, also when the remote leads somewhere else by then. `mainWithout` is the default branch when that
 * didn't have everything in it from the start. Only then it says something that it has it later.
 */
export async function parentToKeep(folder, onto) {
  if (onto.pullRequest) return onto
  const { remote } = onto
  const { main, hasIt } = await lookAtMain(folder, remote, onto.commit)
  const its = remote && (await remotesOf(folder)).find(({ name }) => name === remote)
  return { ...onto, mainWithout: hasIt ? null : main, address: its ? withoutSecrets(await addressOf(folder, its)) : undefined }
}

/** The default branch right now, and whether it has this commit. */
async function lookAtMain(folder, remote, commit) {
  const main = await mainOn(folder, remote)
  return { main, hasIt: Boolean(main) && (await contains(folder, await latestOf(folder, remote, main), commit)) }
}

/** The remote that leads to where that branch is, whatever it's called now, or null when none does. */
async function remoteWith(folder, { pullRequest, address }) {
  if (pullRequest) return remoteOf(folder, pullRequest)
  for (const one of await remotesOf(folder)) if (await isSamePlace(folder, [address], [await addressOf(folder, one)])) return one.name
  return null
}

/**
 * Whether this commit still builds on the branch it was made from, which is another task's. `tip` is that
 * branch's newest commit when it does. Once that branch was merged, the one that it went into takes its place, so a
 * pull request can go there. Otherwise `trouble` says what's wrong, and `target` where the pull request should go.
 * `into` is where it goes now, and `url` its link, if there is one. All of it is about the repository where that
 * branch is. Another one, like the one that a fork came from, can have branches with the same names.
 */
export async function lookAtParent(folder, { onto, commit, into, url }) {
  const place = onto.pullRequest ? repositoryOf(onto.pullRequest) : onto.address
  const remote = place ? await remoteWith(folder, onto) : null
  if (place && !remote) return { trouble: 'moved', target: place }
  const tip = remote ? await tipOnRemote(folder, remote, onto.name) : await tipOf(folder, onto.branch)
  const isOnTop = Boolean(tip) && (await contains(folder, commit, tip))
  const isForeign = Boolean(place && url) && !(await goesInto(folder, place, url))
  const goesTo = (branches) => !into || (!isForeign && branches.includes(into))
  const isRight = goesTo([onto.name])
  if (isOnTop && isRight) return { tip }
  // As long as that branch is there, another default branch than the one from the start doesn't say that it was merged.
  const isSure = (branch) => !tip || Boolean(onto.pullRequest) || branch === onto.mainWithout
  const took = (await whoTookIt(folder, onto, remote)).map(({ branch }) => branch).filter(isSure)
  if (!took.length && !isOnTop) return { trouble: tip ? 'behind' : 'gone', target: onto.name }
  if (took.length && (isRight || goesTo(took))) return { tip: null }
  return { trouble: isForeign ? 'foreign' : 'elsewhere', target: took.at(-1) ?? onto.name }
}

/** The commit that brought a pull request in. There's none of its own when somebody just pushed the work there. */
const mergedAs = ({ mergeCommit, headRefOid }) => mergeCommit?.oid ?? headRefOid

/** The branches that this one was merged into, one after the other, each with the commit that brought it in. In a stack that isn't the main one at once. */
export async function whoTookIt(folder, { pullRequest, commit }, remote) {
  if (!pullRequest) {
    const { main, hasIt } = await lookAtMain(folder, remote, commit)
    return hasIt ? [{ branch: main, commit }] : []
  }
  const branches = []
  const fields = 'url,state,baseRefName,headRefOid,mergeCommit,isCrossRepository'
  let found = JSON.parse(await gitHub(folder, false, 'pr', 'view', pullRequest, '--json', fields))
  while (found?.state === 'MERGED' && !branches.some(({ branch }) => branch === found.baseRefName)) {
    const { baseRefName } = found
    const commit = mergedAs(found)
    branches.push({ branch: baseRefName, commit })
    // That branch can have been merged since then, with this work in it.
    const next = JSON.parse(await gitHub(folder, false, 'pr', 'list', '--repo', repositoryOf(pullRequest), '--head', baseRefName, '--state', 'merged', '--json', fields))
    found = null
    for (const one of next) if (!found && !one.isCrossRepository && (await mergeBaseOf(folder, one.url, commit, one.headRefOid)) === commit) found = one
  }
  return branches
}

/** The address of a pull request's repository. */
export const repositoryOf = (url) => url.replace(/\/pull\/\d+.*$/, '')

/** What a fetch of one branch leaves behind, also in a project that usually fetches something else. */
const trackingSpec = (remote, branch) => `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`

/** Whether `commit` has `other` in its history. Also no when this folder doesn't have one of them. */
export const contains = async (folder, commit, other) => (await git(folder, 'merge-base', '--is-ancestor', other, commit)) !== null

/** The newest commit of a branch on a remote right now, or null when it isn't there. `name` is what to call an address. */
export async function tipOnRemote(folder, remote, branch, name = remote) {
  const listed = await git(folder, 'ls-remote', remote, `refs/heads/${branch}`)
  if (listed === null) throw new Problem(`Couldn't reach ${name} to look at ${branch}. Try again.`, { isTemporary: true })
  return listed.split('\t')[0] || null
}

/** Where a push to this remote goes. It can be another address than it's read from, and even several. */
const pushedTo = async (folder, remote) => ((await git(folder, 'remote', 'get-url', '--push', '--all', remote)) ?? '').split('\n')

/** The same addresses, for finding out which repositories those are. */
export async function addressesOf(folder, remote, used) {
  used ??= await pushedTo(folder, remote)
  if (used.every((address) => hostIn(address).host)) return used
  const configured = (await git(folder, 'config', '--get-all', `remote.${remote}.pushurl`)) ?? (await git(folder, 'config', '--get-all', `remote.${remote}.url`)) ?? ''
  return used.map((address, index) => moreTelling(address, configured.split('\n')[index]))
}

/** Where a push to this remote goes, and the newest commit of a branch there. */
export async function wherePushed(folder, remote, branch) {
  const [readFrom, used] = await Promise.all([git(folder, 'remote', 'get-url', remote), pushedTo(folder, remote)])
  const addresses = await addressesOf(folder, remote, used)
  const tips = []
  for (const address of used) tips.push(await tipOnRemote(folder, !address || address === readFrom ? remote : address, branch, remote))
  return { addresses, tips }
}

/** Where the branch left the main one, or the commit this run started from. */
async function baseOf(workspace, remote, mainBranch, start) {
  if (!start.head) return EMPTY_TREE
  const main = remote ? `refs/remotes/${remote}/${mainBranch}` : `refs/heads/${mainBranch}`
  return (mainBranch && (await git(workspace, 'merge-base', main, 'HEAD'))) || start.head
}

/** What the branch is called on the remote, where its newest commit has to be, as { remote, branch }. */
async function branchOnTheRemote(workspace, { head, branch, upstream, remotes, mainBranch }) {
  // Usually origin, under the same name. If the branch follows another one there, or a fork, that one
  // counts, except for the main branch, which is only where it came from.
  const followed = remotes.find(({ name }) => upstream?.startsWith(`${name}/`))?.name
  const pushedTo = followed ?? remotes[0].name
  const followedBranch = followed && upstream.slice(followed.length + 1)
  const isElsewhere = followedBranch && ![branch, mainBranch].includes(followedBranch)
  const name = isElsewhere ? followedBranch : branch
  const listed = await git(workspace, 'ls-remote', pushedTo, `refs/heads/${name}`)
  if (listed === null) {
    throw new Problem(`Couldn't reach ${pushedTo} to check that your commit is pushed. Try again.`, { isTemporary: true })
  }
  if (listed.split('\t')[0] === head) return { remote: pushedTo, branch: name }
  const push = `git push -u ${pushedTo} ${branch}`
  throw new Problem(
    `Your latest commit, ${head.slice(0, 12)}, isn't on ${isElsewhere
      ? `${upstream}, which ${branch} follows. If the PR comes from there, push it there. If not: ${push}`
      : `${pushedTo} yet. Push it first: ${push}`}`
  )
}

/**
 * The open pull request that ends in this commit, and where its work left the branch it goes into.
 * Once a run knows its pull request, no longer seeing the repository isn't an answer. A fork can have a branch with the
 * same name and even the same commit, so it only counts when it comes from where this was pushed.
 */
async function openPullRequest(workspace, { remote, branch, commit, its }) {
  const addresses = await addressesOf(workspace, remote)
  const isOpen = await isStillOpen(workspace, { its, addresses, branch })
  const list = () => gitHub(workspace, !its, 'pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,headRefOid,baseRefName,headRepository,headRepositoryOwner')
  const open = isOpen ? [its] : JSON.parse((await list()) ?? '[]')
  const [pullRequest] = await comingFrom(workspace, addresses, open.filter(({ headRefOid }) => headRefOid === commit))
  if (!pullRequest) {
    if (!isOpen) return null
    throw new Problem(`${its.url} doesn't have your latest commit, ${commit.slice(0, 12)}, yet. GitHub can take a moment after a push. Try again.`, { isTemporary: true })
  }
  const { url, baseRefName: into } = pullRequest
  return { url, into, base: await mergeBaseOf(workspace, url, into, commit) }
}

/** Where the branch that a merged pull request went into was right before that. */
function baseBefore(folder, url) {
  const { hostname, pathname } = new URL(url)
  return gitHub(folder, false, 'api', '--hostname', hostname, `repos${pathname.replace('/pull/', '/pulls/')}`, '--jq', '.base.sha')
}

/** Where this commit left the branch that its pull request goes into. */
export function mergeBaseOf(folder, url, into, commit) {
  const { hostname, pathname } = new URL(url)
  const [, owner, repo] = pathname.split('/')
  return gitHub(folder, false, 'api', '--hostname', hostname, `repos/${owner}/${repo}/compare/${encodeURIComponent(into)}...${commit}`, '--jq', '.merge_base_commit.sha')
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

/** When a branch was made here, or null when Git doesn't know. Its log ends with that, unless it's too old or turned off. */
export async function madeHere(folder, branch) {
  const log = await git(folder, 'log', '--walk-reflogs', '--date=unix', '--format=%gd %gs', `refs/heads/${branch}`)
  return 1000 * /@\{(\d+)\} branch: Created from .*$/.exec(log ?? '')?.[1] || null
}

/** The newest commit of a branch, or null when the branch is gone. */
export const tipOf = (folder, branch) => git(folder, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
