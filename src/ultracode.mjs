// Ultracode in a Claude Code chat. Orca can't open a chat with it, so it's turned on with Claude Code's own
// command, before the chat gets its task. That lasts as long as the chat and leaves the effort as it is.
import { setTimeout as sleep } from 'node:timers/promises'
import { Problem } from './problem.mjs'

const COMMAND = '/effort ultracode'

const isCommand = ({ role, text }) => role === 'user' && text?.trim() === COMMAND

/** Sends the command once, and only comes back when the chat has said that it's on. It takes about a second. */
export async function turnOnUltracode(sessionId, who, orca, seconds = 60) {
  const until = Date.now() + seconds * 1000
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
  // A chat that can be read is ready for a message.
  await ask(() => orca.read(sessionId))
  const requestId = await orca.send(sessionId, COMMAND)
  let said
  let isWaiting
  do {
    const secondsLeft = Math.max(1, Math.ceil((until - Date.now()) / 1000))
    const { status } = await ask(() => orca.wait(requestId, Math.min(30, secondsLeft)))
    said = answerIn((await ask(() => orca.read(sessionId))).entries)
    isWaiting = !said && !['fenced', 'refused', 'removed'].includes(status) && Date.now() < until
    if (isWaiting) await sleep(500)
  } while (isWaiting)
  if (/^ultracode (is )?on\b/i.test(said ?? '')) return
  const why = said ? `Claude Code says: ${said}` : "Claude Code didn't say that it's on."
  throw new Problem(`Ultracode couldn't be turned on for ${who}, so the task stopped there. ${why}\n\nTry again, or turn it off in the panel.`)
}

function answerIn(entries) {
  const after = entries.slice(entries.findLastIndex(isCommand) + 1)
  return after.find(({ role, text }) => role === 'assistant' && text?.trim())?.text.trim()
}

/** A chat without the command and what it said to that, which is nothing about the task. */
export function withoutUltracode(entries) {
  let isAboutThat = false
  return entries.filter((entry) => {
    if (entry.role === 'user') isAboutThat = isCommand(entry)
    return !isAboutThat
  })
}
