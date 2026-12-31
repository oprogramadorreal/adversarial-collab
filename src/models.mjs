// Which agents review, which model each agent starts with, and how much effort it puts in. Those are choices for
// every new task, so they're in ~/.adversarial-collab/models.json, where the panel and the slash command find them.
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AGENTS } from './agents.mjs'
import { Problem } from './problem.mjs'
import { dataFolder, replaceFile } from './store.mjs'

const file = () => join(dataFolder(), 'models.json')
/** Who has a choice of their own. One reviewer alone is A. */
const SEATS = ['lead', 'A', 'B', 'refiner']

/** { reviewers: { A: 'codex', B: … }, lead: { claude: { model, effort, ultracode } }, A: { codex: … } }. What isn't there is up to Orca. */
export function chosenModels() {
  try {
    return JSON.parse(readFileSync(file(), 'utf8')) ?? {}
  } catch {
    // Nothing chosen yet, or nothing anybody can read. The panel shows what a task will really use.
    return {}
  }
}

/** Each seat has a choice for every agent, because any of them can sit there. Nothing chosen takes the choice back. */
export function chooseModel(seat, agent, { model, effort, ultracode }) {
  if (!SEATS.includes(seat) || !Object.hasOwn(AGENTS, agent)) throw new Problem("There's no such agent in a task.")
  const chosen = chosenModels()
  chosen[seat] = { ...chosen[seat], [agent]: model || ultracode ? { model, effort, ...(ultracode && { ultracode: true }) } : undefined }
  save(chosen)
}

/** Who reviews. It can be the agent that leads the next task, from a chat. Then `reviewersFor` finds another one. */
export function chooseReviewers({ A, B }) {
  if (![A, B].every((agent) => Object.hasOwn(AGENTS, agent))) throw new Problem("There's no such agent.")
  save({ ...chosenModels(), reviewers: { A, B } })
}

function save(chosen) {
  mkdirSync(dataFolder(), { recursive: true })
  replaceFile(file(), JSON.stringify(chosen, null, 2))
}

/** What the model is called that an agent starts with in this seat. Nothing when Orca can't tell. */
export async function nameOfModel(seat, agent, workspace, orca, chosen = chosenModels()) {
  const { model } = chosen[seat]?.[agent] ?? {}
  const list = await orca.models(agent, workspace).catch(() => [])
  return list.find(({ id, isDefault }) => (model ? id === model : isDefault))?.label ?? model ?? ''
}

/**
 * What to start these agents with, as [{ model, effort, ultracode, setup }], with `setup` in words. Orca opens
 * a chat with any model name and lets it fail in there, while the other agents already work. So what isn't
 * certainly offered is refused here.
 * `withUltracode` has the seats where the panel shows it as on. Without it nobody looked at the panel just
 * now, so what's saved counts, but only where the model has it. Otherwise `leftOut` says why it's off.
 */
export async function setupsFor(members, chosen, workspace, orca, withUltracode) {
  const lists = {}
  const listOf = (agent) => (lists[agent] ??= orca.models(agent, workspace))
  return Promise.all(
    members.map(async ({ seat, agent, who }) => {
      const { model, effort, ultracode: isSaved } = chosen[seat]?.[agent] ?? {}
      const isAsked = withUltracode?.includes(seat) ?? false
      const wantsUltracode = withUltracode ? isAsked : isSaved
      if (!model && !wantsUltracode) return {}
      let leftOut
      const list = await listOf(agent).catch(({ message }) => {
        if (!model && !isAsked) {
          leftOut = `Orca can't list the models of ${AGENTS[agent]} now: ${message}`
          return []
        }
        const instead = model ? `choose the default model for ${who}` : `turn off Ultracode for ${who}`
        throw new Problem(`Try again, or ${instead}. Orca can't list the models of ${AGENTS[agent]} now: ${message}`)
      })
      const found = list.find(({ id, isDefault }) => (model ? id === model : isDefault))
      const ultracode = Boolean(wantsUltracode && found?.ultracode)
      const level = found?.efforts.find(({ value }) => value === effort)
      const refuse = (what) => {
        throw new Problem(`You chose ${what} for ${who}, and ${AGENTS[agent]} doesn't offer that now. Choose something else in the panel.`)
      }
      if (model && !found) refuse(`the model ${model}`)
      if (effort && !level) refuse(`${found.label} with the effort "${effort}"`)
      if (wantsUltracode && !ultracode) {
        leftOut ??= `It isn't available with ${found?.label ?? 'the default model'} now.`
        if (isAsked) throw new Problem(`You turned on Ultracode for ${who}. ${leftOut} Turn it off in the panel, or choose another model.`)
      }
      if (!model && !ultracode) return { leftOut }
      const setup = [model && found.label, level?.label, ultracode && 'Ultracode'].filter(Boolean).join(', ')
      return { ...(model && { model, effort }), ...(ultracode && { ultracode }), setup, leftOut }
    })
  )
}
