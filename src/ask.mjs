// `ask`: a message from the lead to one or both reviewers, and what they answer.
import { collect, deliver, isWaiting, label, noAnswer, stillWorking, WAIT_SECONDS } from './delivery.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { loadRun, shortId, updateRun } from './store.mjs'

/** Asking the same thing again picks up where the last call stopped, or shows the same answers. */
export async function ask(id, message, { to, waitSeconds = WAIT_SECONDS, orca = realOrca } = {}) {
  if (!message.trim()) throw new Problem('The message is empty.')
  const until = Date.now() + waitSeconds * 1000
  const letters = chosenReviewers(loadRun(id), to)
  const find = (run) => run.asks.find((item) => item.message === message && Object.keys(item.to).join() === letters.join())
  const newItem = (number) => ({ mark: `m${number}-${shortId()}` })

  const asked = await updateRun(id, async (run, save) => {
    if (!find(run)) {
      const number = run.asks.length + 1
      run.asks.push({ number, message, to: Object.fromEntries(letters.map((letter) => [letter, newItem(number)])) })
      save()
    }
    const text = ({ mark }) => `Message from the lead (${mark})\n\n${message.trim()}`
    await deliver(run, find(run).to, text, save, orca)
    return find(run)
  })
  const isRepeat = Object.values(asked.to).every((item) => item.reply)

  const answers = await collect(loadRun(id), asked.to, { until, orca })
  const run = await updateRun(id, (saved) => {
    const { to: items } = find(saved)
    for (const [letter, { mark, reply, earlier, failed }] of Object.entries(answers)) {
      // Another command may have asked again meanwhile.
      if (mark !== items[letter].mark) continue
      if (reply) Object.assign(items[letter], { reply, earlier })
      // Nothing more will come from that one, so asking again sends it again.
      if (failed) items[letter] = newItem(asked.number)
    }
    return saved
  })
  if (isWaiting(answers)) return stillWorking(run, answers)

  const parts = Object.entries(answers).flatMap(([letter, answer]) => {
    const who = label(run, letter)
    const isFirst = !run.asks.some((item) => item.number < asked.number && item.to[letter])
    // The first answer comes with what the reviewer thought before it saw anything from the lead.
    return [
      isFirst && answer.earlier && `── ${who}, its own take before seeing yours ──\n${answer.earlier}`,
      `── ${who}, answering you ──\n${answer.reply ?? `${noAnswer(answer.failed)} Look at its tab, then run the same command to ask again.`}`
    ]
  })
  return [isRepeat && 'You asked exactly this before, so this is the same answer. To ask again, change the message.', ...parts]
    .filter(Boolean)
    .join('\n\n')
}

function chosenReviewers(run, to) {
  const letters = run.reviewers.map((reviewer) => reviewer.letter)
  if (!to) return letters
  if (!letters.includes(to.toUpperCase())) throw new Problem(`This run has no reviewer ${to}, only ${letters.join(' and ')}.`)
  return [to.toUpperCase()]
}
