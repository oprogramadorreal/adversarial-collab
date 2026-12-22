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
 * `onCreated` gets the run before any chat opens. From then on, a failure is also saved in the run.
 */
export async function startRun(request, { orca = realOrca, onCreated = () => {} } = {}) {
  const { workspace, selector = `path:${workspace}`, leadChat = null } = request
  const task = request.task?.trim()
  if (!task) throw new Problem('Write what you want done first.')
  const { lead, reviewerAgent, reviewers, goal, project } = await settle(request)
  const installed = await orca.installedAgents()
  for (const agent of [lead, reviewerAgent]) {
    if (!installed.includes(agent)) throw new Problem(`Orca can't find ${AGENTS[agent]} on this computer.`)
  }

  const title = titleOf(task)
  const run = createRun({
    version: 1,
    id: newRunId(title),
    title,
    task,
    createdAt: Date.now(),
    status: 'starting',
    workspace,
    goal,
    start: { head: project?.head ?? null, changes: project?.changes ?? {} },
    lead: { agent: lead, sessionId: leadChat },
    reviewers: reviewers.map((reviewer) => ({ ...reviewer, agent: reviewerAgent, sessionId: null })),
    maxRounds: MAX_ROUNDS,
    asks: [],
    rounds: []
  })
  onCreated(run)

  /** `remember` saves the chat at once, so a run that dies right after knows it's open. */
  const open = async (agent, name, prompt, focus, remember) => {
    const sessionId = await orca.launchChat({ agent, workspace: selector, prompt, focus })
    await updateRun(run.id, (saved) => remember(saved, sessionId))
    // A plain tab name is only cosmetic.
    await orca.rename(sessionId, `${name}: ${title}`).catch(() => {})
  }
  const leadIsOpen = (saved, sessionId) => {
    saved.lead.sessionId = sessionId
    saved.status = 'running'
  }

  try {
    const prompts = promptsFor({
      lead, reviewerAgent, reviewers, goal, project,
      run: run.id,
      task: fitsInACommand(task) ? task : `The request is long, so it's in a file. Read all of it first:\n${keepText(run.id, 'request.md', task)}`,
      isNewChat: !leadChat
    })
    // Reviewers first: if one can't open, the lead never starts without it.
    for (const [index, { letter, name }] of reviewers.entries()) {
      await open(reviewerAgent, name, prompts.reviewers[index], false, (saved, sessionId) => {
        saved.reviewers.find((reviewer) => reviewer.letter === letter).sessionId = sessionId
      })
    }
    if (leadChat) await updateRun(run.id, (saved) => leadIsOpen(saved, leadChat))
    else await open(lead, 'Lead', prompts.lead, true, leadIsOpen)
    return { id: run.id, title, goal, leadPrompt: prompts.lead }
  } catch (error) {
    await updateRun(run.id, (saved) => {
      saved.status = 'failed'
      saved.problem = error.message
    })
    throw error
  }
}

/** The prompts a run with these choices would start with, as [{ name, text }]. Opens nothing. */
export async function previewPrompts(request) {
  const settled = await settle(request)
  const { lead, reviewers } = promptsFor({ ...settled, run: 'RUN-NAME', task: '(what you type above)', isNewChat: true })
  return [{ name: 'Lead', text: lead }, ...settled.reviewers.map(({ name }, index) => ({ name, text: reviewers[index] }))]
}

/** Checks the choices, and turns them into who does what in this project. */
async function settle({ lead, goal, workspace, ...request }) {
  const count = Number(request.reviewers ?? 1)
  if (!Object.hasOwn(AGENTS, lead)) throw new Problem('The lead must be claude or codex.')
  if (count !== 1 && count !== 2) throw new Problem('Choose 1 or 2 reviewers.')
  if (!['pr', 'plan'].includes(goal)) throw new Problem('The goal must be pr or plan.')
  const reviewers = count === 2 ? ['A', 'B'].map((letter) => ({ letter, name: `Reviewer ${letter}` })) : [{ letter: 'A', name: 'Reviewer' }]
  const [project, remotes] = goal === 'plan' ? [null, []] : await Promise.all([lookAt(workspace), remotesOf(workspace)])
  return {
    lead,
    reviewerAgent: opposite(lead),
    reviewers,
    // Without a remote there's nowhere to open a pull request, so the branch is the result.
    goal: goal === 'pr' && !(project && remotes.length) ? 'branch' : goal,
    project
  }
}

function promptsFor({ lead, reviewerAgent, reviewers, goal, project, run, task, isNewChat }) {
  const values = {
    task,
    run,
    helper: helperPath,
    lead_agent: AGENTS[lead],
    reviewer_agent: AGENTS[reviewerAgent],
    new_chat: isNewChat,
    one: reviewers.length === 1,
    two: reviewers.length === 2,
    plan: goal === 'plan',
    pull_request: goal === 'pr',
    local_branch: goal === 'branch' && project !== null,
    no_repo: goal === 'branch' && project === null,
    user_changes: shortList(Object.keys(project?.changes ?? {})),
    claude_leads: lead === 'claude',
    codex_leads: lead === 'codex'
  }
  const forReviewer = ({ letter }) =>
    fillPrompt('reviewer', {
      ...values,
      letter,
      reviewer_a: values.two && letter === 'A',
      reviewer_b: values.two && letter === 'B'
    })
  return { lead: fillPrompt('lead', values), reviewers: reviewers.map(forReviewer) }
}

/** The first line that says something, cut at a word. */
export function titleOf(task) {
  const line = task.split('\n').map((text) => text.replace(/^[\s#>*-]+/, '').trim()).find(Boolean) ?? 'Untitled'
  if (line.length <= 48) return line
  const cut = line.slice(0, 48)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 24 ? cut.lastIndexOf(' ') : 48)}…`
}
