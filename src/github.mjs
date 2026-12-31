// What GitHub says about a pull request that a task in the queue waits for, and the one thing it's asked to do:
// merge exactly the commit that was approved. Orca has no command for that, so it's GitHub's own command line.
import { ghProgram, gitHub, run } from './git.mjs'
import { Problem } from './problem.mjs'

const FIELDS = 'url,state,isDraft,headRefOid,headRefName,baseRefName,isCrossRepository,mergeCommit,mergeStateStatus'

export const lookAtPullRequest = async (folder, url) => JSON.parse(await gitHub(folder, false, 'pr', 'view', url, '--json', FIELDS))

/** The newest pull request of a branch that ends in this commit, open or not. Null when there's none. */
export async function findPullRequest(folder, branch, commit) {
  const found = JSON.parse(await gitHub(folder, false, 'pr', 'list', '--head', branch, '--state', 'all', '--json', 'url,headRefOid'))
  return found.find(({ headRefOid }) => headRefOid === commit)?.url ?? null
}

/** The names of the checks that didn't pass, and of those that aren't done yet. */
export async function checksOf(folder, url) {
  // It also ends with an error when a check failed or isn't done, but the list is there all the same.
  const { error, stdout, stderr } = await run(ghProgram(), ['pr', 'checks', url, '--json', 'bucket,name'], folder, 20_000)
  if (/no checks reported/i.test(stderr)) return { failed: [], pending: [] }
  let checks
  try {
    checks = JSON.parse(stdout)
  } catch {
    throw new Problem(`Couldn't ask GitHub about the checks. ${(stderr || error?.message || '').split('\n', 1)[0]}`, { isTemporary: true })
  }
  const named = (...buckets) => checks.filter(({ bucket }) => buckets.includes(bucket)).map(({ name }) => name)
  return { failed: named('fail', 'cancel'), pending: named('pending') }
}

/** Why GitHub wouldn't merge it now, or null. It isn't asked to when it would refuse. */
export const whyNotMergeable = ({ mergeStateStatus, baseRefName }) =>
  ({
    BEHIND: `GitHub wants it to have the latest ${baseRefName} first. That's a new commit, so it needs a new review.`,
    BLOCKED: "GitHub doesn't allow it yet. A review, a check or something else that this repository asks for is missing.",
    DIRTY: `It has conflicts with ${baseRefName}. Solving them is a new commit, so it needs a new review.`,
    UNKNOWN: "GitHub is still working out if it can be merged."
  })[mergeStateStatus] ?? null

const METHODS = { MERGE: '--merge', SQUASH: '--squash', REBASE: '--rebase' }

/**
 * Merges it as this repository usually does, and only if it still ends in this commit. Nothing is forced: the
 * repository's rules count. Throws when GitHub refuses. Coming back doesn't mean that it's merged, because
 * GitHub can also put it in a queue. Only its state says that.
 */
export async function merge(folder, url, commit) {
  const repository = url.replace(/\/pull\/\d+.*$/, '')
  const { viewerDefaultMergeMethod } = JSON.parse(await gitHub(folder, false, 'repo', 'view', repository, '--json', 'viewerDefaultMergeMethod'))
  const { error, stderr } = await run(ghProgram(), ['pr', 'merge', url, METHODS[viewerDefaultMergeMethod] ?? '--merge', '--match-head-commit', commit], folder, 60_000)
  if (error) throw new Problem(`GitHub didn't merge it. ${(stderr || error.message).trim().split('\n').slice(0, 3).join(' ')}`)
}

/** The open pull requests that would lose something without this branch: they come from it, or go into it. */
export async function openPullRequestsWith(folder, repository, branch) {
  const lists = await Promise.all(['--head', '--base'].map((side) => gitHub(folder, false, 'pr', 'list', '--repo', repository, side, branch, '--state', 'open', '--json', 'url')))
  return [...new Set(lists.flatMap((list) => JSON.parse(list)).map(({ url }) => url))]
}
