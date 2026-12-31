// Carries messages to the reviewers' chats and brings their answers back.
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENTS } from './agents.mjs'
import { Problem } from './problem.mjs'
import { keepText, loadRun, stopsOf, updateRun } from './store.mjs'
import { fitsInACommand } from './text.mjs'
import { withoutUltracode } from './ultracode.mjs'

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
    await refuseIfStopped(run, [letter], save, orca)
    const { sessionId, name, agent } = reviewerOf(run, letter)
    if (!sessionId) throw new Problem(`${name} isn't open. ${run.problem ?? 'Try again in a moment.'}`)
    try {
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
        item.requestId = await orca.send(sessionId, asMessage(run.id, item.mark, textFor(item)), agent)
        sentIn(run).push({ letter, mark: item.mark, requestId: item.requestId })
      }
    } catch (error) {
      // The other reviewer can still get its message.
      if (!orca.isGone(error)) throw error
      item.failed = LOST.session_gone
    }
    save()
  }
}

/** A task from before version 1.9 has no list yet. It starts with what nobody has an answer to. */
const sentIn = (run) =>
  (run.sent ??= [...run.asks.map(({ to }) => to), ...run.rounds.map(({ verdicts }) => verdicts)]
    .flatMap(Object.entries)
    .filter(([, item]) => item.requestId && !isDone(item))
    .map(([letter, { mark, requestId }]) => ({ letter, mark, requestId })))

/** The first end that anybody saw stays, whatever Orca says about it later. */
function keepEnd(run, requestId, { hasEnded, stopped }) {
  const message = sentIn(run).find((other) => other.requestId === requestId)
  if (!message || message.ended || !hasEnded) return
  message.ended = true
  if (stopped) message.stopped = true
}

/**
 * Finds the reviewers that the user stopped, and those that are still busy. The user can have stopped one when
 * no command was waiting, so this asks about every message that nobody saw the end of. If Orca can't be
 * asked, the lead can't go on either.
 */
async function findStops(run, letters, save, orca) {
  const busy = new Set()
  for (const { letter, requestId, ended } of [...sentIn(run)]) {
    if (ended || !letters.includes(letter)) continue
    const turn = await turnOfRequest(requestId, Date.now(), orca).catch((error) => {
      // Without its chat there's nobody to start again. Sending finds that out, too.
      if (orca.isGone(error)) return {}
      throw error
    })
    if (turn.isRunning) busy.add(letter)
    keepEnd(run, requestId, turn)
    // Before the next one, because asking about that can fail.
    save()
  }
  return { stopped: letters.filter((letter) => stopsOf(run).some((message) => message.letter === letter)), busy: [...busy] }
}

/**
 * A reviewer that the user stopped gets nothing new until they let it go on. Returns who is still busy with
 * an earlier message, because those can still be stopped.
 */
export async function refuseIfStopped(run, letters, save, orca) {
  const { stopped, busy } = await findStops(run, letters, save, orca)
  if (stopped.length) throw new Problem(pausedText(run, stopped))
  return busy
}

/** Every message starts with its mark. That's how it's found again in the chat. */
const headingOf = (mark) => `[${mark}]`

function asMessage(id, mark, text) {
  const message = `${headingOf(mark)} ${text}`
  if (fitsInACommand(message)) return message
  const file = keepText(id, `message-${mark}.md`, message)
  return `${message.split('\n', 1)[0]}\n\nThe whole message is long, so it's in a file. Read all of it, then answer here:\n${file}`
}

/**
 * Waits for every answer at once, until `until`, and saves each one as soon as it's known. `itemsOf`
 * finds the messages in a run, and `isAnswer` recognizes the answer in a turn that says more than that.
 * Returns what each reviewer that isn't done needs from the user, if anything.
 */
export async function collect(id, itemsOf, { until, orca, isAnswer }) {
  const run = loadRun(id)
  const needs = {}
  const waits = Object.entries(itemsOf(run)).map(async ([letter, item]) => {
    if (isDone(item)) return
    const { waiting, needsUser, ...answer } = await answerTo(reviewerOf(run, letter).sessionId, item, {
      until, orca, isAnswer,
      // At once, because this command can end before it knows the rest.
      onEnd: (turn) => updateRun(id, (saved) => keepEnd(saved, item.requestId, turn))
    })
    if (waiting) {
      needs[letter] = needsUser
      return
    }
    await updateRun(id, (saved) => {
      const current = itemsOf(saved)[letter]
      // Unless another command has got further meanwhile.
      if (current.mark === item.mark && !isDone(current)) Object.assign(current, answer)
    })
  })
  // A problem with one of them doesn't lose the other one's answer.
  const problem = (await Promise.allSettled(waits)).find(({ status }) => status === 'rejected')
  if (problem) throw problem.reason
  return needs
}

async function answerTo(sessionId, item, { until, orca, onEnd, isAnswer = () => false }) {
  const deadline = item.sentAt + ANSWER_WITHIN_MINUTES * 60_000
  const end = Math.min(until, deadline)
  let needsUser = null
  let sawItRunning = false
  let sawItEnd = false
  let quietChecks = 0
  let emptyChecks = 0
  do {
    try {
      const turn = item.requestId ? await turnOfRequest(item.requestId, end, orca) : {}
      if (turn.hasEnded && !sawItEnd) await onEnd(turn)
      sawItEnd ||= Boolean(turn.hasEnded)
      if (turn.failed) return { failed: turn.failed }
      needsUser = turn.needsUser ?? null
      if (turn.isRunning) {
        sawItRunning = true
      } else {
        const { asked, isDirect, reply, earlier, state } = await turnOf(sessionId, item, orca, isAnswer)
        quietChecks = state === 'working' ? 0 : quietChecks + 1
        // When Orca can't say that the turn ended, the chat has to say it's done or stay quiet for a while.
        const isOver = turn.hasEnded || state === 'done' || quietChecks >= 5
        if (isOver && reply) {
          // A very long turn pushes its own question out of sight. Then the reply is only certain to be
          // from that turn when this command just saw it end.
          const isFromThatTurn = isDirect && (asked || sawItRunning)
          const notes = [
            turn.cut && `[Its turn ended early: ${turn.cut}.]`,
            !isFromThatTurn && '[This can be about something else in its chat, so check that it answers you.]'
          ].filter(Boolean)
          return { reply: [reply, ...notes].join('\n\n'), earlier, cut: turn.cut, isSure: isFromThatTurn && turn.isSure }
        }
        if (isOver && ++emptyChecks >= 3) return { failed: `Its turn ended without a reply${turn.cut ? ` (${turn.cut})` : ''}.` }
      }
    } catch (error) {
      if (orca.isGone(error)) return { failed: LOST.session_gone }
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
 * means it was only about this message, and ended well. `stopped` means that somebody stopped it, removed
 * the message or cleared the chat. Agents have no command for that, so it was the user.
 */
async function turnOfRequest(requestId, until, orca) {
  const seconds = Math.min(30, Math.max(1, Math.ceil((until - Date.now()) / 1000)))
  const { status, turn, outcome, reason, message, blockedOn } = await orca.wait(requestId, seconds)
  if (status === 'timed_out') return { isRunning: true, needsUser: blockedOn }
  if (status === 'done') {
    const endedWell = outcome === 'success'
    return { hasEnded: true, cut: endedWell ? null : outcome, stopped: outcome === 'cancellation', isSure: endedWell && turn !== 'shared' }
  }
  const failed = message ?? LOST[status] ?? LOST[reason]
  if (!failed) return {}
  const stopped = status === 'fenced' || reason === 'removed'
  return { failed, stopped, hasEnded: stopped || status === 'refused' }
}

/**
 * What a chat said to the message with this mark. `asked` says if it got the message, and is
 * undefined when that's too far back to read. `isDirect` says that nobody else is seen writing to it
 * between the message and the reply.
 */
async function turnOf(sessionId, item, orca, isAnswer = () => false) {
  const { entries, state, limited } = await orca.read(sessionId)
  const isReply = (entry) => entry.role === 'assistant' && Boolean(entry.text?.trim())
  const repliesIn = (some) => some.filter(isReply).map((entry) => entry.text.trim())
  const at = entries.findIndex((entry) => entry.role === 'user' && entry.text?.trimStart().startsWith(headingOf(item.mark)))
  // If this is the whole chat, the message never got here.
  if (at < 0 && !limited) return { asked: false, state }

  const after = entries.slice(at + 1)
  const firstReply = after.findIndex(isReply)
  const firstUser = after.findIndex(({ role }) => role === 'user')
  const next = after.findIndex(({ role }, index) => index > firstReply && role === 'user')
  const replies = repliesIn(next < 0 ? after : after.slice(0, next))
  return {
    asked: at >= 0 || undefined,
    isDirect: firstUser < 0 || firstUser > firstReply,
    // From the first answer to the end. Without one, it's -1 and so the last thing it said.
    reply: replies.slice(replies.findIndex((text) => isAnswer(text, item))).join('\n\n'),
    earlier: at < 0 ? undefined : repliesIn(withoutUltracode(entries.slice(0, at))).at(-1),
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

export const pausedText = (run, letters) =>
  `PAUSED: it looks like the user stopped ${letters.map((letter) => label(run, letter)).join(' and ')}, so it gets no new messages or reviews. Tell the user and wait. Only they can let it go on, with the button in the Adversarial Collab panel. Don't work around this.`

export function stillWorking(run, items, needs) {
  const lines = Object.entries(items).map(([letter, item]) => {
    const needsUser = needs[letter]
    if (stopsOf(run).some((message) => message.letter === letter)) return `- It looks like the user stopped ${label(run, letter)}. Tell them that it only goes on when they press the button in the Adversarial Collab panel.`
    if (isDone(item)) return `- ${label(run, letter)} is done. You'll get its answer with the rest.`
    if (needsUser === 'permission') return `- ${label(run, letter)} is waiting for the user to approve something in its tab. Tell them.`
    if (needsUser) return `- ${label(run, letter)} is waiting for the user to answer a question in its tab. Tell them.`
    return `- ${label(run, letter)} hasn't finished yet.`
  })
  return ['STILL WORKING. Run the same command again to keep waiting.', ...lines].join('\n')
}
