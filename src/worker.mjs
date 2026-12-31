// The panel's other half, which Orca runs in Node. It starts when the panel asks for something and
// stops when it's been idle, so everything it knows comes from the runs on disk.
import { execFile } from 'node:child_process'
import { mkdirSync, watch } from 'node:fs'
import { join, relative } from 'node:path'
import { agentsToOffer } from './agents.mjs'
import { tipOf } from './git.mjs'
import { addCommand, hasCommand, removeCommand } from './install.mjs'
import { chooseModel, chooseReviewers, chosenModels } from './models.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { refine, refined } from './refine.mjs'
import { changePrompt, editedPrompts, resetPrompts, seePrompts, settingsNow, startRun } from './start.mjs'
import { commitsOf, listRuns, loadRun, resume, runsFolder } from './store.mjs'
import { approvedRound, pauseOf, reviewsOf, viewOf } from './view.mjs'

let watcher
/** Workspaces where the chats of a task aren't all open yet. The panel can be closed and opened meanwhile, and then knows nothing about it. */
const starting = new Set()

/**
 * `cli` is Orca's command line, which opens chats. `orca` is what Orca gives a plugin.
 * @returns {import('orca/worker').Activate}
 */
export const workerWith = (cli) => (orca) => {
  watcher = watchRuns(() => orca.panels.post('collab.changed', null))
  orca.commands.register('open', () => cli.openPanel())

  orca.panels.handle('collab.look', async ({ workspaceId }) => {
    const found = await findWorkspace(orca, workspaceId)
    const always = { hasCommand: hasCommand(), chosen: chosenModels(), edited: editedPrompts() }
    if (!found) return { workspace: null, run: null, paused: [], ...always }
    const { id, name, branch, path, isOnThisComputer } = found
    const runs = isOnThisComputer ? listRuns().filter((item) => relative(item.workspace, path) === '') : []
    const [run] = runs
    return { workspace: { id, name, branch, isOnThisComputer }, run: run ? await look(run, cli) : null, paused: runs.map(pauseOf).filter(Boolean), ...always }
  })

  orca.panels.handle('collab.models', async ({ workspaceId }) => {
    const selector = selectorOf(await localWorkspace(orca, workspaceId))
    const lists = agentsToOffer(await cli.installedAgents()).map(async (agent) => {
      const answer = await cli.models(agent, selector).then((models) => ({ models, problem: '' }), ({ message }) => ({ models: [], problem: message }))
      return [agent, answer]
    })
    return Object.fromEntries(await Promise.all(lists))
  })

  orca.panels.handle('collab.choose', ({ seat, agent, ...choice }) => chooseModel(seat, agent, choice) ?? null)

  orca.panels.handle('collab.chooseReviewers', (reviewers) => chooseReviewers(reviewers) ?? null)

  orca.panels.handle('collab.prompts', async ({ workspaceId, ...choices }) => {
    const { path } = await localWorkspace(orca, workspaceId)
    return seePrompts({ ...choices, workspace: path })
  })

  orca.panels.handle('collab.changePrompt', ({ role, text }) => changePrompt(role, text) ?? null)

  orca.panels.handle('collab.resetPrompts', ({ roles }) => resetPrompts(roles) ?? null)

  orca.panels.handle('collab.refine', async ({ workspaceId, ...request }) =>
    refine({ ...request, workspace: selectorOf(await localWorkspace(orca, workspaceId)) }, cli)
  )

  orca.panels.handle('collab.refined', (chat) => refined(chat, cli))

  orca.panels.handle('collab.start', async ({ workspaceId, ...request }) => {
    // All of this before the first wait: a second start has to see the first one, and what's changed after
    // Start is for the next task.
    if (starting.has(workspaceId)) throw new Problem('A task is already starting here. It shows up in a moment.')
    const settings = settingsNow()
    // The panel waits 120 seconds. Closing it is no reason to stop: whoever pressed Start still wants the task.
    const until = Date.now() + 110_000
    starting.add(workspaceId)
    return new Promise((resolve, reject) => {
      const start = async () => {
        const workspace = await localWorkspace(orca, workspaceId)
        await checkNode()
        const onCreated = (run) => resolve(viewOf(run))
        await startRun({ ...request, workspace: workspace.path, selector: selectorOf(workspace) }, { orca: cli, settings, until, onCreated })
      }
      // Once the run exists, a problem is saved in it and the panel shows it from there.
      start().catch(reject).finally(() => starting.delete(workspaceId))
    })
  })

  orca.panels.handle('collab.resume', async ({ runId, stops }) => {
    const reviewers = await resume(runId, stops)
    // Pressed twice, or in two windows.
    if (!reviewers.length) return null
    const names = reviewers.map(({ name }) => (name === 'Reviewer' ? 'the reviewer' : name)).join(' and ')
    try {
      await cli.send(loadRun(runId).lead.sessionId, `I pressed "Let it go on" in the Adversarial Collab panel, so ${names} can get messages and reviews again. Go on with the task ${runId}.`)
    } catch (error) {
      throw new Problem(`The reviews can go on, but the lead may not know it yet. Tell it in its tab to go on. ${error.message}`)
    }
    return null
  })

  orca.panels.handle('collab.reviews', ({ runId, number }) => reviewsOf(loadRun(runId), number))

  let switches = 0
  orca.panels.handle('collab.command', async ({ add }) => {
    const mine = ++switches
    // Without an answer from Orca, the next task adds what's missing.
    const installed = add ? await cli.installedAgents().catch(() => []) : []
    // Somebody can switch it off again while Orca answers.
    if (mine !== switches) return hasCommand()
    if (add) addCommand(installed)
    else removeCommand()
    return hasCommand()
  })
}

export default workerWith(realOrca)

export function deactivate() {
  watcher?.close()
}

async function look(run, cli) {
  const round = approvedRound(run)
  const approved = round ? commitsOf(run, round) : []
  const [chats, ...tips] = await Promise.all([cli.agents(), ...approved.map(({ repo, branch }) => tipOf(join(run.workspace, repo), branch))])
  return viewOf(run, { chats, tips })
}

/** Orca keeps a few IDs from panels because they contain a path. Then it's the workspace in front. */
async function findWorkspace(orca, workspaceId) {
  const id = workspaceId ?? (await orca.host.call('workspace.readContext'))?.workspaceId
  const { workspaces } = await orca.host.call('workspace.list')
  const found = workspaces.find((workspace) => workspace.id === id)
  if (!found) return null
  const isRemote = (found.hostId ?? 'local') !== 'local' || /^[\\/]{2}wsl/i.test(found.path)
  return { ...found, isOnThisComputer: !isRemote }
}

async function localWorkspace(orca, workspaceId) {
  const found = await findWorkspace(orca, workspaceId)
  if (!found) throw new Problem('This workspace is no longer open in Orca.')
  if (!found.isOnThisComputer) throw new Problem('This only works with projects on this computer.')
  return found
}

/** How Orca's command line finds a workspace. */
const selectorOf = ({ id }) => (/^(identity|folder):/.test(id) ? id : `id:${id}`)

/** Orca has its own Node for this file, but the agents run collab.mjs with the computer's. */
async function checkNode() {
  const version = await new Promise((resolve) => {
    execFile('node', ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }, (_, stdout) => resolve(stdout.trim()))
  })
  if (Number.parseInt(version.slice(1), 10) >= 22) return
  const found = version ? `this computer has ${version}` : "Orca can't find it"
  throw new Problem(`The agents need Node.js 22 or newer to talk to each other, and ${found}. Get it from nodejs.org, then restart Orca.`)
}

/** The agents' commands save runs too, from their own processes. */
function watchRuns(onChange) {
  mkdirSync(runsFolder(), { recursive: true })
  let timer
  const changed = (_, file) => {
    if (file && !file.endsWith('run.json')) return
    clearTimeout(timer)
    timer = setTimeout(onChange, 150)
  }
  try {
    // An error means the folder is gone. The next start creates it again.
    return watch(runsFolder(), { recursive: true }, changed).on('error', () => {})
  } catch {
    // Linux can run out of these. The panel still looks again whenever one of the agents starts or stops.
  }
}
