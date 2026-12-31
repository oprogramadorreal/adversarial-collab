// `review`: asks every reviewer for a verdict on one exact commit or plan, and takes that verdict
// from the reviewer's own chat, never from the lead.
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { collect, deliver, isDone, label, noAnswer, pausedText, refuseIfStopped, stillWorking, WAIT_SECONDS } from './delivery.mjs'
import { changedRepos, commitToReview, remotesOf, reposIn } from './git.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { branchesOf, commitsOf, keepText, leadHasTask, loadRun, pullRequestsOf, shortId, stopsOf, updateRun } from './store.mjs'
import { readText, shortList } from './text.mjs'

/**
 * One round: all reviewers judge the same commit or plan. Calling it again picks up where the last
 * call stopped, and shows a finished round again instead of starting another. `repos` are the folders
 * to review when the workspace has several repositories.
 */
export async function review(id, { plan, repos, note = '', waitSeconds = WAIT_SECONDS, orca = realOrca } = {}) {
  const until = Date.now() + waitSeconds * 1000
  const target = await targetOf(loadRun(id), { plan, repos })
  const leftOut = await changedButLeftOut(loadRun(id), target)
  const send = (run, round, save) =>
    deliver(run, round.verdicts, (item) => (item.reminded ? reminderText(round, item) : requestText(run, round, item, target, leftOut)), save, orca)

  let round = await updateRun(id, async (run, save) => {
    leadHasTask(run)
    // One that isn't in this review keeps the link it had.
    run.pullRequests = { ...pullRequestsOf(run), ...target.pullRequests }
    let current = run.rounds.at(-1)
    // Leaving out the note on a repeated command still means the same review.
    const isSame = current && isAbout(run, current, target) && (!note || note === current.note)
    if (isSame && ['approved', 'blocked'].includes(current.result)) {
      if (current.result === 'blocked') run.status = 'running'
      return current
    }
    // An older approval isn't about what's here now, also when the new review can't start.
    if (!isSame && run.status === 'approved') {
      run.status = 'running'
      save()
    }
    if (!isSame || current.result) {
      await refuseIfStopped(run, lettersOf(run), save, orca)
      if (current && !current.result) Object.assign(current, { result: 'outdated', moved: 'A newer review replaced it.' })
      current = newRound(run, target, note)
      run.rounds.push(current)
      run.status = 'running'
      save()
    }
    await send(run, current, save)
    return current
  })
  if (round.result) return conclude(id, round, { plan, until, orca, isRepeat: true })

  const isAnswer = (text, { mark }) => verdictIn(text, mark, round.target) !== null
  for (;;) {
    const needs = await collect(id, (run) => sameRound(run, round).verdicts, { until, orca, isAnswer })
    round = await updateRun(id, async (run, save) => {
      const current = sameRound(run, round)
      // Another command may have finished it meanwhile.
      if (current.result) return current
      askUnclearOnesAgain(current)
      await send(run, current, save)
      return current
    })
    if (round.result) return conclude(id, round, { plan, until, orca })
    if (Object.values(round.verdicts).every(isDone)) break
    if (Date.now() >= until) return stillWorking(loadRun(id), round.verdicts, needs)
  }

  return conclude(id, round, { plan, until, orca })
}

/**
 * Settles a round when everybody has answered, and says how it ended. Every approval leaves through here, also
 * an older one: while a command waited, the user can have stopped a reviewer, or the work can have changed.
 */
async function conclude(id, round, { plan, until, orca, isRepeat }) {
  let changed = null
  let busy = []
  const run = await updateRun(id, async (saved, save) => {
    const current = sameRound(saved, round)
    const isNewest = current === saved.rounds.at(-1)
    if (current.result && (current.result !== 'approved' || !isNewest)) return saved
    if (!current.result) for (const item of Object.values(current.verdicts)) item.verdict = verdictOf(item, current)
    // The round stays open. Once the user lets them go on, the same command gives this approval. It also waits
    // for earlier messages: with none left, and no new ones while this has the lock, nobody can be stopped any more.
    busy = (current.result ?? resultOf(current)) === 'approved' ? await refuseIfStopped(saved, lettersOf(saved), save, orca) : []
    if (busy.length) return saved
    // Last, because everything before it can take a while.
    const { moved, pullRequests } = await lookAgain(id, current, plan)
    saved.pullRequests = { ...pullRequestsOf(saved), ...pullRequests }
    // What was approved stays approved, for when it comes back. It just isn't what's here now.
    if (current.result) changed = moved
    else Object.assign(current, { moved, result: resultOf(current, moved) })
    if (current.result === 'approved') {
      saved.status = changed ? 'running' : 'approved'
      current.approvedAt ??= Date.now()
    }
    return saved
  })
  if (busy.length) {
    if (Date.now() >= until) return `STILL WORKING. ${busy.map((letter) => label(run, letter)).join(' and ')} is still busy with an earlier message from you, so there's no result yet. Run the same command again to keep waiting. If its tab needs the user, tell them.`
    await sleep(1000)
    return conclude(id, round, { plan, until, orca, isRepeat })
  }
  const settled = sameRound(run, round)
  return roundText(run, changed ? { ...settled, result: 'outdated', moved: changed } : settled, { isRepeat: isRepeat && !changed })
}

const lettersOf = (run) => run.reviewers.map(({ letter }) => letter)
const sameRound = (run, { number }) => run.rounds.find((round) => round.number === number)

// ---- What is being judged ----------------------------------------------------------------------

async function targetOf(run, { plan, repos }) {
  if (run.goal !== 'plan') return targetIn(run, run.start.repos ? await chosenRepos(run, repos) : [''])
  if (!plan) throw new Problem('Name the plan file: review <run> <plan file>')
  const text = readText(plan)
  if (!text.trim()) throw new Problem('The plan file is empty.')
  return { id: fingerprint(text), text, commits: [], pullRequests: {} }
}

const fingerprint = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** What a repository was like when the task started. One that wasn't there is new, so everything in it is part of the work. */
function startOf(run, repo) {
  if (!repo) return run.start
  const start = run.start.repos[repo]
  if (start === null) throw new Problem(`In ${repo}: Git couldn't read this repository when the task started, so nobody knows what was already in it. Tell the user. A new task can work on it.`)
  if (start?.unclear) throw new Problem(`In ${repo}: ${start.unclear} Tell the user.`)
  return start ?? { head: null, changes: {} }
}

/** The commit in each of these repositories. `''` is the workspace itself. */
async function targetIn(run, repos) {
  const known = pullRequestsOf(run)
  const target = { commits: [], changes: [], pullRequests: {} }
  for (const repo of repos) {
    const workspace = join(run.workspace, repo)
    const start = startOf(run, repo)
    const hasRemote = (await remotesOf(workspace)).length > 0
    const goal = run.goal === 'pr' && repo && !hasRemote ? 'branch' : run.goal
    const { id, base, branch, changes, pullRequest } = await commitToReview({ workspace, goal, start, pullRequest: known[repo] }).catch((error) => {
      if (repo && error instanceof Problem) throw new Problem(`In ${repo}: ${error.message}`, error)
      throw error
    })
    target.commits.push({ repo, id, branch, base, isPushed: goal === 'pr' || (goal === 'current-branch' && hasRemote) })
    target.changes.push(...Object.keys(changes).map((path) => (repo ? `${repo}/${path}` : path)))
    target.pullRequests[repo] = pullRequest
  }
  const [first, ...others] = target.commits
  return { ...target, id: others.length ? fingerprint(JSON.stringify(target.commits)) : first.id }
}

/** The repositories that the lead named, as they're called in the folder and each one once. */
async function chosenRepos(run, names = []) {
  const usage = `review ${run.id} <repo folder>...`
  if (!names.length) {
    const changed = await changedRepos(run.workspace, run.start.repos)
    throw new Problem(`This folder has several repositories. Name every one you changed, in one command: ${usage}\n${changed.length ? `Different from when the task started: ${shortList(changed)}` : 'None of them has changed since the task started.'}`)
  }
  const all = await reposIn(run.workspace)
  const chosen = names.map((name) => {
    const found = all.find((repo) => relative(resolve(run.workspace, repo), resolve(run.workspace, name)) === '')
    if (!found) throw new Problem(`There's no repository "${name}" in ${run.workspace}. Name its folder as seen from there: ${usage}\nThere are: ${shortList(all)}`)
    return found
  })
  return [...new Set(chosen)].sort()
}

/** Something else that changed can be the user's own work, so it's no reason to refuse. But the reviewers should know. */
async function changedButLeftOut(run, { commits }) {
  if (run.goal === 'plan' || !run.start.repos) return []
  return (await changedRepos(run.workspace, run.start.repos)).filter((repo) => !commits.some((commit) => commit.repo === repo))
}

/** The same commit in another repository, on another branch, or compared with another base, is something else to review. */
const isAbout = (run, round, target) => round.target === target.id && JSON.stringify(commitsOf(run, round)) === JSON.stringify(target.commits)

/** A verdict only counts while what it judged is still what's there. */
async function lookAgain(id, round, plan) {
  const run = loadRun(id)
  try {
    const now = await targetOf(run, { plan, repos: commitsOf(run, round).map(({ repo }) => repo) })
    const what = round.plan ? 'plan' : round.target === now.id ? 'branch or its base' : 'latest commit'
    return { moved: isAbout(run, round, now) ? null : `The ${what} changed during the review.`, pullRequests: now.pullRequests }
  } catch (error) {
    // Failing to check isn't a change. Running the command again picks up from here.
    if (!(error instanceof Problem) || error.isTemporary) throw error
    return { moved: `Something changed during the review. ${error.message}`, pullRequests: {} }
  }
}

function newRound(run, target, note) {
  const number = run.rounds.length + 1
  const markFor = (letter) => `r${number}${run.reviewers.length > 1 ? letter.toLowerCase() : ''}-${shortId()}`
  return {
    number,
    note,
    target: target.id,
    startedAt: Date.now(),
    result: null,
    // The reviewers judge this text, and this text is what the user gets.
    ...(target.text ? { plan: target.text } : { commits: target.commits }),
    verdicts: Object.fromEntries(run.reviewers.map(({ letter }) => [letter, { mark: markFor(letter) }]))
  }
}

function requestText(run, round, { mark }, target, leftOut) {
  const lines = [`Review request, round ${round.number}`, '']
  if (target.text) {
    lines.push(`Fingerprint of this plan: ${target.id}`, '', '<plan>', target.text.trimEnd(), '</plan>')
  } else {
    if (target.commits.length > 1) lines.push(`${target.commits.length} repositories, reviewed together. Fingerprint of all of them: ${target.id}`, '')
    for (const { repo, id, branch, base } of target.commits) {
      const folder = join(run.workspace, repo).replaceAll('\\', '/')
      if (repo) lines.push(`Repository: ${folder}`)
      lines.push(`Commit: ${id}`, `Branch: ${branch}`, `Everything it changes${run.goal === 'current-branch' ? ' since the task started' : ''}: git ${repo ? `-C "${folder}" ` : ''}diff ${base} ${id}`)
      const { onto } = startOf(run, repo)
      if (onto) lines.push(`On top of: ${onto.name}${onto.pullRequest ? `, from ${onto.pullRequest}` : ''}`)
      if (repo) lines.push('')
    }
    if (target.changes.length) lines.push(`Not part of it, the user's own uncommitted files from before: ${shortList(target.changes)}`)
    if (leftOut.length) lines.push(`Also different from when the task started, but not in this review: ${shortList(leftOut)}. That can be the user's own work. If the lead did it, it has to be in the review.`)
  }
  if (round.note) lines.push('', 'From the lead:', round.note.trim())
  if (round.number > 1) lines.push('', 'For each of your earlier blocking points, say whether it is resolved or still open.')
  lines.push('', 'Try to break it before you agree. No round is the last one, so block it as often as you have to, and approve it only when nothing blocking is left. End your reply with exactly one of these lines:')
  return [...lines, ...verdictLines(mark, target.id)].join('\n')
}

// ---- Verdicts ----------------------------------------------------------------------------------

const verdictLines = (mark, target) => [`VERDICT: APPROVE ${mark} ${target}`, `VERDICT: BLOCK ${mark} ${target}`]

/** Agents like to decorate a line, but `>` makes it a quotation, and a word in any language can take it back. */
const VERDICT = /^[^\p{L}\p{N}>]*VERDICT:[^\p{L}\p{N}]*(APPROVE|BLOCK)[^\p{L}\p{N}]+([a-z0-9-]+)[^\p{L}\p{N}]+([0-9a-f]+)[^\p{L}\p{N}]*$/iu

/** The verdict in a line, or null if it isn't for this round and this exact target. */
function verdictInLine(line, mark, target) {
  const [, kind, code, id] = line.match(VERDICT) ?? []
  return code?.toLowerCase() === mark && id.toLowerCase() === target ? kind.toUpperCase() : null
}

/**
 * The verdict in a reply, or null when it isn't clear. It has to be the last line, carry this round's
 * code and name this exact target. The other verdict anywhere above it isn't clear either.
 */
export function verdictIn(reply, mark, target) {
  const lines = (reply ?? '').split('\n').filter((line) => /[\p{L}\p{N}]/u.test(line))
  const verdicts = lines.map((line) => verdictInLine(line, mark, target))
  const last = verdicts.at(-1) ?? null
  return verdicts.every((verdict) => !verdict || verdict === last) ? last : null
}

/** A reply with a clear verdict, without the line for it. */
export const withoutVerdict = (reply, mark, target) =>
  reply
    .split('\n')
    .filter((line) => !verdictInLine(line, mark, target))
    .join('\n')
    // It can have been alone in a code block.
    .replace(/^```\w*\n\s*```$/gm, '')
    .trim()

/** The reviewer's last word, in a turn that was only about this request and ended well. */
const verdictOf = (item, { target }) => (item.isSure ? verdictIn(item.reply, item.mark, target) : null)

/** An answer without a certain verdict gets one more chance, under a new code. */
function askUnclearOnesAgain({ verdicts, target }) {
  for (const [letter, item] of Object.entries(verdicts)) {
    if (!item.reply || item.cut || item.reminded || verdictOf(item, { target })) continue
    verdicts[letter] = { mark: item.mark.replace(/-.*/, `-${shortId()}`), reminded: true, reasons: item.reply }
  }
}

const reminderText = ({ target }, { mark }) =>
  `I can't be sure of your verdict from your last reply. Answer again: your blocking points, if you have any, and then exactly one of these lines at the end:\n${verdictLines(mark, target).join('\n')}`

function resultOf({ verdicts }, moved) {
  const kinds = Object.values(verdicts).map((item) => item.verdict)
  if (moved) return 'outdated'
  if (kinds.includes('BLOCK')) return 'blocked'
  return kinds.every((kind) => kind === 'APPROVE') ? 'approved' : 'no-answer'
}

// ---- Words for the lead ------------------------------------------------------------------------

function roundText(run, round, { isRepeat = false } = {}) {
  const what = `${nameOf(run, round)} (round ${round.number})`
  // Another command can have started a newer one while this one waited.
  if (round.number < run.rounds.length) return `OUTDATED: ${what}. A newer review replaced it.\n\n${AGAIN}`
  const headline = {
    approved: `APPROVED: ${what}`,
    blocked: `BLOCKED: ${what}`,
    'no-answer': `NO VERDICT: ${what}. That is not an approval.`,
    outdated: `OUTDATED: ${what}. ${round.moved}`
  }[round.result]
  const stopped = round.result === 'approved' ? [] : [...new Set(stopsOf(run).map(({ letter }) => letter))]
  const parts = [
    headline,
    round.result === 'approved' && OWN_DOUBTS,
    isRepeat && 'Nothing has changed since this verdict, so this is the same one.',
    ...Object.entries(round.verdicts).map(([letter, { verdict, reasons, reply, failed }]) => {
      // After a reminder the verdict can come alone. The reasons are in the reply before it.
      const said = [reasons, reply, failed && noAnswer(failed)].filter(Boolean).join('\n\n')
      return `── ${label(run, letter)}: ${verdict ?? 'no verdict'} ──\n${said}`
    }),
    ...(stopped.length ? [pausedText(run, stopped)] : [missingStep(run, round), nextStep(run, round)])
  ]
  return parts.filter(Boolean).join('\n\n')
}

const OWN_DOUBTS = "If you know of a problem in it yourself, it isn't ready: fix it and run review again."
const AGAIN = 'Next: run review again on what you have now.'

function nameOf(run, round) {
  const commits = commitsOf(run, round).map(({ repo, id }) => (repo ? `${id} in ${repo}` : id))
  return commits.length ? `commit${commits.length > 1 ? 's' : ''} ${commits.join(', ')}` : `plan ${round.target}`
}

/** Without a limit on rounds, the lead would ask a reviewer that's gone for ever, also behind the block of the other one. */
function missingStep(run, { result, verdicts }) {
  const missing = Object.keys(verdicts).filter((letter) => !verdicts[letter].verdict)
  if (!missing.length || !['blocked', 'no-answer'].includes(result)) return ''
  return `First: ${missing.map((letter) => label(run, letter)).join(' and ')} gave no verdict, and nobody can approve in its place. Look at its tab. If it can't go on, stop and tell the user.`
}

function nextStep(run, round) {
  if (round.result === 'blocked') {
    const fix = run.goal === 'plan' ? 'change the plan' : 'commit a fix'
    return `Next: for each blocking point, ${fix} or answer it with evidence (--note <file>). Then run review again. Keep going like this on your own until it's approved, however many rounds it takes. Only ask the user about something that only they can decide or do.`
  }
  if (round.result === 'outdated') return AGAIN
  if (round.result === 'no-answer') return 'Next: if every reviewer can go on, run review again.'
  // Written now, so it's what was approved even if somebody edited the file.
  if (run.goal === 'plan') return `Next: show the user this approved text word for word: ${keepText(run.id, `plan-${round.number}.md`, round.plan)}`
  const commits = commitsOf(run, round)
  if (run.goal === 'current-branch') return nextOnThisBranch(commits, pullRequestsOf(run))
  const [pushed, ...others] = commits.filter(({ isPushed }) => isPushed)
  if (!pushed) return `Next: tell the user ${commits.length > 1 ? "the branches are ready. Don't merge them." : "the branch is ready. Don't merge it."}`
  if (others.length) return "Next: for each PR, confirm that its latest commit is still the one above and that the checks pass. Then mark it ready. Don't merge any of them."
  return `Next: confirm that the PR's latest commit is still ${pushed.id} and that the checks pass. Then mark the PR ready. Don't merge it.`
}

/** The branch is the result. A pull request that it already had stays as the user left it. */
function nextOnThisBranch(commits, pullRequests) {
  const tell = `tell the user that the work is on ${branchesOf(commits)}.`
  const [first, ...others] = commits.filter(({ repo }) => pullRequests[repo])
  if (!first) return `Next: ${tell} Don't open a PR.`
  if (!others.length) return `Next: confirm that the latest commit of ${pullRequests[first.repo]} is still ${first.id} and that the checks pass. Then ${tell} Leave the PR as a draft or ready, as it is, and don't merge it.`
  const links = [first, ...others].map(({ repo }) => pullRequests[repo]).join(', ')
  return `Next: for each PR (${links}), confirm that its latest commit is still the one above and that the checks pass. Then ${tell} Leave the PRs as drafts or ready, as they are, and don't merge them.`
}
