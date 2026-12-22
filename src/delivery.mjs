// Carries messages to the reviewers' chats and brings their answers back.
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENTS } from './orca.mjs'
import { Problem } from './problem.mjs'
import { keepText } from './store.mjs'
import { fitsInACommand } from './text.mjs'

/** Agents' shells stop a command after about 10 minutes, so one command waits a bit less. */
export const WAIT_SECONDS = 540
/** After this long without an answer, more waiting won't help. */
const ANSWER_WITHIN_MINUTES = 60

/**
 * Sends each reviewer in `items` its message, unless it already has it. It saves before and after
 * every send, so repeating a command that died doesn't repeat what already arrived.
 */
export async function deliver(run, items, textFor, save, orca) {
  for (const [letter, item] of Object.entries(items)) {
    if (item.requestId || item.arrived) continue
    const { sessionId, name } = reviewerOf(run, letter)
    if (!sessionId) throw new Problem(`${name} isn't open. ${run.problem ?? 'Try again in a moment.'}`)
    // A date without a request: the last command died while sending. The chat knows if it got there.
    if (item.sentAt && (await turnOf(sessionId, item, orca)).asked) {
      item.arrived = true
    } else {
      item.sentAt = Date.now()
      save()
      item.requestId = await orca.send(sessionId, asMessage(run.id, item.mark, textFor(item)))
    }
    save()
  }
}

function asMessage(id, mark, text) {
  if (fitsInACommand(text)) return text
  const file = keepText(id, `message-${mark}.md`, text)
  return `${text.split('\n', 1)[0]}\n\nThe whole message is long, so it's in a file. Read all of it, then answer here:\n${file}`
}

/**
 * Waits for every answer at once, until `until`. Each one is { reply }, { failed } or { waiting }.
 * A reply that `isAnswer` recognizes wins over anything said after it.
 */
export async function collect(run, items, { until, orca, isAnswer }) {
  const answers = await Promise.all(
    Object.entries(items).map(async ([letter, item]) => {
      if (item.reply) return [letter, { reply: item.reply, earlier: item.earlier }]
      const deadline = item.sentAt + ANSWER_WITHIN_MINUTES * 60_000
      const answer = await answerTo(reviewerOf(run, letter).sessionId, item, Math.min(until, deadline), orca, isAnswer)
      const isLate = answer.waiting && Date.now() >= deadline
      return [letter, isLate ? { failed: `It didn't finish within ${ANSWER_WITHIN_MINUTES} minutes.` } : answer]
    })
  )
  return Object.fromEntries(answers)
}

async function answerTo(sessionId, item, until, orca, isAnswer) {
  let needsUser = null
  let quietChecks = 0
  let emptyChecks = 0
  do {
    try {
      const turn = item.requestId ? await turnOfRequest(item.requestId, until, orca) : {}
      if (turn.failed) return turn
      needsUser = turn.needsUser ?? null
      if (!turn.isRunning) {
        const { reply, earlier, state } = await turnOf(sessionId, item, orca, isAnswer)
        quietChecks = state === 'working' ? 0 : quietChecks + 1
        // When Orca can't say that the turn ended, the chat has to say it's done or stay quiet for a while.
        const isOver = turn.hasEnded || state === 'done' || quietChecks >= 5
        if (isOver && reply) {
          return { reply: turn.cut ? `${reply}\n\n[Its turn ended early: ${turn.cut}.]` : reply, earlier, cut: turn.cut }
        }
        if (isOver && ++emptyChecks >= 3) return { failed: `Its turn ended without a reply${turn.cut ? ` (${turn.cut})` : ''}.` }
      }
    } catch (error) {
      if (!orca.isTemporary(error)) throw error
    }
    await sleep(Math.max(0, Math.min(1000, until - Date.now())))
  } while (Date.now() < until)
  return { waiting: true, needsUser }
}

const LOST = {
  fenced: 'Its chat was cleared, so it no longer has the message.',
  refused: 'Its chat refused the message.',
  removed: 'The message was deleted from its tab before it got to it.',
  session_gone: 'Its chat is gone.'
}

/** What Orca knows about the turn that took a message. Nothing at all means it can't tell. */
async function turnOfRequest(requestId, until, orca) {
  const seconds = Math.min(30, Math.max(1, Math.ceil((until - Date.now()) / 1000)))
  const { status, outcome, reason, message, blockedOn } = await orca.wait(requestId, seconds)
  if (status === 'timed_out') return { isRunning: true, needsUser: blockedOn }
  if (status === 'done') return { hasEnded: true, cut: outcome === 'success' ? null : outcome }
  const failed = message ?? LOST[status] ?? LOST[reason]
  return failed ? { failed } : {}
}

/** What a chat said after the message with this mark. */
async function turnOf(sessionId, item, orca, isAnswer = () => false) {
  const { entries, state, limited } = await orca.read(sessionId)
  const isReply = (entry) => entry.role === 'assistant' && Boolean(entry.text?.trim())
  const repliesIn = (some) => some.filter(isReply).map((entry) => entry.text.trim())
  const at = entries.findIndex((entry) => entry.role === 'user' && entry.text?.includes(item.mark))
  // A long turn pushes its own question off the page, and then the page starts inside that turn.
  // But if this is the whole chat, the message never got here.
  if (at < 0 && !limited) return { asked: false, state }

  const after = entries.slice(at + 1)
  const firstReply = after.findIndex(isReply)
  const next = after.findIndex((entry, index) => index > firstReply && entry.role === 'user')
  return {
    asked: at >= 0,
    reply: repliesIn(after).findLast((text) => isAnswer(text, item)) ?? repliesIn(next < 0 ? after : after.slice(0, next)).at(-1),
    earlier: at < 0 ? undefined : repliesIn(entries.slice(0, at)).at(-1),
    state
  }
}

// ---- Words for the lead ------------------------------------------------------------------------

const reviewerOf = (run, letter) => run.reviewers.find((reviewer) => reviewer.letter === letter)

export function label(run, letter) {
  const { name, agent } = reviewerOf(run, letter)
  return `${name} (${AGENTS[agent]})`
}

export const noAnswer = (failed) => ['No answer.', failed, 'Silence is not agreement.'].filter(Boolean).join(' ')

export const isWaiting = (answers) => Object.values(answers).some((answer) => answer.waiting)

export function stillWorking(run, answers) {
  const lines = Object.entries(answers).map(([letter, { waiting, needsUser }]) => {
    if (!waiting) return `- ${label(run, letter)} has answered. You'll get it with the rest.`
    if (needsUser === 'permission') return `- ${label(run, letter)} is waiting for the user to approve something in its tab. Tell them.`
    if (needsUser) return `- ${label(run, letter)} is waiting for the user to answer a question in its tab. Tell them.`
    return `- ${label(run, letter)} hasn't finished yet.`
  })
  return ['STILL WORKING. Run the same command again to keep waiting.', ...lines].join('\n')
}
