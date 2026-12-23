// Which model each agent starts with, and how much effort it puts in. That's a choice for every new task, so
// it's kept in ~/.adversarial-collab/models.json, where the panel and the slash command both find it.
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AGENTS } from './orca.mjs'
import { Problem } from './problem.mjs'
import { dataFolder, replaceFile } from './store.mjs'

const file = () => join(dataFolder(), 'models.json')
/** Who has a choice of their own. One reviewer alone is A. */
const SEATS = ['lead', 'A', 'B', 'refiner']

/** { lead: { claude: { model, effort } }, A: { codex: … } }. What isn't there is up to Orca. */
export function chosenModels() {
  try {
    return JSON.parse(readFileSync(file(), 'utf8')) ?? {}
  } catch {
    // Nothing chosen yet, or nothing anybody can read. The panel shows what a task will really use.
    return {}
  }
}

/** Each seat has a choice for both agents, because either of them can lead. No model takes the choice back. */
export function chooseModel(seat, agent, { model, effort }) {
  if (!SEATS.includes(seat) || !Object.hasOwn(AGENTS, agent)) throw new Problem("There's no such agent in a task.")
  const chosen = chosenModels()
  chosen[seat] = { ...chosen[seat], [agent]: model ? { model, effort } : undefined }
  mkdirSync(dataFolder(), { recursive: true })
  replaceFile(file(), JSON.stringify(chosen, null, 2))
}

/** What the model is called that an agent starts with in this seat. Nothing when Orca can't tell. */
export async function nameOfModel(seat, agent, workspace, orca) {
  const { model } = chosenModels()[seat]?.[agent] ?? {}
  const list = await orca.models(agent, workspace).catch(() => [])
  return list.find(({ id, isDefault }) => (model ? id === model : isDefault))?.label ?? model ?? ''
}

/**
 * What to start these agents with, as [{ model, effort, setup }], with `setup` in words. Orca opens a chat
 * with any model name and lets it fail in there, while the other agents already work. So what isn't
 * certainly offered is refused here.
 */
export async function setupsFor(members, chosen, workspace, orca) {
  const lists = {}
  const listOf = (agent) => (lists[agent] ??= orca.models(agent, workspace))
  return Promise.all(
    members.map(async ({ seat, agent, who }) => {
      const { model, effort } = chosen[seat]?.[agent] ?? {}
      if (!model) return {}
      const list = await listOf(agent).catch(({ message }) => {
        throw new Problem(`Try again, or choose the default model for ${who}. Orca can't list the models of ${AGENTS[agent]} now: ${message}`)
      })
      const found = list.find(({ id }) => id === model)
      const level = found?.efforts.find(({ value }) => value === effort)
      const refuse = (what) => {
        throw new Problem(`You chose ${what} for ${who}, and ${AGENTS[agent]} doesn't offer that now. Choose something else in the panel.`)
      }
      if (!found) refuse(`the model ${model}`)
      if (effort && !level) refuse(`${found.label} with the effort "${effort}"`)
      return { model, effort, setup: level ? `${found.label}, ${level.label}` : found.label }
    })
  )
}
