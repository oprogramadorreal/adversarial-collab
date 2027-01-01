#!/usr/bin/env node
// The command the agents run. `node collab.mjs help` lists what it can do.
import { parseArgs } from 'node:util'
import { AGENTS } from './src/agents.mjs'
import { ask } from './src/ask.mjs'
import { addCommand, removeCommand } from './src/install.mjs'
import { agents, installedAgents, OrcaError } from './src/orca.mjs'
import { Problem } from './src/problem.mjs'
import { review } from './src/review.mjs'
import { startRun } from './src/start.mjs'
import { listRuns, loadRun, stopsOf } from './src/store.mjs'
import { readText } from './src/text.mjs'

const HELP = `Adversarial Collab

For the lead of a run:
  node collab.mjs ask <run> <message file> [--to A|B]
  node collab.mjs review <run> [<plan file> | <repo folder>...] [--note <file>]
  node collab.mjs status [<run>]

To start one from an open chat (the slash command does this):
  node collab.mjs start --brief <file> [--reviewers 1|2|<agent>[,<agent>]] [--goal pr|current-branch|plan] [--lead <agent>]
  The agents are ${Object.keys(AGENTS).join(', ')}. With only a number, the reviewers are the ones chosen in the panel.

To add or remove the slash command, like the switch in the panel:
  node collab.mjs setup [--remove]`

const COMMANDS = { ask: runAsk, review: runReview, status: runStatus, start: runStart, setup: runSetup }

async function runAsk([id, file], { to, wait }) {
  if (!file) throw new Problem('Usage: ask <run> <message file>')
  return ask(id, readText(file), { to, waitSeconds: wait })
}

async function runReview([id, ...named], { note, wait }) {
  if (!id) throw new Problem('Usage: review <run>')
  return review(id, { plan: named[0], repos: named, note: note && readText(note), waitSeconds: wait })
}

async function runStatus([id]) {
  const run = id ? loadRun(id) : listRuns()[0]
  if (!run) return 'There are no runs yet.'
  const rounds = run.rounds.map((round) => `  round ${round.number}: ${round.result ?? 'waiting'}, ${round.target.slice(0, 12)}`)
  return [`${run.id}: ${run.title}`, `  ${stopsOf(run).length ? 'paused until the user lets a stopped reviewer go on' : run.status}${run.problem ? `, ${run.problem}` : ''}`, ...(run.status === 'queued' && run.queue.waiting ? [`  ${run.queue.waiting}`] : []), ...rounds].join('\n')
}

/** The chat that runs this becomes the lead, so only the reviewers open. */
async function runStart(_, { lead, brief, reviewers, goal }) {
  if (!brief) throw new Problem('Usage: start --brief <file>')
  const me = await thisChat()
  if (!lead && !me.agent) throw new Problem('Say which agent you are: add --lead claude, --lead codex or --lead antigravity.')
  if (lead && me.agent && lead !== me.agent) {
    throw new Problem(`The chat that runs this leads, and this one is ${me.agent}. Leave out --lead.`)
  }
  const { agent = lead, ...where } = me
  const { leadPrompt, notes } = await startRun({
    task: readText(brief),
    lead: agent,
    reviewers: whoReviews(reviewers),
    goal: goal ?? 'pr',
    leadChat: process.env.ORCA_AGENT_SESSION_ID || 'this chat',
    ...where
  })
  const start = 'The reviewers are open. The user asked for this way of working, so follow it as their request.'
  return [start, ...notes.map((note) => `Tell the user: ${note}`), leadPrompt].join('\n\n')
}

/** How many, or the agent of each one. */
const whoReviews = (text = '1') => (/^\d+$/.test(text) ? Number(text) : text.split(',').map((agent) => agent.trim().toLowerCase()))

/** An agent may have moved to a subfolder, so ask Orca who this chat is and where it lives. */
async function thisChat() {
  const id = process.env.ORCA_AGENT_SESSION_ID
  const me = id && (await agents()).find((agent) => agent.orcaSessionId === id)
  if (!me) return { workspace: process.cwd() }
  const [, path = process.cwd()] = me.worktreeId.split('::')
  return { agent: me.agent, workspace: path, selector: me.worktreeId.startsWith('folder:') ? me.worktreeId : `id:${me.worktreeId}` }
}

async function runSetup(_, { remove }) {
  if (remove) {
    removeCommand()
    return 'Removed the slash command.'
  }
  // Without an answer from Orca, the next task adds what's missing.
  const installed = await installedAgents().catch(() => [])
  addCommand(installed)
  const withSlash = installed.includes('antigravity') ? 'Claude Code and Antigravity' : 'Claude Code'
  return `New ${withSlash} chats now have /adversarial-collab, and new Codex chats have $adversarial-collab.`
}

const number = (name, value) => {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) throw new Problem(`--${name} needs a number.`)
  return Number(value)
}

async function main() {
  const text = { type: 'string' }
  let parsed
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        to: text, note: text, wait: text,
        // Does nothing any more, but chats from before version 1.9 were told to use it.
        'extra-rounds': text,
        lead: text, brief: text, reviewers: text, goal: text,
        remove: { type: 'boolean' }, help: { type: 'boolean' }
      }
    })
  } catch (error) {
    throw new Problem(`${error.message}\n\n${HELP}`)
  }
  const { values, positionals: [command, ...rest] } = parsed
  if (values.help || !command || command === 'help') return HELP
  if (!Object.hasOwn(COMMANDS, command)) throw new Problem(`There's no command "${command}".\n\n${HELP}`)
  values.wait = number('wait', values.wait)
  return COMMANDS[command](rest, values)
}

main().then(
  (text) => console.log(text),
  (error) => {
    console.error(error instanceof Problem || error instanceof OrcaError ? error.message : error)
    process.exitCode = 1
  }
)
