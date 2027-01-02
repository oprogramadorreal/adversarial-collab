// Has an agent rewrite a task before it starts, in a chat of its own. The panel remembers which chat that
// is, and asks here what came of it.
import { AGENTS } from './agents.mjs'
import { fitsInTheForm } from './fields.mjs'
import { chosenModels, nameOfModel, setupsFor } from './models.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { fillPrompt } from './prompts.mjs'
import { textOf, titleOf } from './start.mjs'
import { fitsInACommand } from './text.mjs'

/** How the lead's original says it. */
const USUAL_STEPS = 'Create a branch, commit and push as you go, and open a draft PR'

/** Opens the chat behind the others. `mark` is the tag around its answer, and `model` is who the prompt is for. A task for the queue has its own `chosen` models and `texts`. */
export async function refine({ task, lead, agent, workspace, chosen, texts = {} }, orca = realOrca) {
  if (!task.trim()) throw new Problem('Write what you want done first.')
  if (![lead, agent].every((name) => Object.hasOwn(AGENTS, name))) throw new Problem("There's no such agent.")
  if (!(await orca.installedAgents()).includes(agent)) throw new Problem(`Orca can't find ${AGENTS[agent]} on this computer.`)
  const [[{ model, effort }], leadModel] = await Promise.all([
    setupsFor([{ seat: 'refiner', agent, who: 'the refiner' }], chosenModels(), workspace, orca),
    nameOfModel('lead', lead, workspace, orca, chosen)
  ])
  // A task can be about a tag like this one. Otherwise it's a plain one, because small models get others wrong.
  let mark = 'improved_prompt'
  for (let number = 2; task.toLowerCase().includes(mark); number++) mark = `improved_prompt_${number}`
  // A person's own text for the lead can leave them out, or say something else. Then they stay in the task.
  const comeLater = textOf('lead', texts.lead).text.includes(USUAL_STEPS)
  const prompt = fillPrompt('refiner', { task: task.trim(), lead_agent: AGENTS[lead], lead_model: leadModel, mark, steps_come_later: comeLater })
  if (!fitsInACommand(prompt)) throw new Problem('This is too long to refine. Make it shorter, or start it as it is.')
  const sessionId = await orca.launchChat({ agent, workspace, prompt, model, effort })
  // A plain tab name is only cosmetic.
  await orca.rename(sessionId, `Refiner: ${titleOf(task)}`).catch(() => {})
  return { sessionId, mark, model: leadModel || AGENTS[lead] }
}

/**
 * What came of it so far, as { state, text }. The text is the refined prompt when it's `done`, and what went
 * wrong when it `failed`. `wants` is there when it asks for only a plan or for commits on this branch, as a goal.
 * Without the tags it's something else, like a question or a message about a limit. Then it `stopped`, and what
 * the user writes in its tab can still bring the prompt.
 */
export async function refined({ sessionId, mark }, orca = realOrca) {
  const chat = (await orca.agents()).find(({ orcaSessionId }) => orcaSessionId === sessionId)
  if (chat?.state === 'working') return { state: 'working', text: '' }
  if (chat && chat.state !== 'done') return { state: 'needs-user', text: '' }

  // A chat with a closed tab can still be read.
  const { entries, state } = await orca.read(sessionId).catch((error) => {
    if (!orca.isGone(error)) throw error
    return { entries: [], state: undefined }
  })
  if (chat && state === 'working') return { state: 'working', text: '' }
  // What it said before the user's last message no longer counts.
  const said = entries.slice(entries.findLastIndex(({ role }) => role === 'user') + 1).filter(({ kind }) => kind === 'message')
  // Without `done` it stopped halfway, so what it has said can be a draft.
  const text = state === 'done' ? answerIn(said, mark) : ''
  if (!text) return chat ? { state: 'stopped', text: '' } : { state: 'failed', text: "The refiner's tab was closed before it finished." }
  if (!fitsInTheForm(text)) return { state: 'failed', text: "The refined prompt is too long for this form. It's in the refiner's tab." }
  const wants = endingIn(said.at(-1).text, mark)
  return { state: 'done', text, ...(wants && { wants }) }
}

/**
 * The answer is in the last message, and its tags start and end a line, so talking about them isn't one. The task
 * has nothing like them. So one more in any of the messages, also like <tag_2> or <tag option="2">, can be another
 * version, and then nobody can tell which one is meant. The same goes for a message that Orca shortened.
 */
function answerIn(messages, mark) {
  const texts = messages.map(({ text }) => text)
  if (messages.some(({ shortened }) => shortened) || texts.join('\n').match(new RegExp(`</?${mark}`, 'gi'))?.length !== 2) return ''
  return texts.at(-1).match(new RegExp(`^[ \\t]*<${mark}>(.*)</${mark}>[ \\t]*$`, 'ms'))?.[1].trim() ?? ''
}

const ENDINGS = new Map([['a plan only', 'plan'], ['commits on this branch', 'current-branch']])

/** What the refiner says below its answer about how the task wants to finish. Undefined when that isn't clear: the prompt is just as good without it. */
function endingIn(message, mark) {
  const lines = [...message.slice(message.lastIndexOf(`</${mark}>`)).matchAll(/^[\s*_`]*Finish with:[\s*_`]*(.*?)[\s*_`.]*$/gim)]
  return lines.length === 1 ? ENDINGS.get(lines[0][1].toLowerCase()) : undefined
}
