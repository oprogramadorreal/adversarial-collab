// Whether a task is really over, so that the next one in the queue can start. An approval isn't enough: after it,
// the lead still has to see that the checks pass and mark the pull request ready. All of that shows in Git and on
// GitHub, so nobody has to take the lead's word for it.
import { join } from 'node:path'
import { addressOf, contains, goesInto, isAt, isSamePlace, lookAtParent, mainBranchOf, mergeBaseOf, remotesOf, tipOf, wherePushed } from './git.mjs'
import { checksOf, findPullRequests, lookAtPullRequest } from './github.mjs'
import { Problem } from './problem.mjs'
import { commitsOf, pullRequestsOf, stopsOf } from './store.mjs'
import { shortList } from './text.mjs'
import { approvedRound, isStuck, mayStillWork } from './view.mjs'

/** A review can run in the background. Then the lead is idle when the approval comes, and wakes up a moment later. */
export const QUIET_MS = 20_000

/**
 * What a chat is doing: working, blocked, waiting or done. Orca's list only has open tabs, but one that was closed can
 * still be working. Without a state, Orca doesn't know, like when the last thing in there was a /compact.
 */
export async function stateOf(sessionId, { chats, orca }) {
  const open = chats.find(({ orcaSessionId }) => orcaSessionId === sessionId)
  if (open) return open.state ?? 'unknown'
  const { state } = await orca.read(sessionId, 1).catch((error) => {
    // There's no such chat any more, so nobody works in it.
    if (orca.isGone(error)) return { state: 'done' }
    if (orca.isNoChat(error)) return {}
    throw error
  })
  return state === 'done' ? 'closed' : (state ?? 'unknown')
}

/**
 * What a finished task left behind, as { repo, branch, commit, remote, name, isFork, pullRequest, isMerged, isClosed }
 * for each repository. `name` is what the branch is called on that remote. A plan leaves nothing. When the task isn't
 * over, or nobody can tell, it throws the reason in words for the user. `chats` is Orca's list of open agents.
 */
export async function endOf(run, context) {
  const ends = []
  for (const commit of commitsOf(run, await lastRoundOf(run, context))) {
    try {
      ends.push(await endIn(run, commit))
    } catch (error) {
      if (commit.repo && error instanceof Problem) throw new Problem(`In ${commit.repo}: ${error.message}`, error)
      throw error
    }
  }
  return ends
}

/** The approval that a task ended with, when nobody works on it any more. Otherwise it throws why not. It only asks Orca, so it's quick. */
export async function lastRoundOf(run, { chats, orca, quietMs = QUIET_MS, now = Date.now() }) {
  const agents = [{ ...run.lead, name: 'the lead' }, ...run.reviewers]
  const states = await Promise.all(agents.map(({ sessionId }) => (sessionId ? stateOf(sessionId, { chats, orca }) : 'unknown')))
  refuseUnlessApproved(run, states, now)
  refuseWhileBusy(run, agents, states)
  const round = approvedRound(run)
  if (now - (round.approvedAt ?? 0) < quietMs) throw new Problem(`"${run.title}" has just been approved, and its lead may still have something to do.`)
  return round
}

function refuseUnlessApproved(run, states, now) {
  const refuse = (text) => {
    throw new Problem(text)
  }
  const name = `"${run.title}"`
  if (mayStillWork(run, now)) refuse(`Nobody knows if the lead of ${name} got its task. Look at its tab.`)
  if (run.status === 'failed' || isStuck(run, now)) refuse(`${name} couldn't start.`)
  if (run.status === 'starting') refuse(`${name} is still opening its chats.`)
  if (stopsOf(run).length) refuse(`${name} is paused, because a reviewer was stopped. Let it go on first.`)
  if (run.status === 'approved') return
  if (run.status === 'needs-human') refuse(`${name} ended without an approval. Ask its lead for another review.`)
  if (states.some((state) => ['blocked', 'waiting'].includes(state))) refuse(`${name} needs you in one of its tabs.`)
  if (['closed', 'unknown'].includes(states[0])) refuse(`${name} isn't approved yet, and its lead's tab is closed. Open that chat again and tell it to go on.`)
  if (!states.includes('working')) refuse(`The lead of ${name} stopped before an approval. Its tab shows why.`)
  refuse(`${name} is still going.`)
}

function refuseWhileBusy(run, agents, states) {
  for (const [index, { name }] of agents.entries()) {
    const state = states[index]
    const who = name === 'Reviewer' ? 'the reviewer' : name
    if (state === 'working') throw new Problem(`"${run.title}" is approved, but ${who} is still working.`)
    if (['blocked', 'waiting'].includes(state)) throw new Problem(`"${run.title}" is approved, but ${who} needs you in its tab.`)
    if (state === 'unknown') throw new Problem(`"${run.title}" is approved, but nobody can tell if ${who} is still working. If its tab is closed, open that chat again.`)
  }
}

async function endIn(run, { repo, id: commit, branch, base, isPushed }) {
  const folder = join(run.workspace, repo)
  const title = `"${run.title}"`
  const start = repo ? (run.start.repos[repo] ?? {}) : run.start
  const end = { repo, branch, commit, base, remote: null, name: branch, isFork: false, pullRequest: null, isMerged: false, isClosed: false }
  /** The one from the review. When it's closed, no other one takes its place without another review. */
  const reviewed = pullRequestsOf(run)[repo]
  const isPullRequest = isPushed && run.goal !== 'current-branch'

  let tips = []
  let others = []
  if (isPullRequest) {
    if (!reviewed) throw new Problem(`${title} was approved without a pull request. Ask its lead to open one and run the review again.`)
    end.pullRequest = await lookAtPullRequest(folder, reviewed)
    end.name = end.pullRequest.headRefName
    end.remote = await remoteOf(folder, end.pullRequest.isCrossRepository ? null : end.pullRequest.url)
  } else if (isPushed) {
    // The user's branch can have one or not, and somebody can have opened it after the review.
    end.remote = start.remote ?? (await remoteOf(folder))
    const { addresses, ...pushed } = await wherePushed(folder, end.remote, branch)
    tips = pushed.tips
    end.addresses = start.addresses
    if (start.addresses && !(await isSamePlace(folder, start.addresses, addresses))) throw new Problem(`${end.remote} is another repository now than when ${title} started, and that's where its commits went. Change it back first.`)
    const found = await findPullRequests(folder, { addresses, branch, commit })
    const main = await mainBranchOf(folder, end.remote)
    const isComplete = ({ headRefOid }) => headRefOid === commit
    const intoMain = found.filter((one) => isComplete(one) && one.baseRefName === main)
    // Once one is merged, no other one takes its place.
    const url = reviewed ?? (intoMain.find(({ state }) => state === 'MERGED') ?? intoMain[0] ?? found.find(isComplete) ?? found[0])?.url
    const its = url ? await lookAtPullRequest(folder, url) : null
    end.isClosed = its?.state === 'CLOSED'
    if (!end.isClosed) end.pullRequest = its
    // The same commits can go to more than one place. After a merge, later ones there aren't about this task.
    others = found.filter((one) => one.url !== url && one.state === 'OPEN' && (isComplete(one) || its?.state !== 'MERGED'))
  }

  const { pullRequest } = end
  end.isFork = Boolean(pullRequest?.isCrossRepository)
  end.isMerged = pullRequest?.state === 'MERGED'
  if (end.isMerged && pullRequest.headRefOid !== commit) throw new Problem(`The pull request of ${title} was merged with commits that nobody approved. The approval was for ${short(commit)}.`)
  if (!end.isMerged) await refuseIfMoved(folder, { title, branch, commit, isPushed })
  if (pullRequest) await refuseUnlessReady(folder, pullRequest, { title, commit, base, isDraftFine: !isPullRequest, onto: start.onto })
  else if (start.onto && run.goal !== 'current-branch') await refuseUnlessOnTop(folder, start.onto, { title, commit })
  for (const other of others) await refuseUnlessReady(folder, other, { title, commit, isDraftFine: true, its: `Another pull request of ${title}, ${other.url},` })
  if (!end.isMerged && tips.some((tip) => tip !== commit)) throw new Problem(`${branch} on ${end.remote} is no longer the commit of ${title} that was approved, ${short(commit)}.`)
  return end
}

const short = (commit) => commit.slice(0, 7)
const AGAIN = 'Ask its lead to run the review again.'
export const WAS_CLOSED = 'was closed without being merged. If another one took its place, ask its lead to run the review again.'

async function refuseIfMoved(folder, { title, branch, commit, isPushed }) {
  const tip = await tipOf(folder, branch)
  // Somebody can have deleted it here. When it's pushed, what counts is there. Otherwise this was the result.
  if (!tip && !isPushed) {
    const main = await mainBranchOf(folder)
    if (!main || !(await contains(folder, `refs/heads/${main}`, commit))) throw new Problem(`The branch of ${title}, ${branch}, is gone, and its work isn't in ${main ?? 'another one'} either.`)
  }
  if (tip && tip !== commit) throw new Problem(`${branch} has new commits since the approval of ${title}, which was for ${short(commit)}. ${AGAIN}`)
}

async function refuseUnlessReady(folder, pullRequest, { title, commit, base, isDraftFine, onto, its = `The pull request of ${title}` }) {
  const { url, state, isDraft, headRefOid, baseRefName } = pullRequest
  if (state === 'CLOSED') throw new Problem(`${its} ${WAS_CLOSED}`)
  if (headRefOid !== commit) throw new Problem(`${its} has other commits than the one that was approved, ${short(commit)}. ${AGAIN}`)
  const { failed, pending } = await checksOf(folder, url)
  if (failed.length) throw new Problem(`${its} has checks that didn't pass: ${shortList(failed)}.`)
  if (pending.length) throw new Problem(`${its} has checks that aren't done: ${shortList(pending)}.`)
  // Somebody has decided the rest. What's in it is what was approved.
  if (state === 'MERGED') return
  // The user's own pull request can stay a draft, and can have a lot from before this task.
  if (isDraftFine) return
  if (isDraft) throw new Problem(`${its} is still a draft. Its lead marks it ready when everything is done.`)
  if (onto) await refuseUnlessOnTop(folder, onto, { title, commit, into: baseRefName, url })
  if ((await mergeBaseOf(folder, url, baseRefName, commit)) !== base) throw new Problem(`${its} is compared with something else since the approval, because the branch it goes into changed. ${AGAIN}`)
}

/** A task that was built on another one's branch has to be on top of it, as long as that one isn't merged. */
async function refuseUnlessOnTop(folder, onto, { title, commit, into, url }) {
  const remote = (await remotesOf(folder))[0]?.name
  const { trouble, target } = await lookAtParent(folder, { onto, commit, into, url, remote, mainBranch: await mainBranchOf(folder, remote) })
  if (trouble === 'behind') throw new Problem(`${onto.name} has new commits, and ${title}, which is built on it, doesn't have them. Ask its lead to bring them in and run the review again.`)
  if (trouble === 'elsewhere') throw new Problem(`The pull request of ${title} goes into ${into} now, and what it builds on is in ${target}. It has to go there.`)
  if (trouble === 'foreign') throw new Problem(`The pull request of ${title} goes into another repository than ${onto.name}, which it's built on. Ask its lead to open one there and run the review again.`)
  if (trouble) throw new Problem(`${onto.name}, which ${title} is built on, is gone, and it wasn't merged.`)
}

/** The remote that has the repository of this pull request, or null when none has it. Without a pull request it's the first one. */
export async function remoteOf(folder, url) {
  const remotes = await remotesOf(folder)
  if (!url) return remotes[0]?.name ?? null
  // Only when no address fits as it is, GitHub is asked if one of them is an old name.
  for (const isIt of [isAt, goesInto.bind(null, folder)]) for (const remote of remotes) if (await isIt(await addressOf(folder, remote), url)) return remote.name
  return null
}
