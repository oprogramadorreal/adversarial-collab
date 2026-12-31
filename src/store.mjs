// One folder per run, outside every project: ~/.adversarial-collab/runs/<run>/run.json
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Problem } from './problem.mjs'

export const dataFolder = () => join(homedir(), '.adversarial-collab')
export const runsFolder = () => join(dataFolder(), 'runs')
export const runFolder = (id) => join(runsFolder(), id)

/** Keeps a text next to the run. The path it returns works in every shell. */
export function keepText(id, name, text) {
  const file = join(runFolder(id), name)
  writeFileSync(file, text)
  return file.replaceAll('\\', '/')
}

export const shortId = () => randomBytes(2).toString('hex')

/** A name an agent can type: the first words of the task and four random characters. */
function newRunId(title) {
  const words = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) ?? []
  let name = ''
  for (const word of words) {
    const longer = name ? `${name}-${word}` : word
    if (longer.length > 28) break
    name = longer
  }
  return `${name || 'run'}-${shortId()}`
}

/** Gives a new run its name and its folder. */
export function createRun(details) {
  mkdirSync(runsFolder(), { recursive: true })
  for (;;) {
    const run = { ...details, id: newRunId(details.title) }
    try {
      mkdirSync(runFolder(run.id))
    } catch (error) {
      // Another run already has this name.
      if (error.code === 'EEXIST') continue
      throw error
    }
    save(run)
    return run
  }
}

export function loadRun(id) {
  if (!/^[a-z0-9-]+$/.test(id ?? '')) throw new Problem(`"${id}" isn't a run name.`)
  try {
    return JSON.parse(read(join(runFolder(id), 'run.json')))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Problem(`There's no run called "${id}".`)
    throw error
  }
}

/** Windows can refuse a read in the instant another process replaces the file. */
function read(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT' || attempt >= 5) throw error
      pause(20)
    }
  }
}

/**
 * The commits that a round is about, one for each repository. `repo` is its path in the workspace, or
 * empty when that's the repository itself. Up to version 1.1 there was only one, in the round itself.
 */
export function commitsOf(run, { commits, target, branch, base }) {
  if (run.goal === 'plan') return []
  return commits ?? [{ repo: '', id: target, branch, base, isPushed: run.goal === 'pr' }]
}

/** The branches of these commits, each one once. */
export const branchesOf = (commits) => [...new Set(commits.map(({ branch }) => branch))].join(', ')

/** The link of each repository's pull request, or null when it has none. Up to version 1.1 there was only one. */
export const pullRequestsOf = (run) => run.pullRequests ?? (run.pullRequest ? { '': run.pullRequest } : {})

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
  const lock = await takeLock(id)
  try {
    const run = loadRun(id)
    const saveIfMine = () => {
      if (!lock.isMine()) throw new Problem('Another collab command took over this run. Run the same command again.')
      save(run)
    }
    const result = await change(run, saveIfMine)
    saveIfMine()
    return result
  } finally {
    lock.release()
  }
}

/**
 * The messages that the user stopped a reviewer on, and hasn't let it go on since. `run.sent` has every message
 * that Orca took. Rounds and questions replace theirs, so a stop is only safe there.
 */
export const stopsOf = (run) => (run.sent ?? []).filter(({ stopped, resumed }) => stopped && !resumed)

/** The user lets reviewers go on, after exactly these stops. One that came later still counts. Returns whose they were. */
export const resume = (id, marks) =>
  updateRun(id, (run) => {
    const lifted = stopsOf(run).filter(({ mark }) => marks.includes(mark))
    for (const message of lifted) message.resumed = true
    return run.reviewers.filter(({ letter }) => lifted.some((message) => message.letter === letter))
  })

/** Only a lead that has its task runs a command, whatever Orca said about sending it. */
export function leadHasTask(run) {
  if (run.lead.step !== 'sending') return
  delete run.lead.step
  delete run.problem
  run.status = 'running'
}

const save = (run) => replaceFile(join(runFolder(run.id), 'run.json'), JSON.stringify(run, null, 2))

/** Writes to a new file and swaps it in, so nobody ever reads half a file. */
export function replaceFile(file, text) {
  const next = `${file}.${process.pid}`
  try {
    writeFileSync(next, text)
    for (let attempt = 0; ; attempt++) {
      try {
        return renameSync(next, file)
      } catch (error) {
        if (attempt >= 20) throw error
        pause(25)
      }
    }
  } catch (error) {
    rmSync(next, { force: true })
    throw error
  }
}

/**
 * A lock is only taken over when its process is gone. Two commands that notice that in the same
 * instant could both take it. That needs a crash and split-second timing, so it isn't handled.
 */
async function takeLock(id) {
  const file = join(runFolder(id), 'lock')
  const mine = JSON.stringify({ pid: process.pid, key: shortId() })
  const isMine = () => {
    try {
      return read(file) === mine
    } catch {
      return false
    }
  }
  const giveUpAt = Date.now() + 60_000
  for (;;) {
    try {
      writeFileSync(file, mine, { flag: 'wx' })
      return { isMine, release: () => isMine() && rmSync(file, { force: true }) }
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error
    }
    if (isAbandoned(file)) rmSync(file, { force: true })
    else if (Date.now() > giveUpAt) {
      throw new Problem(`Another collab command is busy with this run. Try again in a minute. If none is running, delete ${file.replaceAll('\\', '/')}`)
    }
    await sleep(100)
  }
}

function isAbandoned(file) {
  try {
    process.kill(JSON.parse(readFileSync(file, 'utf8')).pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
