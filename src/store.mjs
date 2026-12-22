// One folder per run, outside every project: ~/.adversarial-collab/runs/<run>/run.json
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Problem } from './problem.mjs'

const home = () => process.env.ADVERSARIAL_COLLAB_HOME || join(homedir(), '.adversarial-collab')

export const runsFolder = () => join(home(), 'runs')
export const runFolder = (id) => join(runsFolder(), id)

/** Keeps a text next to the run. The path it returns works in every shell. */
export function keepText(id, name, text) {
  const file = join(runFolder(id), name)
  writeFileSync(file, text)
  return file.replaceAll('\\', '/')
}

export const shortId = () => randomBytes(2).toString('hex')

/** A name an agent can type: the first words of the task and four random characters. */
export function newRunId(title) {
  const words = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) ?? []
  let name = ''
  for (const word of words) {
    const longer = name ? `${name}-${word}` : word
    if (longer.length > 28) break
    name = longer
  }
  return `${name || 'run'}-${shortId()}`
}

export function createRun(run) {
  mkdirSync(runFolder(run.id), { recursive: true })
  save(run)
  return run
}

export function loadRun(id) {
  if (!/^[a-z0-9-]+$/.test(id ?? '')) throw new Problem(`"${id}" isn't a run name.`)
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(readFileSync(join(runFolder(id), 'run.json'), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') throw new Problem(`There's no run called "${id}".`)
      // Windows can refuse a read in the instant another process replaces the file.
      if (attempt >= 5) throw error
      pause(20)
    }
  }
}

/** Newest first. */
export function listRuns() {
  let ids = []
  try {
    ids = readdirSync(runsFolder())
  } catch {
    return []
  }
  return ids
    .flatMap((id) => {
      try {
        return [loadRun(id)]
      } catch {
        return []
      }
    })
    .sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Changes a run while no other command can. `change(run, save)` may save along the way, so that a
 * command that dies halfway leaves behind what it had already done.
 */
export async function updateRun(id, change) {
  loadRun(id)
  const release = await lock(id)
  try {
    const run = loadRun(id)
    const result = await change(run, () => save(run))
    save(run)
    return result
  } finally {
    release()
  }
}

/** Writes to a new file and swaps it in, so nobody ever reads half a file. */
function save(run) {
  const file = join(runFolder(run.id), 'run.json')
  const next = `${file}.${process.pid}`
  writeFileSync(next, JSON.stringify(run, null, 2))
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(next, file)
    } catch (error) {
      if (attempt >= 20) throw error
      pause(25)
    }
  }
}

const LOCK_IS_OLD_MS = 5 * 60_000

async function lock(id) {
  const file = join(runFolder(id), 'lock')
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), key: shortId() })
  const giveUpAt = Date.now() + 60_000
  for (;;) {
    try {
      writeFileSync(file, mine, { flag: 'wx' })
      return () => {
        if (textOf(file) === mine) rmSync(file, { force: true })
      }
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error
    }
    if (isAbandoned(file)) rmSync(file, { force: true })
    else if (Date.now() > giveUpAt) throw new Problem('Another collab command is busy with this run. Try again in a minute.')
    await sleep(100)
  }
}

function textOf(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function isAbandoned(file) {
  try {
    const { pid, at } = JSON.parse(readFileSync(file, 'utf8'))
    if (Date.now() - at > LOCK_IS_OLD_MS) return true
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
