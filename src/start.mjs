// Opens the reviewers and the lead, each in its own chat tab, and gives them their prompts.
import { fileURLToPath } from 'node:url'
import * as realOrca from './orca.mjs'
import { AGENTS } from './orca.mjs'
import { lookAt, remotesOf } from './git.mjs'
import { Problem } from './problem.mjs'
import { fillPrompt } from './prompts.mjs'
import { createRun, keepText, newRunId, updateRun } from './store.mjs'
import { fitsInACommand, shortList } from './text.mjs'

export const MAX_ROUNDS = 3

const opposite = (agent) => (agent === 'claude' ? 'codex' : 'claude')

/** Forward slashes work in every shell an agent might use. */
export const helperPath = fileURLToPath(new URL('../collab.mjs', import.meta.url)).replaceAll('\\', '/')

/**
 * `leadChat` is set when the lead is a chat that's already open: only the reviewers open then, and
 * the lead's instructions come back in `leadPrompt` for that chat to read.
 */
export async function startRun(request, { orca = realOrca, onStep = () => {} } = {}) {
  const { lead, workspace, selector = `path:${workspace}`, leadChat = null } = request
  const task = request.task?.trim()
  const count = Number(request.reviewers ?? 1)
  if (!task) throw new Problem('Write what you want done first.')
  if (!AGENTS[lead]) throw new Problem('The lead must be claude or codex.')
  if (count !== 1 && count !== 2) throw new Problem('Choose 1 or 2 reviewers.')
  if (!['pr', 'plan'].includes(request.goal)) throw new Problem('The goal must be pr or plan.')

  const reviewerAgent = opposite(lead)
  const installed = await orca.installedAgents()
  for (const agent of [lead, reviewerAgent]) {
    if (!installed.includes(agent)) throw new Problem(`Orca can't find ${AGENTS[agent]} on this computer.`)
  }

  const [project, remotes] = request.goal === 'plan' ? [null, []] : await Promise.all([lookAt(workspace), remotesOf(workspace)])
  const goal = request.goal === 'plan' ? 'plan' : project && remotes.length ? 'pr' : 'branch'
  const changes = project?.changes ?? {}
  const title = titleOf(task)
  const letters = count === 2 ? ['A', 'B'] : ['A']
  const nameOf = (letter) => (count === 2 ? `Reviewer ${letter}` : 'Reviewer')
  const run = createRun({
    version: 1,
    id: newRunId(title),
    title,
    createdAt: Date.now(),
    status: 'starting',
    workspace,
    goal,
    start: { head: project?.head ?? null, changes },
    lead: { agent: lead, sessionId: leadChat },
    reviewers: letters.map((letter) => ({ letter, name: nameOf(letter), agent: reviewerAgent, sessionId: null })),
    maxRounds: MAX_ROUNDS,
    asks: [],
    rounds: []
  })

  const values = {
    task: fitsInACommand(task) ? task : `The request is long, so it's in a file. Read all of it first:\n${keepText(run.id, 'request.md', task)}`,
    run: run.id,
    helper: helperPath,
    lead_agent: AGENTS[lead],
    reviewer_agent: AGENTS[reviewerAgent],
    new_chat: !leadChat,
    one: count === 1,
    two: count === 2,
    plan: goal === 'plan',
    pull_request: goal === 'pr',
    local_branch: goal === 'branch' && project !== null,
    no_repo: goal === 'branch' && project === null,
    user_changes: shortList(Object.keys(changes)),
    claude_leads: lead === 'claude',
    codex_leads: lead === 'codex'
  }

  const open = async (agent, name, prompt, focus) => {
    onStep(`Opening ${AGENTS[agent]}`)
    const sessionId = await orca.launchChat({ agent, workspace: selector, prompt, focus })
    // A plain tab name is only cosmetic.
    await orca.rename(sessionId, `${name}: ${title}`).catch(() => {})
    return sessionId
  }

  try {
    const leadPrompt = fillPrompt('lead', values)
    // Reviewers first: if one can't open, the lead never starts without it.
    for (const { letter, name } of run.reviewers) {
      const prompt = fillPrompt('reviewer', {
        ...values,
        letter,
        reviewer_a: count === 2 && letter === 'A',
        reviewer_b: count === 2 && letter === 'B'
      })
      const sessionId = await open(reviewerAgent, name, prompt, false)
      await updateRun(run.id, (saved) => {
        saved.reviewers.find((reviewer) => reviewer.letter === letter).sessionId = sessionId
      })
    }
    const sessionId = leadChat ?? (await open(lead, 'Lead', leadPrompt, true))
    await updateRun(run.id, (saved) => {
      saved.lead.sessionId = sessionId
      saved.status = 'running'
    })
    return { id: run.id, title, goal, leadPrompt }
  } catch (error) {
    await updateRun(run.id, (saved) => {
      saved.status = 'failed'
      saved.problem = error.message
    })
    throw error
  }
}

/** The first line that says something, cut at a word. */
export function titleOf(task) {
  const line = task.split('\n').map((text) => text.replace(/^[\s#>*-]+/, '').trim()).find(Boolean) ?? 'Untitled'
  if (line.length <= 48) return line
  const cut = line.slice(0, 48)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 24 ? cut.lastIndexOf(' ') : 48)}…`
}
