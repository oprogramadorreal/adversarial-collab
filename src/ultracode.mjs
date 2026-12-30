// Ultracode in a Claude Code chat. Orca can't open a chat with it, so it's turned on with Claude Code's own
// command, before the chat gets its task. Off has a command too, because a person can have it on for every
// chat in Claude Code's settings. Both last as long as the chat and leave the effort as it is.
import { setTimeout as sleep } from 'node:timers/promises'
import { Problem } from './problem.mjs'

const COMMAND = '/effort ultracode'

const isCommand = ({ role, text }) => role === 'user' && Boolean(text?.trim().startsWith(COMMAND))

/** This often, half a second apart, an answer can be missing after the turn is over. */
const LATE_ANSWERS = 10

/**
 * Sends the command once, and only comes back when the chat is done with it. It takes a second or two. On has to
 * be certain. Off can't be in a Claude Code before 2.1.284, which doesn't know that command. The agent can work
 * anyway, so then this returns what it said instead, for the person to know.
 */
export async function switchUltracode(sessionId, isOn, who, orca, seconds = 60) {
  const until = Date.now() + seconds * 1000
  const fail = (why) => {
    throw new Problem(`Ultracode couldn't be turned ${isOn ? 'on' : 'off'} for ${who}, so the task stopped there. ${why}\n\nTry again${isOn ? ', or turn it off in the panel' : ''}.`)
  }
  /** Asks again while Orca can't answer. Only for questions: the command itself is never sent twice. */
  const ask = async (question) => {
    for (;;) {
      try {
        return await question()
      } catch (error) {
        if (!orca.isTemporary(error) || Date.now() >= until) throw error
        await sleep(500)
      }
    }
  }
  // A chat that can be read exists, and takes messages also while it's still opening.
  await ask(() => orca.read(sessionId))
  let missing = 0
  const requestId = await orca.send(sessionId, isOn ? COMMAND : `${COMMAND} off`)
  do {
    const secondsLeft = Math.max(1, Math.ceil((until - Date.now()) / 1000))
    const { status, outcome } = await ask(() => orca.wait(requestId, Math.min(30, secondsLeft)))
    if (['fenced', 'refused', 'removed'].includes(status) || (status === 'done' && outcome !== 'success')) fail("Its chat didn't take the command.")
    if (status === 'done') {
      const said = answerIn((await ask(() => orca.read(sessionId))).entries)
      if (said && (isOn ? /^ultracode (is )?on\b/i : /^ultracode (is )?off\b/i).test(said)) return
      if (said && isOn) fail(`Claude Code says: ${said}`)
      if (said) return `It said: ${said}`
      if (!isOn && ++missing > LATE_ANSWERS) return "It didn't answer."
    }
    // The answer can take a moment longer to show up than the end of the turn.
    await sleep(Math.max(0, Math.min(500, until - Date.now())))
  } while (Date.now() < until)
  fail("Claude Code didn't answer in time.")
}

function answerIn(entries) {
  const at = entries.findLastIndex(isCommand)
  return at < 0 ? undefined : entries.slice(at + 1).find(({ role, text }) => role === 'assistant' && text?.trim())?.text.trim()
}

/** A chat without the commands and what it said to them, which is nothing about the task. */
export function withoutUltracode(entries) {
  let isAboutThat = false
  return entries.filter((entry) => {
    if (entry.role === 'user') isAboutThat = isCommand(entry)
    return !isAboutThat
  })
}
