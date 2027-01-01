// What GitHub says about a pull request that a task in the queue waits for, and the one thing it's asked to do:
// merge exactly the commit that was approved, and delete its branch after that. Orca has no command for either, so
// it's GitHub's own command line. Both are always about the repository in the pull request's own address.
import { ghProgram, gitHub, pullRequestsFrom, repositoryOf, run } from './git.mjs'
import { Problem } from './problem.mjs'

const FIELDS = 'url,state,isDraft,headRefOid,headRefName,headRepository,headRepositoryOwner,baseRefName,isCrossRepository,mergeCommit,mergeStateStatus'

export const lookAtPullRequest = async (folder, url) => JSON.parse(await gitHub(folder, false, 'pr', 'view', url, '--json', FIELDS))

const isOnGitHub = (address) => /(^|[@/.])(github\.com|[\w-]+\.ghe\.com)[/:]/i.test(address)

/**
 * The pull requests that come from this branch at one of these addresses, as far as they matter: those that are open,
 * and those that were merged with this commit. No answer only means none when the project is somewhere else, because
 * otherwise nobody knows if there are checks to wait for.
 */
export async function findPullRequests(folder, { addresses, branch, commit }) {
  const own = await pullRequestsFrom({ workspace: folder, addresses, branch, state: 'all' }).catch((error) => {
    if (!addresses.some(isOnGitHub) && /isn't installed|known GitHub host/.test(error.message)) return []
    throw error
  })
  return own.filter(({ state, headRefOid }) => state === 'OPEN' || (state === 'MERGED' && headRefOid === commit))
}

/** The one that ends in this commit: an open one, or else one that was merged. */
const withCommit = (all, commit) => ['OPEN', 'MERGED'].map((wanted) => all.find(({ state, headRefOid }) => state === wanted && headRefOid === commit)).find(Boolean)

/** The pull request that took the place of this one, with the same branch in the same repository, and the same commit. */
export async function findReplacement(folder, old, commit) {
  const { url, headRefName } = old
  const placeOf = ({ isCrossRepository, headRepository, headRepositoryOwner }) => (isCrossRepository ? `${headRepositoryOwner?.login}/${headRepository?.name}` : 'the same')
  const all = JSON.parse(await gitHub(folder, false, 'pr', 'list', '--repo', repositoryOf(url), '--head', headRefName, '--state', 'all', '--json', FIELDS))
  return withCommit(all.filter((one) => placeOf(one) === placeOf(old)), commit) ?? null
}

/** What its repository is like right now: its ID, its default branch, and how it usually merges. */
export async function lookAtRepository(folder, url) {
  const { id, defaultBranchRef, viewerDefaultMergeMethod } = JSON.parse(await gitHub(folder, false, 'repo', 'view', repositoryOf(url), '--json', 'id,defaultBranchRef,viewerDefaultMergeMethod'))
  return { id, main: defaultBranchRef.name, method: viewerDefaultMergeMethod }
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
 * Merges it as this repository usually does, only if it still ends in this commit, and only into the branch that
 * is the default one right now. Nothing is forced: the
 * repository's rules count. Throws when GitHub refuses. Coming back doesn't mean that it's merged, because
 * GitHub can also put it in a queue. Only its state says that.
 */
export async function merge(folder, url, commit) {
  const [{ main, method }, { state, baseRefName }] = await Promise.all([lookAtRepository(folder, url), lookAtPullRequest(folder, url)])
  if (state === 'MERGED') return
  if (baseRefName !== main) throw new Problem(`It goes into ${baseRefName} now, and not into ${main}, so it isn't merged from here.`)
  const { error, stderr } = await run(ghProgram(), ['pr', 'merge', url, METHODS[method] ?? '--merge', '--match-head-commit', commit], folder, 60_000)
  if (error) throw new Problem(`GitHub didn't merge it. ${(stderr || error.message).trim().split('\n').slice(0, 3).join(' ')}`)
}

/** The newest commit of a branch in the repository of this pull request, or null when it isn't there. */
export async function tipOnGitHub(folder, url, branch) {
  const { hostname, pathname } = new URL(repositoryOf(url))
  const path = `repos${pathname}/git/matching-refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`
  const found = JSON.parse(await gitHub(folder, false, 'api', '--hostname', hostname, path))
  return found.find(({ ref }) => ref === `refs/heads/${branch}`)?.object.sha ?? null
}

const DELETE = 'mutation($id: ID!, $name: GitRefname!, $from: GitObjectID!, $to: GitObjectID!) { updateRefs(input: { repositoryId: $id, refUpdates: [{ name: $name, beforeOid: $from, afterOid: $to }] }) { clientMutationId } }'

/** Deletes a branch there, and only if it still ends in this commit. GitHub checks that in the same moment. */
export async function deleteOnGitHub(folder, url, branch, commit) {
  const { id } = await lookAtRepository(folder, url)
  const values = { query: DELETE, id, name: `refs/heads/${branch}`, from: commit, to: '0'.repeat(commit.length) }
  await gitHub(folder, false, 'api', 'graphql', '--hostname', new URL(url).hostname, ...Object.entries(values).flatMap(([name, value]) => ['-f', `${name}=${value}`]))
  if (await tipOnGitHub(folder, url, branch)) throw new Problem(`GitHub was asked to delete ${branch}, but it's still there.`)
}

/** The open pull requests that would lose something without this branch: they come from it, or go into it. A fork has its own one with that name. */
export async function openPullRequestsWith(folder, url, branch) {
  const lists = await Promise.all(['--head', '--base'].map((side) => gitHub(folder, false, 'pr', 'list', '--repo', repositoryOf(url), side, branch, '--state', 'open', '--json', 'url,isCrossRepository')))
  const [from, into] = lists.map((list) => JSON.parse(list))
  return [...new Set([...from.filter(({ isCrossRepository }) => !isCrossRepository), ...into].map(({ url }) => url))]
}
