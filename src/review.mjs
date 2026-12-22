// `review`: asks every reviewer for a verdict on one exact commit or plan, and takes that verdict
// from the reviewer's own chat, never from the lead.
import { createHash } from 'node:crypto'
import { collect, deliver, isWaiting, label, noAnswer, stillWorking, WAIT_SECONDS } from './delivery.mjs'
import { commitToReview, pullRequestOf } from './git.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { keepText, loadRun, shortId, updateRun } from './store.mjs'
import { readText, shortList } from './text.mjs'

/**
 * One round: all reviewers judge the same commit or plan. Calling it again picks up where the last
 * call stopped, and shows a finished round again instead of starting another.
 */
export async function review(id, { plan, note = '', extraRounds = 0, waitSeconds = WAIT_SECONDS, orca = realOrca } = {}) {
  const until = Date.now() + waitSeconds * 1000
  const target = await targetOf(loadRun(id), plan)

  let round = await updateRun(id, async (run, save) => {
    let current = run.rounds.at(-1)
    // Leaving out the note on a repeated command still means the same review.
    const isSame = current && isAbout(current, target) && (!note || note === current.note)
    if (isSame && ['approved', 'blocked'].includes(current.result)) return current
    if (current && !current.result && !isSame) Object.assign(current, { result: 'outdated', moved: 'A newer review replaced it.' })
    if (!current || current.result) {
      if (run.rounds.length >= run.maxRounds) {
        if (!extraRounds) throw new Problem(`NEEDS HUMAN: all ${run.maxRounds} rounds are used.\n${whenOver(run)}`)
        run.maxRounds = run.rounds.length + extraRounds
      }
      current = newRound(run, target, note)
      run.rounds.push(current)
      run.status = 'running'
      save()
    }
    await deliver(run, current.verdicts, ({ mark }) => requestText(run, current, mark, target), save, orca)
    return current
  })
  if (round.result) return roundText(loadRun(id), round, { isRepeat: true })

  const isAnswer = (text, { mark }) => verdictIn(text, mark, round.target) !== null
  const wait = (items) => collect(loadRun(id), items, { until, orca, isAnswer })
  const verdictOf = ({ reply, isSure }, { mark }) => (isSure ? verdictIn(reply, mark, round.target) : null)
  let answers = await wait(round.verdicts)
  const unclear = Object.keys(answers).filter((letter) => {
    const { reply, cut } = answers[letter]
    const item = round.verdicts[letter]
    return reply && !cut && !item.reminded && !verdictOf(answers[letter], item)
  })
  if (unclear.length) {
    round = await askForVerdictAgain(id, round, answers, unclear, orca)
    if (round.result) return roundText(loadRun(id), round)
    answers = { ...answers, ...(await wait(Object.fromEntries(unclear.map((letter) => [letter, round.verdicts[letter]])))) }
  }
  if (isWaiting(answers)) return stillWorking(loadRun(id), answers)

  const moved = await whatMoved(id, round, plan)
  const { goal, workspace } = loadRun(id)
  const pullRequest = goal === 'pr' ? await pullRequestOf(workspace, target.branch, target.id) : null
  const run = await updateRun(id, (saved) => {
    const mine = sameRound(saved, round)
    // Another command may have finished this round meanwhile, or asked for a verdict again.
    const isOld = Object.entries(answers).some(([letter, { mark }]) => mark !== mine.verdicts[letter].mark)
    if (mine.result || isOld) return saved
    for (const [letter, item] of Object.entries(mine.verdicts)) {
      const answer = answers[letter]
      item.verdict = verdictOf(answer, item)
      // After a reminder the verdict can come alone. The reasons are in the reply before it.
      item.reply = [item.reasons, answer.reply].filter(Boolean).join('\n\n') || null
      item.failed = answer.failed ?? null
    }
    mine.moved = moved
    mine.result = resultOf(mine)
    if (pullRequest) saved.pullRequest = pullRequest
    if (mine.result === 'approved') saved.status = 'approved'
    else if (saved.rounds.length >= saved.maxRounds) saved.status = 'needs-human'
    return saved
  })
  const saved = sameRound(run, round)
  if (saved.result) return roundText(run, saved)
  // Pick up from where the other command is.
  return review(id, { plan, note, extraRounds, waitSeconds: (until - Date.now()) / 1000, orca })
}

const sameRound = (run, { number }) => run.rounds.find((round) => round.number === number)

// ---- What is being judged ----------------------------------------------------------------------

async function targetOf(run, plan) {
  if (run.goal !== 'plan') return commitToReview(run)
  if (!plan) throw new Problem('Name the plan file: review <run> <plan file>')
  const text = readText(plan)
  if (!text.trim()) throw new Problem('The plan file is empty.')
  return { id: createHash('sha256').update(text).digest('hex').slice(0, 16), text }
}

/** The same commit on another branch, or compared with another base, is something else to review. */
const isAbout = (round, target) => round.target === target.id && round.branch === target.branch && round.base === target.base

/** A verdict only counts while what it judged is still what's there. */
async function whatMoved(id, round, plan) {
  try {
    const now = await targetOf(loadRun(id), plan)
    if (isAbout(round, now)) return null
    const what = round.plan ? 'plan' : round.target === now.id ? 'branch or its base' : 'latest commit'
    return `The ${what} changed during the review.`
  } catch (error) {
    // Failing to check isn't a change. Running the command again picks up from here.
    if (!(error instanceof Problem) || error.isTemporary) throw error
    return `Something changed during the review. ${error.message}`
  }
}

function newRound(run, target, note) {
  const number = run.rounds.length + 1
  const markFor = (letter) => `r${number}${run.reviewers.length > 1 ? letter.toLowerCase() : ''}-${shortId()}`
  return {
    number,
    note,
    target: target.id,
    ...(target.branch && { branch: target.branch, base: target.base }),
    startedAt: Date.now(),
    result: null,
    // The reviewers judge this text, and this text is what the user gets.
    ...(target.text && { plan: target.text }),
    verdicts: Object.fromEntries(run.reviewers.map(({ letter }) => [letter, { mark: markFor(letter) }]))
  }
}

function requestText(run, round, mark, target) {
  const lines = [`Review request ${mark}, round ${round.number} of ${run.maxRounds}`, '']
  if (target.text) {
    lines.push(`Fingerprint of this plan: ${target.id}`, '', '<plan>', target.text.trim(), '</plan>')
  } else {
    lines.push(`Commit: ${target.id}`, `Branch: ${target.branch}`, `Everything it changes: git diff ${target.base} ${target.id}`)
    const theirs = Object.keys(target.changes)
    if (theirs.length) lines.push(`Not part of it, the user's own uncommitted files from before: ${shortList(theirs)}`)
  }
  if (round.note) lines.push('', 'From the lead:', round.note.trim())
  if (round.number > 1) lines.push('', 'For each of your earlier blocking points, say whether it is resolved or still open.')
  lines.push('', 'Try to break it before you agree. End your reply with exactly one of these lines:')
  return [...lines, ...verdictLines(mark, target.id)].join('\n')
}

// ---- Verdicts ----------------------------------------------------------------------------------

const verdictLines = (mark, target) => [`VERDICT: APPROVE ${mark} ${target}`, `VERDICT: BLOCK ${mark} ${target}`]

const VERDICT = /^[\W_]*VERDICT:[\W_]*(APPROVE|BLOCK)[\W_]+([a-z0-9-]+)[\W_]+([0-9a-f]+)[\W_]*$/i

/**
 * The verdict in a reply, or null when it isn't clear. It has to be the last line, carry this round's
 * code and name this exact target. The other verdict anywhere above it isn't clear either.
 */
export function verdictIn(reply, mark, target) {
  const lines = (reply ?? '').split('\n').filter((line) => /[a-z0-9]/i.test(line))
  const verdicts = lines.map((line) => {
    const [, kind, code, id] = line.match(VERDICT) ?? []
    return code?.toLowerCase() === mark && id.toLowerCase() === target ? kind.toUpperCase() : null
  })
  const last = verdicts.at(-1) ?? null
  return verdicts.every((verdict) => !verdict || verdict === last) ? last : null
}

/** A finished answer without a clear verdict gets one more chance, under a new code. */
function askForVerdictAgain(id, round, answers, letters, orca) {
  return updateRun(id, async (run, save) => {
    const mine = sameRound(run, round)
    if (mine.result) return mine
    for (const letter of letters) {
      const { mark } = mine.verdicts[letter]
      // Another command already asked again.
      if (mark !== answers[letter].mark) continue
      mine.verdicts[letter] = { mark: mark.replace(/-.*/, `-${shortId()}`), reminded: true, reasons: answers[letter].reply }
    }
    save()
    const text = ({ mark }) =>
      `I can't be sure of your verdict from your last reply. Answer again: your blocking points, if you have any, and then exactly one of these lines at the end:\n${verdictLines(mark, mine.target).join('\n')}`
    await deliver(run, mine.verdicts, text, save, orca)
    return mine
  })
}

function resultOf(round) {
  const verdicts = Object.values(round.verdicts).map((item) => item.verdict)
  if (round.moved) return 'outdated'
  if (verdicts.includes('BLOCK')) return 'blocked'
  return verdicts.every((verdict) => verdict === 'APPROVE') ? 'approved' : 'no-answer'
}

// ---- Words for the lead ------------------------------------------------------------------------

function roundText(run, round, { isRepeat = false } = {}) {
  const what = `${run.goal === 'plan' ? 'plan' : 'commit'} ${round.target} (round ${round.number} of ${run.maxRounds})`
  const headline = {
    approved: `APPROVED: ${what}`,
    blocked: `BLOCKED: ${what}`,
    'no-answer': `NO VERDICT: ${what}. That is not an approval.`,
    outdated: `OUTDATED: ${what}. ${round.moved}`
  }[round.result]
  const isOver = round.result !== 'approved' && run.rounds.length >= run.maxRounds
  const parts = [
    isOver && `NEEDS HUMAN: no agreement after ${run.rounds.length} rounds.`,
    headline,
    isRepeat && 'Nothing has changed since this verdict, so this is the same one.',
    ...Object.entries(round.verdicts).map(
      ([letter, item]) => `── ${label(run, letter)}: ${item.verdict ?? 'no verdict'} ──\n${item.reply ?? noAnswer(item.failed)}`
    ),
    isOver ? whenOver(run) : nextStep(run, round)
  ]
  return parts.filter(Boolean).join('\n\n')
}

function nextStep(run, round) {
  if (round.result === 'blocked') {
    const fix = run.goal === 'plan' ? 'change the plan' : 'commit a fix'
    return `Next: for each blocking point, ${fix} or answer it with evidence (--note <file>). Then run review again.`
  }
  if (round.result === 'outdated') return 'Next: run review again on what you have now.'
  if (round.result === 'no-answer') return 'Next: look at the tab of the reviewer that gave no verdict, or tell the user. Then run review again.'
  // Written now, so it's what was approved even if somebody edited the file.
  if (run.goal === 'plan') return `Next: show the user this approved text word for word: ${keepText(run.id, `plan-${round.number}.md`, round.plan)}`
  if (run.goal === 'branch') return "Next: tell the user the branch is ready. Don't merge it."
  return `Next: confirm that the PR's latest commit is still ${round.target} and that the checks pass. Then mark the PR ready. Don't merge it.`
}

const whenOver = (run) =>
  `Stop here and tell the user what each side says.${run.goal === 'pr' ? ' Leave the PR as a draft.' : ''} Only if the user asks for more rounds, run review again with --extra-rounds 2.`
