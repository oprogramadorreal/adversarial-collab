// What the panel says about a run. It's told what Orca and Git know, and calls neither.
import { createHash } from 'node:crypto'
import { AGENTS } from './agents.mjs'
import { isDone } from './delivery.mjs'
import { kindOf } from './follow.mjs'
import { withoutVerdict } from './review.mjs'
import { branchesOf, commitsOf, pullRequestsOf, startedAt, stopsOf } from './store.mjs'
import { LONGEST_TEXT } from './fields.mjs'

/** Opening the chats takes seconds. After this long, whoever was opening them is gone. */
const STILL_OPENING_MS = 5 * 60_000
export const isStuck = (run, now = Date.now()) => run.status === 'starting' && now - startedAt(run) > STILL_OPENING_MS

/** Nobody knows if the lead got its task: Orca's answer to that got lost, or whoever was starting it is gone. */
export const mayStillWork = (run, now) => (run.status === 'failed' || isStuck(run, now)) && run.lead.step === 'sending'

/** `chats` is Orca's list of open agents, and `tips` the newest commit of each approved branch. */
export function viewOf(run, { chats = [], tips = [], now = Date.now() } = {}) {
  const isLost = isStuck(run, now)
  const stops = stopsOf(run)
  // Nothing counts as approved while the lead has to wait for the person.
  const status = isLost ? 'failed' : stops.length && run.status === 'approved' ? 'running' : run.status
  const isOver = !['starting', 'running'].includes(status)
  const isUnclear = mayStillWork(run, now)
  const stateOf = ({ sessionId, step }) => {
    if (!sessionId) return 'unopened'
    const state = chats.find((chat) => chat.orcaSessionId === sessionId)?.state ?? 'closed'
    // One that didn't get its task yet can't have stopped, but it can already need somebody.
    const hasNoTask = step === 'opening' || (step === 'sending' && status === 'starting')
    return hasNoTask && !['blocked', 'waiting'].includes(state) ? 'unopened' : state
  }
  const lineFor = (member, role, whenWorking, whenDone) => {
    const state = stateOf(member)
    const [doing, tone] = {
      unopened: [status === 'starting' ? 'Opening' : "Didn't open", 'neutral'],
      working: [isOver && !isUnclear ? 'Finishing up' : whenWorking, 'accent'],
      blocked: ['Needs you in its tab', 'danger'],
      waiting: ['Needs you in its tab', 'danger'],
      done: isOver ? ['Finished', 'neutral'] : whenDone,
      closed: isOver ? ['Finished', 'neutral'] : ['Its tab is closed', 'danger']
    }[state]
    return { state, line: { name: AGENTS[member.agent], role, setup: member.setup ?? null, doing, tone } }
  }
  const agents = [
    lineFor(run.lead, 'Lead', leadWork(run), ['Stopped. Look at its tab', 'warning']),
    ...run.reviewers.map((reviewer) =>
      lineFor(reviewer, reviewer.name, reviewerWork(run, reviewer), [hasVerdictToGive(run, reviewer) ? 'Gave its verdict' : 'Waiting for the lead', 'neutral'])
    )
  ]
  const isIdle = ({ state }) => isOver && ['done', 'closed'].includes(state)
  const ending = isUnclear ? UNCLEAR : endingOf(run, status, isLost, tips)

  return {
    id: run.id,
    title: run.title,
    startedAt: startedAt(run),
    state: inShort({ status, isUnclear, isPaused: stops.length > 0, agents, ending }),
    isOver,
    isApproved: ending?.tone === 'success',
    mayStillWork: isUnclear,
    notices: [...waitingForYou(agents, status, stops.length > 0), stoppedByYou(run, stops), ending, isOver && !isUnclear ? null : maybeUltracode(run)].filter(Boolean),
    stops: stops.map(({ mark }) => mark),
    chats: [run.lead, ...run.reviewers].map(({ sessionId }) => sessionId).filter(Boolean),
    // After the end, only those that still do something or need something get a row of their own.
    agents: agents.filter((agent) => !isIdle(agent) && !(isOver && agent.state === 'unopened')).map(({ line }) => line),
    finished: agents.filter(isIdle).map(({ line: { name, role, setup } }) => `${role} (${setup ? `${name}, ${setup}` : name})`).join(', '),
    // While they work, what each agent is doing says enough.
    rounds: isOver ? run.rounds.filter(({ result }) => result).map((round) => roundLine(run, round, status)).reverse() : [],
    pullRequests: linksOf(run),
    builtOn: parentsOf(run),
    queued: null,
    isFromQueue: Boolean(run.queue),
    plan: approvedRound({ ...run, status })?.plan ?? null,
    // What to put back in the form when it has to be started again.
    retry: status === 'failed' ? { task: run.task, lead: run.lead.agent, reviewers: run.reviewers.map(({ agent }) => agent), goal: run.goal === 'branch' ? 'pr' : run.goal } : null
  }
}

/** Whoever looks at a pull request that goes into another task's branch has to know that. */
function parentsOf({ start, before }) {
  const parents = start?.repos ? Object.entries(start.repos).map(([repo, at]) => ({ repo, onto: at?.onto })) : [{ repo: '', onto: start?.onto }]
  return parents.filter(({ onto }) => onto).map(({ repo, onto: { name, pullRequest } }) => ({
    text: `${repo && `In ${repo}: `}Built on ${name}, the branch of "${before.title}"${pullRequest ? ', so it depends on that pull request' : ''}.`,
    url: pullRequest ?? null
  }))
}

/** One or two words for a list of tasks. */
function inShort({ status, isUnclear, isPaused, agents, ending }) {
  const [lead] = agents
  const isIn = (...states) => agents.some(({ state }) => states.includes(state))
  const [text, tone] = isIn('blocked', 'waiting') ? ['Needs you', 'danger']
    : isPaused ? ['Paused', 'warning']
    : isUnclear ? ['Unclear', 'warning']
    : status === 'failed' ? ["Didn't start", 'danger']
    : status === 'starting' ? ['Opening', 'accent']
    : status === 'needs-human' ? ['No agreement', 'warning']
    : status === 'approved' ? (ending.tone !== 'success' ? ['New commits', 'warning'] : isIn('working') ? ['Finishing up', 'accent'] : ['Approved', 'success'])
    : lead.state === 'closed' ? ['Tab closed', 'danger']
    : lead.state === 'done' && !isIn('working') ? ['Stopped', 'warning']
    : ['Working', 'accent']
  return { text, tone }
}

/**
 * A task that waits in the queue. `previous` is the one before it, `again` why the user has to choose its start again,
 * `isNext` says that it's the first one, and `main` is the name of the default branch, if that's known.
 */
export function queuedViewOf(run, { previous, again, isNext, main }) {
  const { queue } = run
  const agentLine = ({ agent, setup }) => (setup ? `${AGENTS[agent]}, ${setup}` : AGENTS[agent])
  const before = previous ? `"${previous.title}"` : 'the task before'
  return {
    ...NOTHING_YET,
    id: run.id,
    title: run.title,
    startedAt: run.createdAt,
    state: isNext ? { text: 'Next', tone: 'accent' } : { text: 'Queued', tone: 'neutral' },
    queued: {
      before: shownBefore(previous),
      waiting: again || (isNext ? (queue.waiting ?? `Waits for ${before}.`) : `Waits for ${before}, which waits too.`),
      choices: [
        { label: 'It can start', value: whenInWords(queue, before) },
        { label: 'It starts from', value: fromInWords(queue, before, previous, main) },
        { label: 'It finishes with', value: endInWords(queue, run.goal, main) },
        { label: 'Lead', value: agentLine(run.lead) },
        ...run.reviewers.map((reviewer) => ({ label: reviewer.name, value: agentLine(reviewer) }))
      ]
    }
  }
}

/** Another one when somebody changes the text of a task, or what it finishes with. */
export const versionOf = ({ task, goal }) => createHash('sha256').update(`${kindOf(goal)}\n${task}`).digest('hex').slice(0, 16)

/** The task before another one, for the form. `branch` is only there when it's known already. */
export function shownBefore(run) {
  if (!run) return null
  const round = approvedRound(run)
  const branch = (round && commitsOf(run, round)[0]?.branch) ?? run.about?.branch ?? (run.goal === 'current-branch' ? run.start?.branch : null)
  return { id: run.id, version: versionOf(run), title: run.title, goal: run.goal, branch: branch ?? null }
}

const NOTHING_YET = {
  isOver: false, isApproved: false, mayStillWork: false, notices: [], stops: [], chats: [], agents: [], finished: '', rounds: [],
  pullRequests: [], builtOn: [], isFromQueue: true, plan: null, retry: null
}

const whenInWords = ({ when, merge, deleteBranch }, before) =>
  when === 'finished' ? `When ${before} is finished`
    : !merge ? `When somebody has merged the pull request of ${before}${deleteBranch ? ', and its branch is deleted' : ''}`
    : `When ${before} is finished and its pull request is merged for you${deleteBranch ? ', and its branch deleted' : ''}`

const fromInWords = ({ from }, before, previous, main) =>
  from === 'default' ? `The latest ${main ?? 'default branch'}` : previous?.goal === 'plan' ? `The branch that ${before} is about` : `The branch of ${before}`

const endInWords = ({ from }, goal, main) =>
  goal === 'plan' ? 'A plan only'
    : goal === 'current-branch' ? (from === 'default' ? `Commits on ${main ?? 'the default branch'} itself` : 'Commits on that branch')
    : from === 'default' ? 'A pull request' : 'A pull request into that branch'

/** What the panel needs to let a task go on while it shows something else. Null when nothing is stopped. */
export function pauseOf(run) {
  const stops = stopsOf(run)
  return stops.length ? { id: run.id, title: run.title, who: stoppedByYou(run, stops).title, stops: stops.map(({ mark }) => mark) } : null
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

/** What can't go on without the person. It comes before everything else, also when the run is over. */
function waitingForYou(agents, status, isPaused) {
  const thoseIn = (...states) => agents.filter(({ state }) => states.includes(state)).map(({ line: { role } }) => inText(role))
  const notices = []
  const asking = thoseIn('blocked', 'waiting')
  if (asking.length === 1) notices.push({ tone: 'danger', title: capital(`${asking[0]} needs you`), text: 'Answer in its chat tab.' })
  if (asking.length > 1) notices.push({ tone: 'danger', title: capital(`${inWords(asking)} need you`), text: 'Answer in their chat tabs.' })
  if (status !== 'running') return notices

  const closed = thoseIn('closed')
  if (closed.length === 1) notices.push({ tone: 'danger', title: capital(`${closed[0]}'s tab is closed`), text: 'The task may not go on without it.' })
  if (closed.length > 1) notices.push({ tone: 'danger', title: `The tabs of ${inWords(closed)} are closed`, text: 'The task may not go on without them.' })
  // While a reviewer still has something to do, a lead that ended its turn can be waiting for that.
  if (agents[0].state === 'done' && !isPaused && !thoseIn('working', 'blocked', 'waiting').length) {
    notices.push({ tone: 'warning', title: 'The lead stopped', text: 'Look at its chat tab to see why.' })
  }
  return notices
}

/** The lead waits until the person presses the button. */
function stoppedByYou({ reviewers }, stops) {
  const names = reviewers.filter(({ letter }) => stops.some((message) => message.letter === letter)).map(({ name }) => inText(name))
  if (!names.length) return null
  return { tone: 'warning', title: capital(`${inWords(names)} ${names.length > 1 ? 'were' : 'was'} stopped`), text: "The lead can't ask for another review until you let it go on." }
}

const UNCLEAR = {
  tone: 'warning',
  title: 'The lead may be working already',
  text: "Orca can't say if it got the task. Look at its tab before you start this again, so that two agents don't change the same files."
}

/** Claude Code before 2.1.284 has no way to turn it off for one chat. */
function maybeUltracode({ lead, reviewers }) {
  const unsure = [{ ...lead, name: 'Lead' }, ...reviewers].filter(({ notOff }) => notOff)
  if (!unsure.length) return null
  const text = `Only if your Claude Code settings turn it on for every chat. This Claude Code can't turn it off for one chat, so update it to be sure. ${unsure[0].notOff}`
  return { tone: 'warning', title: `Ultracode may be on for ${inWords(unsure.map(({ name }) => inText(name)))}`, text }
}

/** One reviewer alone is only called "Reviewer". */
const inText = (role) => (role.includes(' ') ? role : `the ${role.toLowerCase()}`)
const capital = (text) => text[0].toUpperCase() + text.slice(1)
const inWords = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0])

function shortTarget(run, round) {
  const commits = commitsOf(run, round).map(({ repo, id }) => `${id.slice(0, 7)}${repo && ` in ${repo}`}`)
  return commits.length ? `commit${commits.length > 1 ? 's' : ''} ${commits.join(', ')}` : `plan version ${round.number}`
}

/** A round that's over. Orca shows only one line of `summary`, also in a narrow sidebar, so what can be long is in `detail`. */
function roundLine(run, round, status) {
  const result = { approved: 'approved', blocked: 'blocked', outdated: "doesn't count", 'no-answer': 'no verdict' }[round.result]
  const each = run.reviewers.map(({ letter }) => `${letter} ${{ APPROVE: 'approved', BLOCK: 'blocked' }[round.verdicts[letter].verdict] ?? 'gave no verdict'}`)
  return {
    number: round.number,
    title: `Round ${round.number}: ${result}`,
    summary: each.length > 1 ? each.join(', ') : '',
    detail: [`${capital(shortTarget(run, round))}.`, round.moved].filter(Boolean).join(' '),
    startedAt: round.startedAt ?? null,
    // The person has to decide now, and this is what they need for it.
    isOpen: status === 'needs-human' && round === run.rounds.at(-1)
  }
}

/**
 * What each reviewer wrote in a round, as Markdown. After a reminder, the reasons are in the reply before it.
 * A verdict that didn't count stays in the text, so a person can see it.
 */
export function reviewsOf(run, number) {
  const { verdicts, target } = run.rounds.find((round) => round.number === number)
  return run.reviewers.map(({ letter, name }) => {
    const { mark, verdict = null, reasons, reply, failed } = verdicts[letter]
    const [said, tone] = { APPROVE: ['Approved', 'success'], BLOCK: ['Blocked', 'warning'] }[verdict] ?? ['No verdict', 'neutral']
    const text = [reasons, verdict ? withoutVerdict(reply, mark, target) : reply, failed].filter(Boolean).join('\n\n')
    const nothing = verdict ? 'It gave its verdict without a comment.' : 'It had not answered when this round ended.'
    const isLong = text.length > LONGEST_TEXT
    return { name, verdict: said, tone, text: isLong ? `${text.slice(0, LONGEST_TEXT)}…\n\n(The rest is in its chat tab.)` : text || nothing }
  })
}

/** How the run ended, or null while it goes on. */
function endingOf(run, status, isLost, tips) {
  if (status === 'failed') {
    const text = isLost ? 'Orca closed while the chats were opening. Close any tab that did open, then try again.' : run.problem
    return { tone: 'danger', title: "It couldn't start", text }
  }
  // Up to version 1.8, a run stopped after a few rounds without an approval.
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
  const ending = run.isMerged ? ' It was merged after that.' : ({ plan: '', 'current-branch': ` The work is on ${branchesOf(commitsOf(run, round))}.` }[run.goal] ?? ' Nothing was merged.')
  const by = run.reviewers.length === 2 ? 'both reviewers' : 'the reviewer'
  return { tone: 'success', title: 'Approved', text: `By ${by}, on ${shortTarget(run, round)}.${ending}` }
}
