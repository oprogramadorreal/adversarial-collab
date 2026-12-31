// The panel's other half, which Orca runs in Node. It starts when the panel asks for something and
// stops when it's been idle, so everything it knows comes from the runs on disk.
import { execFile } from 'node:child_process'
import { mkdirSync, watch } from 'node:fs'
import { join, relative } from 'node:path'
import { agentsToOffer } from './agents.mjs'
import { knownMainBranch, tipOf } from './git.mjs'
import { addCommand, hasCommand, removeCommand } from './install.mjs'
import { chooseModel, chooseReviewers, chosenModels } from './models.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { addTask, cancelTask, changeTask, formOf, goThrough, lastIn, oneBefore, placeLater, queueAgain, queueIn, settingsOf, tasksIn } from './queue.mjs'
import { refine, refined } from './refine.mjs'
import { changePrompt, checkPrompt, editedPrompts, resetPrompts, seePrompts, settingsNow, startRun } from './start.mjs'
import { allRuns, commitsOf, isIn, listRuns, loadRun, resume, runsFolder } from './store.mjs'
import { approvedRound, isStuck, pauseOf, queuedViewOf, reviewsOf, shownBefore, viewOf } from './view.mjs'

let watcher
let queues
/** Workspaces where the chats of a task aren't all open yet. The panel can be closed and opened meanwhile, and then knows nothing about it. */
const starting = new Set()

/**
 * `cli` is Orca's command line, which opens chats. `orca` is what Orca gives a plugin. While a task waits in a
 * queue, this looks every `everyMs` if its turn has come.
 * @returns {import('orca/worker').Activate}
 */
export const workerWith = (cli, { everyMs = 30_000, quietMs } = {}) => (orca) => {
  queues = goOnWithQueues(orca, cli, { everyMs, quietMs })
  watcher = watchRuns(() => {
    orca.panels.post('collab.changed', null)
    queues.wake()
  })
  queues.wake()
  orca.commands.register('open', () => cli.openPanel())

  orca.panels.handle('collab.look', async ({ workspaceId, runId }) => {
    const found = await findWorkspace(orca, workspaceId)
    const always = { hasCommand: hasCommand(), chosen: chosenModels(), edited: editedPrompts() }
    if (!found) return { workspace: null, run: null, paused: [], tasks: [], last: null, main: null, ...always }
    const { id, name, branch, path, isOnThisComputer } = found
    const here = { workspace: { id, name, branch, isOnThisComputer }, ...always }
    const runs = isOnThisComputer ? listRuns().filter(isIn(path)) : []
    if (!runs.length) return { ...here, run: null, paused: [], tasks: [], last: null, main: null }
    const all = allRuns().filter(isIn(path))
    // The one that the person picked, as long as it's there. Otherwise the newest one that has started.
    const picked = all.find((run) => run.id === runId && run.status !== 'cancelled' && !run.replacedBy) ?? runs[0]
    const [chats, main] = await Promise.all([cli.agents(), knownMainBranch(path)])
    const run = picked.status === 'queued'
      ? queuedViewOf(picked, { previous: oneBefore(picked, all).previous, isNext: queueIn(path, all)[0] === picked, main })
      : await look(picked, all, chats)
    const isOpen = ({ lead }) => chats.some(({ orcaSessionId }) => orcaSessionId === lead.sessionId)
    const tasks = tasksIn(path, {
      runs: all,
      main,
      isGoing: (other) => (other.status === 'starting' && !isStuck(other)) || (other.status === 'running' && isOpen(other)),
      viewFor: (other) => (other === picked ? run : viewOf(other, { chats }))
    })
    if (tasks.some(({ isQueued }) => isQueued)) queues.lookSoon()
    return { ...here, run, paused: runs.map(pauseOf).filter(Boolean), tasks, last: shownBefore(lastIn(path, all)), main }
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

  orca.panels.handle('collab.prompts', async ({ workspaceId, queue, ...choices }) => {
    const { path } = await localWorkspace(orca, workspaceId)
    const request = { ...choices, ...queue, workspace: path }
    return seePrompts(request, queue ? { texts: settingsOf(queue).texts, place: placeLater } : {})
  })

  orca.panels.handle('collab.checkPrompt', ({ role, text }) => checkPrompt(role, text))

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

  /** With a `runId`, it changes that task. */
  orca.panels.handle('collab.queue', async ({ workspaceId, runId, ...request }) => {
    const workspace = await localWorkspace(orca, workspaceId)
    const wanted = { ...request, workspace: workspace.path, selector: selectorOf(workspace) }
    const { id } = await (runId ? changeTask(runId, wanted, { orca: cli }) : addTask(wanted, { orca: cli }))
    queues.wake()
    return { id }
  })

  orca.panels.handle('collab.queued', ({ runId }) => formOf(runId))

  orca.panels.handle('collab.cancel', async ({ runId }) => {
    await cancelTask(runId)
    queues.wake()
    return null
  })

  orca.panels.handle('collab.again', async ({ runId, isSure }) => {
    const { id } = await queueAgain(runId, { orca: cli, isSure })
    queues.wake()
    return { id }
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
  queues?.stop()
}

/**
 * Goes through the queues on every change, and again after a while as long as a task waits: a merge, a check or the
 * end of a chat isn't a change that anybody here hears about. Orca stops a worker that asks it nothing for five
 * minutes, so it's asked something every minute, also while Git is busy. Without a queue, none of this happens.
 */
function goOnWithQueues(orca, cli, { everyMs, quietMs }) {
  let next, awake
  let isGoing = false
  let again = false
  let isOver = false
  const openWorkspaces = async () => {
    const { workspaces } = await orca.host.call('workspace.list')
    return workspaces.filter(isLocal).map((workspace) => ({ id: workspace.id, path: workspace.path, selector: selectorOf(workspace) }))
  }
  const go = async () => {
    isGoing = true
    let isWaiting = false
    while (again && !isOver) {
      again = false
      next = clearTimeout(next)
      isWaiting = allRuns().some(({ status }) => status === 'queued')
      if (!isWaiting) break
      awake ??= setInterval(() => orca.host.call('workspace.list').catch(() => {}), 60_000)
      try {
        const workspaces = await openWorkspaces()
        const isStarting = (path) => workspaces.some((workspace) => relative(workspace.path, path) === '' && starting.has(workspace.id))
        isWaiting = await goThrough({ orca: cli, workspaces, checkNode, isStarting, quietMs })
      } catch (error) {
        // Orca can be busy. The next look tries again.
        console.error(error)
      }
      if (isWaiting && !isOver) next = setTimeout(wake, everyMs)
    }
    if (isOver || !isWaiting) awake = clearInterval(awake)
    isGoing = false
  }
  const wake = () => {
    again = true
    if (!isGoing) void go()
  }
  /** Nobody looks while the only queues are in workspaces that aren't open. The panel notices when one is again. */
  const lookSoon = () => next ?? wake()
  const stop = () => {
    isOver = true
    clearTimeout(next)
    clearInterval(awake)
  }
  return { wake, lookSoon, stop }
}

async function look(run, all, chats) {
  const round = approvedRound(run)
  const approved = round ? commitsOf(run, round) : []
  const tips = await Promise.all(approved.map(({ repo, branch }) => tipOf(join(run.workspace, repo), branch)))
  // The next task in the queue can go on with this branch. Its commits say nothing about this approval.
  const isTakenOver = ({ repo, id, branch }) => all.some(({ goal, before, start }) => {
    const { head, branch: on } = (repo ? start?.repos?.[repo] : start) ?? {}
    return goal === 'current-branch' && before && head === id && on === branch
  })
  return viewOf(run, { chats, tips: tips.map((tip, index) => (isTakenOver(approved[index]) ? approved[index].id : tip)) })
}

/** Orca keeps a few IDs from panels because they contain a path. Then it's the workspace in front. */
async function findWorkspace(orca, workspaceId) {
  const id = workspaceId ?? (await orca.host.call('workspace.readContext'))?.workspaceId
  const { workspaces } = await orca.host.call('workspace.list')
  const found = workspaces.find((workspace) => workspace.id === id)
  if (!found) return null
  return { ...found, isOnThisComputer: isLocal(found) }
}

const isLocal = ({ hostId, path }) => (hostId ?? 'local') === 'local' && !/^[\\/]{2}wsl/i.test(path)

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
