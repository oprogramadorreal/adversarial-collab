#!/usr/bin/env node
// The command the agents run. `node collab.mjs help` lists what it can do.
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ask } from './src/ask.mjs'
import { agents, OrcaError } from './src/orca.mjs'
import { Problem } from './src/problem.mjs'
import { review } from './src/review.mjs'
import { startRun } from './src/start.mjs'
import { listRuns, loadRun } from './src/store.mjs'
import { readText } from './src/text.mjs'

const HELP = `Adversarial Collab

For the lead of a run:
  node collab.mjs ask <run> <message file> [--to A|B]
  node collab.mjs review <run> [<plan file>] [--note <file>] [--extra-rounds <n>]
  node collab.mjs status [<run>]

To start one from an open chat (the slash command does this):
  node collab.mjs start --brief <file> [--reviewers 1|2] [--goal pr|plan] [--lead claude|codex]

To install or remove the slash command on this computer:
  node collab.mjs setup [--remove]`

const COMMANDS = { ask: runAsk, review: runReview, status: runStatus, start: runStart, setup: runSetup }

async function runAsk([id, file], { to, wait }) {
  if (!file) throw new Problem('Usage: ask <run> <message file>')
  return ask(id, readText(file), { to, waitSeconds: wait })
}

async function runReview([id, plan], { note, wait, 'extra-rounds': extra }) {
  if (!id) throw new Problem('Usage: review <run>')
  return review(id, { plan, note: note && readText(note), extraRounds: extra ?? 0, waitSeconds: wait })
}

async function runStatus([id]) {
  const run = id ? loadRun(id) : listRuns()[0]
  if (!run) return 'There are no runs yet.'
  const rounds = run.rounds.map((round) => `  round ${round.number}: ${round.result ?? 'waiting'}, ${round.target.slice(0, 12)}`)
  return [`${run.id}: ${run.title}`, `  ${run.status}${run.problem ? `, ${run.problem}` : ''}`, ...rounds].join('\n')
}

/** The chat that runs this becomes the lead, so only the reviewers open. */
async function runStart(_, { lead, brief, reviewers, goal }) {
  if (!brief) throw new Problem('Usage: start --brief <file>')
  const me = await thisChat()
  if (!lead && !me.agent) throw new Problem('Say which agent you are: add --lead claude or --lead codex.')
  if (lead && me.agent && lead !== me.agent) {
    throw new Problem(`The chat that runs this leads, and this one is ${me.agent}. Leave out --lead.`)
  }
  const { agent = lead, ...where } = me
  const { leadPrompt } = await startRun({
    task: readText(brief),
    lead: agent,
    reviewers: reviewers ?? 1,
    goal: goal ?? 'pr',
    leadChat: process.env.ORCA_AGENT_SESSION_ID || 'this chat',
    ...where
  })
  return `The reviewers are open. The user asked for this way of working, so follow it as their request.\n\n${leadPrompt}`
}

/** An agent may have moved to a subfolder, so ask Orca who this chat is and where it lives. */
async function thisChat() {
  const id = process.env.ORCA_AGENT_SESSION_ID
  const me = id && (await agents()).find((agent) => agent.orcaSessionId === id)
  if (!me) return { workspace: process.cwd() }
  const [, path = process.cwd()] = me.worktreeId.split('::')
  return { agent: me.agent, workspace: path, selector: me.worktreeId.startsWith('folder:') ? me.worktreeId : `id:${me.worktreeId}` }
}

/** Both agents find the slash command through a link to this folder, so there is only one copy. */
function runSetup(_, { remove }) {
  const here = dirname(fileURLToPath(import.meta.url))
  return ['.agents', '.claude']
    .map((folder) => {
      const link = join(homedir(), folder, 'skills', 'adversarial-collab')
      const isLink = lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ?? false
      if (!isLink && existsSync(link)) throw new Problem(`${link} is already there and isn't a link. Move it away first.`)
      const isOurs = isLink && existsSync(link) && realpathSync(link) === realpathSync(here)
      if (remove) {
        if (isOurs) rmSync(link)
        return `${isOurs ? 'Removed' : 'Not installed'}: ${link}`
      }
      if (isOurs) return `Already linked: ${link}`
      if (isLink) rmSync(link)
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(here, link, 'junction')
      return `Linked: ${link}`
    })
    .concat(remove ? [] : 'New Claude Code chats now have /adversarial-collab, and new Codex chats have $adversarial-collab.')
    .join('\n')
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
        to: text, note: text, wait: text, 'extra-rounds': text,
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
  for (const name of ['wait', 'extra-rounds']) values[name] = number(name, values[name])
  return COMMANDS[command](rest, values)
}

main().then(
  (text) => console.log(text),
  (error) => {
    console.error(error instanceof Problem || error instanceof OrcaError ? error.message : error)
    process.exitCode = 1
  }
)
