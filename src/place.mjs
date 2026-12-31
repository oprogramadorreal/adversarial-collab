// Where a task in the queue starts. It looks at everything first, and only then switches branches. It never forces,
// stashes or discards anything: when Git refuses, or something could get lost or mixed up, the task waits.
import { changeGit, contains, git, lookAt, mainBranchOf, remoteFor, tipOf, tipOnRemote, trackingSpec } from './git.mjs'
import { openPullRequestsWith } from './github.mjs'
import { remoteOf } from './finish.mjs'
import { Problem } from './problem.mjs'
import { shortList } from './text.mjs'

/**
 * The default branch as it is right now. The remote says which one that is, because it can have another name by
 * now. `url` is a pull request in the repository that counts, when there's more than one remote.
 */
export async function latestMain(folder, url) {
  const remote = await remoteOf(folder, url)
  if (!remote) {
    const branch = await mainBranchOf(folder)
    if (!branch) throw new Problem("This project has no remote and no branch called main or master, so it isn't clear where to start.")
    return { remote, branch, commit: await tipOf(folder, branch) }
  }
  const branch = (await git(folder, 'ls-remote', '--symref', remote, 'HEAD'))?.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
  if (!branch) throw new Problem(`Couldn't ask ${remote} for its default branch.`, { isTemporary: true })
  await changeGit(folder, `Couldn't get the latest ${branch} from ${remote}.`, 'fetch', '--quiet', remote, trackingSpec(remote, branch))
  return { remote, branch, commit: await git(folder, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`) }
}

/** The branch that a plan was about, as it is now. */
export async function branchAsItIs(folder, branch, needsRemote) {
  const commit = await tipOf(folder, branch)
  if (!commit) throw new Problem(`The branch ${branch} is gone.`)
  if (!needsRemote || !(await remoteOf(folder))) return { branch, name: branch, commit, remote: null }
  const upstream = await git(folder, 'for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch}`)
  const { remote } = await remoteFor(folder, { branch, upstream })
  if ((await tipOnRemote(folder, remote, branch)) !== commit) throw new Problem(`${branch} isn't on ${remote} as it is here, so a pull request can't go into it. Push it first.`)
  return { branch, name: branch, commit, remote }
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
    const refused = `Couldn't switch to ${branch ?? main}.`
    if (!branch) await changeGit(folder, refused, 'switch', '--quiet', '--detach', commit)
    else if (tip) await changeGit(folder, refused, 'switch', '--quiet', branch)
    else await changeGit(folder, refused, 'switch', '--quiet', '--create', branch, commit)
    if (tip && tip !== commit) await changeGit(folder, `Couldn't move ${branch} forward.`, 'merge', '--quiet', '--ff-only', commit)
    if (!isThere((await lookAt(folder)) ?? {})) throw new Problem(`Something else changed what's checked out while this was switching to ${branch ?? main}.`)
  }
}

/**
 * Deletes the branch of a merged pull request, there and here, as long as it still ends in the commit that was
 * approved. If it's gone already, that's fine: GitHub can do it on its own after a merge.
 */
export async function deleteBranch(folder, { branch, name, commit, remote, isFork, pullRequest }, main) {
  const refuse = (why) => {
    throw new Problem(`${name} was merged, but it can't be deleted. ${why} Delete it yourself, or edit this task to leave it.`)
  }
  if ([branch, name].includes(main)) refuse("It's the default branch.")
  if (isFork) refuse("It's in a fork.")
  const here = await tipOf(folder, branch)
  if (here && here !== commit) refuse('It has other commits here now.')
  if ((await git(folder, 'worktree', 'list', '--porcelain'))?.split('\n').includes(`branch refs/heads/${branch}`)) refuse("It's checked out in some folder.")
  const tip = await tipOnRemote(folder, remote, name)
  if (tip) {
    if (tip !== commit) refuse(`It has other commits on ${remote} now.`)
    const addresses = (await git(folder, 'remote', 'get-url', '--push', '--all', remote))?.split('\n') ?? []
    if (addresses.length !== 1) refuse(`${remote} pushes to more than one place.`)
    const others = await openPullRequestsWith(folder, pullRequest.url.replace(/\/pull\/\d+.*$/, ''), name)
    if (others.length) refuse(`Another open pull request needs it: ${shortList(others)}.`)
    await changeGit(folder, `${name} was merged, but it couldn't be deleted on ${remote}.`, 'push', '--quiet', `--force-with-lease=refs/heads/${name}:${commit}`, remote, `:refs/heads/${name}`)
  }
  // Git's own check doesn't know a squashed branch as merged. This one ends in exactly the commit that was.
  if (here) await changeGit(folder, `${branch} was merged and is gone from ${remote}, but not here.`, 'branch', '--quiet', '--delete', '--force', branch)
}
