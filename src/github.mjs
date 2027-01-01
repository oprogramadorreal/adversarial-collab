// What GitHub says about a pull request that a task in the queue waits for, and the one thing it's asked to do:
// merge exactly the commit that was approved, and delete its branch after that. Orca has no command for either, so
// it's GitHub's own command line. Both are always about the repository in the pull request's own address.
import { addressesOf, ghProgram, git, gitHub, pullRequestsFrom, repositoryAt, repositoryOf, run } from './git.mjs'
import { Problem } from './problem.mjs'

const FIELDS = 'url,state,isDraft,headRefOid,headRefName,headRepository,headRepositoryOwner,baseRefName,isCrossRepository,mergeStateStatus'

export const lookAtPullRequest = async (folder, url) => JSON.parse(await gitHub(folder, false, 'pr', 'view', url, '--json', FIELDS))

/**
 * The servers that gh is signed in to. A company can have one of its own with any name, and only gh knows that it's
 * GitHub. Nothing is asked of any other server.
 */
async function serversOfGh(folder) {
  const { error, stdout, stderr } = await run(ghProgram(), ['auth', 'status'], folder, 20_000)
  const said = `${stdout}\n${stderr}`
  // Each one has a line of its own, also when its sign-in doesn't work right now.
  const servers = [...said.matchAll(/^([\w-]+(?:\.[\w-]+)+)\s*$/gm)].map(([, server]) => server.toLowerCase())
  if (!servers.length && error && error.code !== 'ENOENT' && !/not logged in/i.test(said)) throw new Problem("Couldn't ask gh which servers it's signed in to. Try again.", { isTemporary: true })
  return servers
}

/** Those of these addresses that are on GitHub, each repository once, like github.com/owner/name. */
async function onGitHub(folder, addresses) {
  const places = (await Promise.all(addresses.map(repositoryAt))).filter(({ host }) => host)
  const servers = places.some(({ isOnGitHub }) => !isOnGitHub) ? await serversOfGh(folder) : []
  return new Set(places.filter(({ isOnGitHub, host }) => isOnGitHub || servers.includes(host)).map(({ host, name }) => `${host}/${name}`.toLowerCase()))
}

/** The addresses of all remotes, for reading and for pushing, as they're configured and as Git rewrites them. */
async function addressesIn(folder) {
  const [configured, used] = await Promise.all([git(folder, 'config', '--get-regexp', '^remote\\..*\\.(push)?url$'), git(folder, 'remote', '-v')])
  const found = [...(configured ?? '').matchAll(/^\S+ (.+)$/gm), ...(used ?? '').matchAll(/^\S+\t(.+) \((?:fetch|push)\)/gm)]
  return [...new Set(found.map(([, address]) => address))]
}

/**
 * The pull requests that come from this branch at one of these addresses, as far as they matter: those that are open,
 * and those that were merged with this commit. They can go into any repository that the folder knows, and gh only
 * chooses one. No answer only means none when the project is somewhere else, because otherwise nobody knows if
 * there are checks to wait for. With `isFromAny`, they can come from this branch at any remote too.
 */
export async function findPullRequests(folder, { addresses, branch, commit, isFromAny }) {
  const remotes = await addressesIn(folder)
  const [own, known] = await Promise.all([addresses, remotes].map((some) => onGitHub(folder, some)))
  const from = isFromAny ? [...addresses, ...remotes] : addresses
  const ask = (into) => pullRequestsFrom({ workspace: folder, addresses: from, branch, state: 'all', into }).catch((error) => {
    // A remote can be there long after its repository is gone. But the one with this branch is there, also when gh can't see it.
    const isGone = into && !own.has(into) && /Could not resolve to a Repository/i.test(error.message)
    if (isGone || (!own.size && /isn't installed|known GitHub host/.test(error.message))) return []
    throw error
  })
  const lists = await Promise.all([undefined, ...new Set([...own, ...known])].map(ask))
  const all = new Map(lists.flat().map((one) => [one.url, one]))
  return [...all.values()].filter(({ state, headRefOid }) => state === 'OPEN' || (state === 'MERGED' && headRefOid === commit))
}

/**
 * What the other pull requests with the same commit change about this one, in the words of `endOf`. When one of them was
 * merged into the same branch, the work is there already. When this one isn't from the review (`isKnown`), nobody said
 * which one it's about, so the default branch of any of their projects is as good. `elsewhere` is the link of one
 * in another project, which `isMergedThere` or is still open. A push to this `remote` can go to several places, and each
 * can have one, so gh has to see all of them.
 */
export async function lookBesides(folder, { url, headRefOid: commit, headRefName: branch, baseRefName, headRepository, headRepositoryOwner }, { isKnown, remote }) {
  const addresses = [`${new URL(url).origin}/${headRepositoryOwner?.login}/${headRepository?.name}`, ...(remote ? await addressesOf(folder, remote) : [])]
  const all = (await findPullRequests(folder, { addresses, branch, commit, isFromAny: true })).filter(({ headRefOid }) => headRefOid === commit)
  const isHere = (one) => repositoryOf(one.url) === repositoryOf(url)
  const merged = all.filter(({ state }) => state === 'MERGED')
  for (const one of merged) {
    const isIt = isKnown ? isHere(one) && one.baseRefName === baseRefName : one.baseRefName === (await lookAtRepository(folder, one.url)).main
    if (isIt) return { pullRequest: await lookAtPullRequest(folder, one.url), isMerged: true }
  }
  const elsewhere = [...merged, ...all].find((one) => !isHere(one))
  return { elsewhere: elsewhere?.url, isMergedThere: elsewhere?.state === 'MERGED' }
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
 * Merges it with this `method`, and only if it still ends in this commit. That's all that GitHub makes sure of, so
 * everything else has to be looked at right before. Nothing is forced: the repository's rules count. Throws when GitHub
 * refuses. Coming back doesn't mean that it's merged, because GitHub can also put it in a queue. Only its state says that.
 */
export async function merge(folder, url, commit, method) {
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

/**
 * When a branch was made there, by this computer's clock, as the earliest and the latest moment, or null when GitHub
 * doesn't know. It keeps a list of what happened to every branch, with the newest first.
 */
export async function madeOnGitHub(folder, url, branch) {
  const { hostname, pathname } = new URL(repositoryOf(url))
  const asked = Date.now()
  const said = await gitHub(folder, false, 'api', '--include', '--hostname', hostname, `repos${pathname}/activity?activity_type=branch_creation&ref=${encodeURIComponent(`refs/heads/${branch}`)}`).catch((error) => {
    // An older server of a company doesn't have that list.
    if (/HTTP 404/.test(error.message)) return ''
    throw error
  })
  const answered = Date.now()
  if (!said) return null
  const now = Date.parse(/^date: (.+)$/im.exec(said)?.[1] ?? '')
  const made = Date.parse(JSON.parse(said.slice(said.search(/^\[/m)))[0]?.timestamp ?? '')
  // Both only say the second, and nobody knows when between the question and the answer it looked at its clock.
  return Number.isFinite(made - now) ? { earliest: made - now + asked - 1000, latest: made - now + answered + 1000 } : null
}

const DELETE = 'mutation($id: ID!, $name: GitRefname!, $from: GitObjectID!, $to: GitObjectID!) { updateRefs(input: { repositoryId: $id, refUpdates: [{ name: $name, beforeOid: $from, afterOid: $to }] }) { clientMutationId } }'

/** Deletes a branch there, and only if it still ends in this commit. GitHub checks that in the same moment. */
export async function deleteOnGitHub(folder, url, branch, commit) {
  const { id } = await lookAtRepository(folder, url)
  const values = { query: DELETE, id, name: `refs/heads/${branch}`, from: commit, to: '0'.repeat(commit.length) }
  await gitHub(folder, false, 'api', 'graphql', '--hostname', new URL(url).hostname, ...Object.entries(values).flatMap(([name, value]) => ['-f', `${name}=${value}`]))
  if (await tipOnGitHub(folder, url, branch)) throw new Problem(`GitHub was asked to delete ${branch}, but it's still there.`)
}

/**
 * The open pull requests that would lose something without this branch: they go into it, or come from it, and then
 * they can also go into another repository. A fork has its own one with that name.
 */
export async function openPullRequestsWith(folder, url, branch) {
  const repository = repositoryOf(url)
  const list = async (side) => JSON.parse(await gitHub(folder, false, 'pr', 'list', '--repo', repository, side, branch, '--state', 'open', '--json', 'url,isCrossRepository'))
  const [from, into, elsewhere] = await Promise.all([list('--head'), list('--base'), findPullRequests(folder, { addresses: [repository], branch })])
  return [...new Set([...from.filter(({ isCrossRepository }) => !isCrossRepository), ...into, ...elsewhere].map(({ url }) => url))]
}
