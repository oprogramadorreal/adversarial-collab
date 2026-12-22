// What the panel says about a run. It's told what Orca and Git know, and calls neither.
import { isDone } from './delivery.mjs'
import { AGENTS } from './orca.mjs'
import { branchesOf, commitsOf, pullRequestsOf } from './store.mjs'

/** Opening the chats takes seconds. After this long, whoever was opening them is gone. */
const STILL_OPENING_MS = 5 * 60_000

/** `chats` is Orca's list of open agents, and `tips` the newest commit of each approved branch. */
export function viewOf(run, { chats = [], tips = [], now = Date.now() } = {}) {
  const isStuck = run.status === 'starting' && now - run.createdAt > STILL_OPENING_MS
  const status = isStuck ? 'failed' : run.status
  const isOver = !['starting', 'running'].includes(status)
  const stateOf = ({ sessionId }) => (sessionId ? (chats.find((chat) => chat.orcaSessionId === sessionId)?.state ?? 'closed') : 'unopened')
  const lineFor = (member, role, whenWorking, whenDone) => {
    const [doing, tone] = {
      unopened: [status === 'starting' ? 'Opening' : "Didn't open", 'neutral'],
      working: [isOver ? 'Finishing up' : whenWorking, 'accent'],
      blocked: ['Needs you in its tab', 'danger'],
      waiting: ['Needs you in its tab', 'danger'],
      done: isOver ? ['Finished', 'neutral'] : whenDone,
      closed: isOver ? ['Finished', 'neutral'] : ['Its tab is closed', 'danger']
    }[stateOf(member)]
    return { name: AGENTS[member.agent], role, setup: member.setup ?? null, sessionId: member.sessionId, doing, tone }
  }

  return {
    id: run.id,
    title: run.title,
    isOver,
    notice: noticeFor(run, status, isStuck, tips),
    agents: [
      lineFor(run.lead, 'Lead', leadWork(run), ['Stopped. Look at its tab', 'warning']),
      ...run.reviewers.map((reviewer) =>
        lineFor(reviewer, reviewer.name, reviewerWork(run, reviewer), [hasVerdictToGive(run, reviewer) ? 'Gave its verdict' : 'Waiting for the lead', 'neutral'])
      )
    ],
    rounds: run.rounds.map((round) => roundLine(run, round)),
    pullRequests: linksOf(run),
    plan: approvedRound(run)?.plan ?? null,
    // What to put back in the form when it has to be started again.
    retry: status === 'failed' ? { task: run.task, reviewers: String(run.reviewers.length), goal: run.goal === 'branch' ? 'pr' : run.goal } : null
  }
}

/** The pull requests of the newest round. The run can know others, from repositories that are no longer in the review. */
function linksOf(run) {
  const commits = run.rounds.length ? commitsOf(run, run.rounds.at(-1)) : []
  return commits.flatMap(({ repo }) => {
    const url = pullRequestsOf(run)[repo]
    return url ? [{ url, label: repo ? `Open the pull request in ${repo}` : 'Open the pull request' }] : []
  })
}

/** The round that got the approval, if the run ended with one. */
export const approvedRound = (run) => (run.status === 'approved' ? run.rounds.findLast((round) => round.result === 'approved') : undefined)

const openRound = (run) => run.rounds.find((round) => !round.result)
const isAnswering = (run, letter) => run.asks.some(({ to }) => to[letter]?.sentAt && !isDone(to[letter]))

/** It has the open round's question. */
const hasVerdictToGive = (run, { letter }) => {
  const { sentAt, failed } = openRound(run)?.verdicts[letter] ?? {}
  return Boolean(sentAt && !failed)
}

function leadWork(run) {
  if (openRound(run)) return 'Waiting for the review'
  return run.reviewers.some(({ letter }) => isAnswering(run, letter)) ? 'Asking for opinions' : 'Working'
}

function reviewerWork(run, reviewer) {
  if (hasVerdictToGive(run, reviewer)) return 'Reviewing'
  if (isAnswering(run, reviewer.letter)) return 'Answering the lead'
  return run.asks.length || run.rounds.length ? 'Working' : 'Writing its own take'
}

function shortTarget(run, round) {
  const commits = commitsOf(run, round).map(({ repo, id }) => `${id.slice(0, 7)}${repo && ` in ${repo}`}`)
  return commits.length ? `commit${commits.length > 1 ? 's' : ''} ${commits.join(', ')}` : `plan version ${round.number}`
}

function roundLine(run, round) {
  const [result, tone] = {
    approved: ['approved', 'success'],
    blocked: ['blocked', 'danger'],
    outdated: ["doesn't count", 'warning'],
    'no-answer': ['no verdict', 'warning']
  }[round.result] ?? ['in review', 'accent']
  const each = run.reviewers.map(({ letter, name }) => {
    const verdict = { APPROVE: 'approved', BLOCK: 'blocked' }[round.verdicts[letter].verdict] ?? 'gave no verdict'
    return `${name} ${verdict}`
  })
  const parts = [shortTarget(run, round), round.moved, round.result && each.length > 1 && each.join(', ')]
  const detail = parts.filter(Boolean).map((part) => part.replace(/\.$/, '')).join('. ')
  return { title: `Round ${round.number}${round.result ? '' : ` of ${run.maxRounds}`}: ${result}`, detail: detail[0].toUpperCase() + detail.slice(1), tone }
}

function noticeFor(run, status, isStuck, tips) {
  if (status === 'failed') {
    const text = isStuck ? 'Orca closed while the chats were opening. Close any tab that did open, then try again.' : run.problem
    return { tone: 'danger', title: "It couldn't start", text }
  }
  if (status === 'needs-human') {
    return { tone: 'warning', title: `No agreement after ${run.rounds.length} rounds`, text: "The lead's tab has both sides. You decide." }
  }
  if (status !== 'approved') return null
  const round = approvedRound(run)
  const moved = commitsOf(run, round).filter(({ id }, index) => tips[index] && tips[index] !== id)
  if (moved.length) {
    const where = moved.map(({ repo }) => repo).filter(Boolean).join(', ')
    return {
      tone: 'warning',
      title: 'New commits since the approval',
      text: `${where && `They're in ${where}. `}The approval was for ${shortTarget(run, round)}. Ask the lead to run the review again.`
    }
  }
  const ending = { plan: '', 'current-branch': ` The work is on ${branchesOf(commitsOf(run, round))}.` }[run.goal] ?? ' Nothing was merged.'
  const by = run.reviewers.length === 2 ? 'both reviewers' : 'the reviewer'
  return { tone: 'success', title: 'Approved', text: `By ${by}, on ${shortTarget(run, round)}.${ending}` }
}
