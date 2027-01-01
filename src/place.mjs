// Where a task in the queue starts. It looks at everything first, and only then switches branches. It never forces,
// stashes or discards anything: when Git refuses, or something could get lost or mixed up, the task waits.
import { addressesOf, changeGit, contains, git, isPushedTo, isSamePlace, lookAt, madeHere, mainBranchOf, remoteFor, remoteOf, repositoryOf, tipOf, tipOnRemote, trackingSpec } from './git.mjs'
import { deleteOnGitHub, madeOnGitHub, lookAtPullRequest, lookAtRepository, openPullRequestsWith, tipOnGitHub } from './github.mjs'
import { Problem } from './problem.mjs'
import { shortList } from './text.mjs'

/**
 * Which branch is the default one right now. The remote says so, because it can be another one than this folder
 * knows. Without a remote, there can be none. `url` is the project on GitHub that counts, or a pull request there. When
 * no remote has that one, only GitHub knows its default branch, and `isAway` says that it can't be fetched.
 */
export async function mainNow(folder, url) {
  const remote = await remoteOf(folder, url)
  if (!remote && url) return { remote, branch: (await lookAtRepository(folder, url)).main, isAway: true }
  if (!remote) return { remote, branch: await mainBranchOf(folder) }
  const branch = (await git(folder, 'ls-remote', '--symref', remote, 'HEAD'))?.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
  if (!branch) throw new Problem(`Couldn't ask ${remote} for its default branch.`, { isTemporary: true })
  return { remote, branch }
}

/** The same with its newest commit, which is here after that. */
export async function latestMain(folder, url) {
  const { remote, branch, isAway } = await mainNow(folder, url)
  if (isAway) throw new Problem(`The last pull request before this task is in ${repositoryOf(url)}, and no remote here has that. Add it, so that its default branch can be checked: git remote add upstream ${repositoryOf(url)}`)
  if (!branch) throw new Problem("This project has no remote and no branch called main or master, so it isn't clear where to start.")
  if (!remote) return { remote, branch, commit: await tipOf(folder, branch) }
  await changeGit(folder, `Couldn't get the latest ${branch} from ${remote}.`, 'fetch', '--quiet', remote, trackingSpec(remote, branch))
  return { remote, branch, commit: await git(folder, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`) }
}

/**
 * The branch that a plan was about, as it is now, in the words of `endOf`. `goal` is what the next task finishes with
 * there. A plan only reads it. Commits need a branch that isn't merged yet, and a pull request one that's pushed.
 */
export async function branchAsItIs(folder, { branch, name = branch, pullRequest: url, remote, addresses }, goal) {
  const commit = await tipOf(folder, branch)
  if (!commit) throw new Problem(`There's no branch called ${branch} here any more.`)
  const pullRequest = url && goal !== 'plan' ? await lookAtPullRequest(folder, url) : url ? { url } : null
  const isFork = Boolean(pullRequest?.isCrossRepository)
  const isMerged = pullRequest?.state === 'MERGED'
  const end = { branch, name, commit, remote: null, pullRequest, isFork, isMerged }
  return goal !== 'pr' || isFork || isMerged ? end : { ...end, remote: await whereItIs(folder, { branch, name, commit, remote, addresses, pullRequest: url }) }
}

/** Where commits on this branch would be pushed now. */
const pushesOf = async (folder, branch) =>
  remoteFor(folder, { branch, upstream: await git(folder, 'for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`) })

/**
 * The remote with this branch, or null in a project that never had one. A pull request can only go into a branch that's
 * there, and the one there can be another one with the same name. `before` is the remote that it was pushed to and
 * `addresses` where that led, if that's known.
 */
export async function whereItIs(folder, { branch, name, commit, remote: before, addresses, pullRequest: url }) {
  const remote = url ? await remoteOf(folder, url) : (before ?? (await pushesOf(folder, branch)).remote)
  if (!remote && !url) return null
  if (!url && addresses && !(await isSamePlace(folder, addresses, await addressesOf(folder, remote)))) throw new Problem(`${remote} is another repository now than the one that ${branch} was pushed to. Change it back, or edit this task.`)
  if (!remote || (await tipOnRemote(folder, remote, name)) !== commit) throw new Problem(`${branch} isn't on ${remote ?? 'a remote'} as it is here, so a pull request can't go into it. Push it first.`)
  return remote
}

/**
 * The open pull request that new commits on this branch go into, or null when it has none. Git's settings for where to
 * push can have changed, and then they would go somewhere else than the ones before. `before` is the remote that has
 * those and `addresses` where that led, if that's known.
 */
export async function whereCommitsGo(folder, { branch, remote: before, addresses, pullRequest: url }) {
  const { remote, addresses: now } = await pushesOf(folder, branch)
  const pullRequest = url ? await lookAtPullRequest(folder, url) : null
  const isOpen = pullRequest?.state === 'OPEN'
  if (!remote && (isOpen || before)) throw new Problem(`There's no remote here any more, so new commits would only stay here, and the ones before are ${isOpen ? `in ${url}` : `on ${before}`}. Add it again, or edit this task.`)
  const isSame = isOpen ? pullRequest.headRefName === branch && (await isPushedTo(folder, remote, pullRequest)) : addresses ? await isSamePlace(folder, addresses, now) : !before || before === remote
  if (!isSame) throw new Problem(`New commits would go to ${branch} on ${remote} now, and the ones before are ${isOpen ? `in ${url}, which comes from somewhere else` : before === remote ? 'in the repository that this was before' : `on ${before}`}. Change where Git pushes ${branch}, or edit this task.`)
  return isOpen ? url : null
}

/**
 * How to get this commit checked out: on this branch, or on none for a task that makes its own from there. Returns
 * what does it, or null when it already is. `known` are the uncommitted changes from before the last task,
 * which are the user's and can come along. `isBehindFine` is for a branch that can move forward to the commit.
 */
export async function wayTo(folder, { branch, commit, remote, main, isBehindFine }, known = {}) {
  const now = await lookAt(folder)
  if (!now) throw new Problem("Git can't read this repository. Run git status in it to see why.")
  const isThere = ({ head, branch: on }) => head === commit && (branch ? on === branch : !on || on === main)
  if (isThere(now)) return null
  const loose = Object.keys(now.changes).filter((path) => now.changes[path] !== known[path])
  if (loose.length) throw new Problem(`This needs another branch, and these files have changes that aren't committed: ${shortList(loose)}. Commit them or put them away first.`)
  // Git would leave these behind with only a warning.
  if (!now.branch && now.head && !(await git(folder, 'for-each-ref', '--count=1', '--contains', now.head))) {
    throw new Problem(`This needs another branch, and the commits that are checked out now, up to ${now.head.slice(0, 7)}, aren't on any branch. Give them one first.`)
  }
  const tip = branch && (await tipOf(folder, branch))
  if (tip && tip !== commit && !(isBehindFine && (await contains(folder, commit, tip)))) {
    throw new Problem(`${branch} has commits here that aren't ${remote ? `on ${remote}` : 'part of what was approved'}. Push them or move them to another branch first.`)
  }
  return async () => {
    // Git would replace ignored files without a word, and a file with somebody's own settings is often one of those.
    const change = (what, command, ...args) => changeGit(folder, what, command, '--quiet', '--no-overwrite-ignore', ...args)
    const refused = `Couldn't switch to ${branch ?? main}.`
    if (!branch) await change(refused, 'switch', '--detach', commit)
    else if (tip) await change(refused, 'switch', branch)
    else await change(refused, 'switch', '--create', branch, commit)
    if (tip && tip !== commit) await change(`Couldn't move ${branch} forward.`, 'merge', '--ff-only', commit)
    if (!isThere((await lookAt(folder)) ?? {})) throw new Problem(`Something else changed what's checked out while this was switching to ${branch ?? main}.`)
  }
}

/** Git and GitHub only know the second when something happened. */
const ABOUT_MS = 2000

/**
 * Deletes the branch of a merged pull request, there and here, as long as it still ends in the commit that was
 * approved. GitHub and Git check that again as they do it, so nothing gets lost that came a moment ago. If it's
 * gone already, that's fine: GitHub can do it on its own after a merge. `since` is when the task started: what was there
 * before is somebody's own branch, also when the task used it.
 */
export async function deleteBranch(folder, { branch, name, commit, remote, isFork, pullRequest }, { main, since }) {
  const refuse = (why) => {
    throw new Problem(`${name} was merged, but it can't be deleted. ${why} Delete it yourself, or edit this task to leave it.`)
  }
  const refuseUnlessNew = (made) => {
    if (!made || made < since - ABOUT_MS) refuse('It was there before that task, or nobody knows when it was made.')
  }
  if ([branch, name].includes(main)) refuse("It's the default branch.")
  if (isFork) refuse("It's in a fork.")
  const lookHere = async () => {
    const tip = await tipOf(folder, branch)
    if (tip && tip !== commit) refuse('It has other commits here now.')
    if ((await git(folder, 'worktree', 'list', '--porcelain'))?.split('\n').includes(`branch refs/heads/${branch}`)) refuse("It's checked out in some folder.")
    return tip
  }
  if (await lookHere()) refuseUnlessNew(await madeHere(folder, branch))
  const { url } = pullRequest
  const tip = await tipOnGitHub(folder, url, name)
  if (tip) {
    if (tip !== commit) refuse('It has other commits on GitHub now.')
    refuseUnlessNew(await madeOnGitHub(folder, url, name))
    const others = await openPullRequestsWith(folder, url, name)
    if (others.length) refuse(`Another open pull request needs it: ${shortList(others)}.`)
    await deleteOnGitHub(folder, url, name, commit).catch((error) => refuse(error.message))
  }
  // What a fetch left behind from there.
  await git(folder, 'update-ref', '-d', `refs/remotes/${remote}/${name}`, commit)
  if (!(await lookHere())) return
  await changeGit(folder, `${branch} was merged and is gone from GitHub, but not here.`, 'update-ref', '-d', `refs/heads/${branch}`, commit)
  // Which branch it followed, and so on.
  await git(folder, 'config', '--remove-section', `branch.${branch}`)
}
