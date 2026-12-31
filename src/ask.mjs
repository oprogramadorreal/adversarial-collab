// `ask`: a message from the lead to one or both reviewers, and what they answer.
import { collect, deliver, isDone, label, noAnswer, pausedText, stillWorking, WAIT_SECONDS } from './delivery.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { leadHasTask, loadRun, shortId, stopsOf, updateRun } from './store.mjs'

/** Asking the same thing again picks up where the last call stopped, or shows the same answers. */
export async function ask(id, message, { to, waitSeconds = WAIT_SECONDS, orca = realOrca } = {}) {
  if (!message.trim()) throw new Problem('The message is empty.')
  const until = Date.now() + waitSeconds * 1000
  const letters = chosenReviewers(loadRun(id), to)
  const find = (run) => run.asks.find((item) => item.message === message && Object.keys(item.to).join() === letters.join())
  const newItem = (number) => ({ mark: `m${number}-${shortId()}` })

  const asked = await updateRun(id, async (run, save) => {
    leadHasTask(run)
    if (!find(run)) {
      const number = run.asks.length + 1
      run.asks.push({ number, message, to: Object.fromEntries(letters.map((letter) => [letter, newItem(number)])) })
      save()
    }
    const { to: items, number } = find(run)
    // The user stopped its answer and then let it go on, so the same command asks again.
    const isResumed = ({ mark }) => run.sent?.some((message) => message.mark === mark && message.resumed)
    for (const letter of letters) if (isResumed(items[letter])) items[letter] = newItem(number)
    await deliver(run, items, () => `Message from the lead\n\n${message.trim()}`, save, orca)
    return find(run)
  })
  const isRepeat = Object.values(asked.to).every((item) => item.reply)

  const needs = await collect(id, (run) => find(run).to, { until, orca })
  const { run, items } = await updateRun(id, (saved) => {
    const { to: current } = find(saved)
    const items = { ...current }
    // The lead is about to hear that one failed. From then on, the same command asks that one again.
    if (Object.values(items).every(isDone)) {
      for (const letter of letters) if (items[letter].failed) current[letter] = newItem(asked.number)
    }
    return { run: saved, items }
  })
  if (!Object.values(items).every(isDone)) return stillWorking(run, items, needs)

  const stopped = letters.filter((letter) => stopsOf(run).some((message) => message.letter === letter))
  const parts = Object.entries(items).flatMap(([letter, { reply, earlier, failed }]) => {
    const who = label(run, letter)
    const isFirst = !run.asks.some((item) => item.number < asked.number && item.to[letter])
    // The first answer comes with what the reviewer thought before it saw anything from the lead.
    return [
      isFirst && earlier && `── ${who}, its own take before seeing yours ──\n${earlier}`,
      `── ${who}, answering you ──\n${reply ?? `${noAnswer(failed)}${stopped.includes(letter) ? '' : ' Look at its tab, then run the same command to ask again.'}`}`
    ]
  })
  return [isRepeat && 'You asked exactly this before, so this is the same answer. To ask again, change the message.', ...parts, stopped.length && pausedText(run, stopped)]
    .filter(Boolean)
    .join('\n\n')
}

function chosenReviewers(run, to) {
  const letters = run.reviewers.map((reviewer) => reviewer.letter)
  if (!to) return letters
  if (!letters.includes(to.toUpperCase())) throw new Problem(`This run has no reviewer ${to}, only ${letters.join(' and ')}.`)
  return [to.toUpperCase()]
}
