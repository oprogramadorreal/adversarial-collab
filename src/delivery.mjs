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

/** A message is done when it has its reply, or the reason why there won't be one. */
export const isDone = (item) => Boolean(item.reply || item.failed)

/**
 * Sends each reviewer in `items` its message, unless it already has it. It saves before and after
 * every send, so repeating a command that died doesn't repeat what already arrived.
 */
export async function deliver(run, items, textFor, save, orca) {
  for (const [letter, item] of Object.entries(items)) {
    if (item.requestId || item.arrived || isDone(item)) continue
    const { sessionId, name } = reviewerOf(run, letter)
    if (!sessionId) throw new Problem(`${name} isn't open. ${run.problem ?? 'Try again in a moment.'}`)
    // A date without a request: the last command died while sending. The chat knows if it got there,
    // unless it has gone on for too long since.
    const { asked } = item.sentAt ? await turnOf(sessionId, item, orca) : { asked: false }
    if (asked) {
      item.arrived = true
    } else if (asked === undefined) {
      item.failed = "I can't tell if it got the message: the last command stopped while sending it."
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
 * Waits for every answer at once, until `until`. Each one is { reply }, { failed } or { waiting }, with
 * the mark of the message it's for. `isAnswer` recognizes the answer in a turn that says more than that.
 */
export async function collect(run, items, options) {
  const answers = Object.entries(items).map(async ([letter, item]) => {
    const answer = isDone(item) ? item : await answerTo(reviewerOf(run, letter).sessionId, item, options)
    return [letter, { ...answer, mark: item.mark }]
  })
  return Object.fromEntries(await Promise.all(answers))
}

/** Puts each answer next to its message, unless another command has got further meanwhile. */
export function keepAnswers(items, answers) {
  for (const [letter, { mark, waiting, needsUser, ...answer }] of Object.entries(answers)) {
    const item = items[letter]
    if (!waiting && item.mark === mark && !isDone(item)) Object.assign(item, answer)
  }
}

async function answerTo(sessionId, item, { until, orca, isAnswer = () => false }) {
  const deadline = item.sentAt + ANSWER_WITHIN_MINUTES * 60_000
  const end = Math.min(until, deadline)
  let needsUser = null
  let sawItRunning = false
  let quietChecks = 0
  let emptyChecks = 0
  do {
    try {
      const turn = item.requestId ? await turnOfRequest(item.requestId, end, orca) : {}
      if (turn.failed) return { failed: turn.failed }
      needsUser = turn.needsUser ?? null
      if (turn.isRunning) {
        sawItRunning = true
      } else {
        const { asked, reply, earlier, state } = await turnOf(sessionId, item, orca, isAnswer)
        quietChecks = state === 'working' ? 0 : quietChecks + 1
        // When Orca can't say that the turn ended, the chat has to say it's done or stay quiet for a while.
        const isOver = turn.hasEnded || state === 'done' || quietChecks >= 5
        if (isOver && reply) {
          // The question of a very long turn is out of sight. Then the reply is only certain to be
          // from that turn when this command just saw it end.
          const isFromThatTurn = asked || sawItRunning
          const notes = [
            turn.cut && `[Its turn ended early: ${turn.cut}.]`,
            !isFromThatTurn && "[Your message is too far back in its chat to read, so check that this answers it.]"
          ].filter(Boolean)
          return { reply: [reply, ...notes].join('\n\n'), earlier, cut: turn.cut, isSure: isFromThatTurn && turn.isSure }
        }
        if (isOver && ++emptyChecks >= 3) return { failed: `Its turn ended without a reply${turn.cut ? ` (${turn.cut})` : ''}.` }
      }
    } catch (error) {
      if (!orca.isTemporary(error)) throw error
      // Anything can have happened in the meantime.
      sawItRunning = false
    }
    await sleep(Math.max(0, Math.min(1000, end - Date.now())))
  } while (Date.now() < end)
  return Date.now() < deadline ? { waiting: true, needsUser } : { failed: `It didn't finish within ${ANSWER_WITHIN_MINUTES} minutes.` }
}

const LOST = {
  fenced: 'Its chat was cleared, so it no longer has the message.',
  refused: 'Its chat refused the message.',
  removed: 'The message was deleted from its tab before it got to it.',
  session_gone: 'Its chat is gone.'
}

/**
 * What Orca knows about the turn that took a message. Nothing at all means it can't tell. `isSure`
 * means it was only about this message, and ended well.
 */
async function turnOfRequest(requestId, until, orca) {
  const seconds = Math.min(30, Math.max(1, Math.ceil((until - Date.now()) / 1000)))
  const { status, turn, outcome, reason, message, blockedOn } = await orca.wait(requestId, seconds)
  if (status === 'timed_out') return { isRunning: true, needsUser: blockedOn }
  if (status === 'done') {
    const endedWell = outcome === 'success'
    return { hasEnded: true, cut: endedWell ? null : outcome, isSure: endedWell && turn !== 'shared' }
  }
  const failed = message ?? LOST[status] ?? LOST[reason]
  return failed ? { failed } : {}
}

/**
 * What a chat said to the message with this mark. `asked` says if it got the message, and is
 * undefined when that's too far back to read.
 */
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
  const replies = repliesIn(next < 0 ? after : after.slice(0, next))
  return {
    asked: at >= 0 || undefined,
    // From the first answer to the end. Without one, it's -1 and so the last thing it said.
    reply: replies.slice(replies.findIndex((text) => isAnswer(text, item))).join('\n\n'),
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

export function stillWorking(run, items, answers) {
  const lines = Object.entries(items).map(([letter, item]) => {
    const { needsUser } = answers[letter]
    if (isDone(item)) return `- ${label(run, letter)} is done. You'll get its answer with the rest.`
    if (needsUser === 'permission') return `- ${label(run, letter)} is waiting for the user to approve something in its tab. Tell them.`
    if (needsUser) return `- ${label(run, letter)} is waiting for the user to answer a question in its tab. Tell them.`
    return `- ${label(run, letter)} hasn't finished yet.`
  })
  return ['STILL WORKING. Run the same command again to keep waiting.', ...lines].join('\n')
}
