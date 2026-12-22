// The panel's other half, which Orca runs in Node. It starts when the panel asks for something and
// stops when it's been idle, so everything it knows comes from the runs on disk.
import { existsSync, mkdirSync, watch } from 'node:fs'
import { relative } from 'node:path'
import { tipOf } from './git.mjs'
import * as realOrca from './orca.mjs'
import { Problem } from './problem.mjs'
import { previewPrompts, startRun } from './start.mjs'
import { listRuns, runsFolder } from './store.mjs'
import { readText } from './text.mjs'
import { approvedRound, viewOf } from './view.mjs'

let watcher

/**
 * `cli` is Orca's command line, which opens chats. `orca` is what Orca gives a plugin.
 * @returns {import('orca/worker').Activate}
 */
export const workerWith = (cli) => (orca) => {
  watcher = watchRuns(() => orca.panels.post('collab.changed', null))
  orca.commands.register('open', () => cli.openPanel())

  orca.panels.handle('collab.look', async ({ workspaceId }) => {
    const found = await findWorkspace(orca, workspaceId)
    if (!found) return { workspace: null, run: null }
    const { id, name, branch, path, isOnThisComputer } = found
    const run = isOnThisComputer ? listRuns().find((item) => relative(item.workspace, path) === '') : undefined
    return { workspace: { id, name, branch, isOnThisComputer }, run: run ? await look(run, cli) : null }
  })

  orca.panels.handle('collab.preview', async ({ workspaceId, ...choices }) => {
    const { path } = await localWorkspace(orca, workspaceId)
    return previewPrompts({ ...choices, workspace: path })
  })

  orca.panels.handle('collab.start', async ({ workspaceId, ...request }) => {
    const { id, path } = await localWorkspace(orca, workspaceId)
    const selector = /^(identity|folder):/.test(id) ? id : `id:${id}`
    return new Promise((resolve, reject) => {
      startRun({ ...request, workspace: path, selector }, { orca: cli, onCreated: (run) => resolve(viewOf(run)) })
        // Once the run exists, a problem is saved in it and the panel shows it from there.
        .catch(reject)
    })
  })
}

export default workerWith(realOrca)

export function deactivate() {
  watcher?.close()
}

async function look(run, cli) {
  const { branch, plan } = approvedRound(run) ?? {}
  const [chats, tip] = await Promise.all([cli.agents(), branch ? tipOf(run.workspace, branch) : null])
  return viewOf(run, { chats, tip, plan: plan && existsSync(plan) ? readText(plan) : null })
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

/** The agents' commands save runs too, from their own processes. */
function watchRuns(onChange) {
  mkdirSync(runsFolder(), { recursive: true })
  let timer
  const changed = (_, file) => {
    if (file && !file.endsWith('run.json')) return
    clearTimeout(timer)
    timer = setTimeout(onChange, 150)
  }
  // An error means the folder is gone. The next start creates it again.
  return watch(runsFolder(), { recursive: true }, changed).on('error', () => {})
}
