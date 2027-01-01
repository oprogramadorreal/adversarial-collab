// One folder per run, outside every project: ~/.adversarial-collab/runs/<run>/run.json
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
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

/**
 * Another try of a task that couldn't start, as a new run. `detailsFrom` gets the old one and refuses, or returns what
 * the new one is like. Nobody else can change the old one meanwhile, because its lead can be there after all and say so
 * in that moment. Both runs remember it: when one can't be read for a moment, nobody may think that it can be tried again.
 */
export async function replaceRun(id, detailsFrom) {
  let run
  await updateRun(id, (old, save) => {
    const details = detailsFrom({ ...old, replacedBy: replacementOf(old) })
    save()
    run = createRun({ ...details, insteadOf: id })
    old.replacedBy = run.id
  })
  return run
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

/**
 * Saves the pull request of each of these repositories. The ones that the run had before are remembered too: when the
 * user said that it can be merged, that was about them. Null is for work that was approved when it had none yet.
 */
export function keepPullRequests(run, links) {
  const had = pullRequestsOf(run)
  const wasApproved = run.rounds.some(({ result }) => result === 'approved')
  const former = Object.keys(links).filter((repo) => had[repo] !== links[repo] && (had[repo] || (had[repo] === null && wasApproved))).map((repo) => had[repo])
  if (former.length) run.formerPullRequests = [...(run.formerPullRequests ?? []), ...former]
  run.pullRequests = { ...had, ...links }
}

/** The ID of the run that took this one's place, also when a command stopped before it was saved here. */
export const replacementOf = (run) => run.replacedBy ?? allRuns().find(({ insteadOf }) => insteadOf === run.id)?.id

/** A task in the queue has a run too, from the moment it's added. It gets this when its chats start to open. */
export const startedAt = (run) => run.startedAt ?? run.createdAt
const hasStarted = ({ status }) => !['queued', 'cancelled'].includes(status)

/** Those that have started, newest first. One that never got going is left out once another try took its place. */
export const listRuns = () => allRuns().filter((run) => hasStarted(run) && !run.replacedBy)

/** The runs in one workspace. Paths can be written in more than one way. */
export const isIn = (path) => (run) => relative(run.workspace, path) === ''

/**
 * Also those that wait in a queue, or were taken out of it. When one was started again, the new run says so in
 * `insteadOf`, and the old one has its ID as `replacedBy`. One of them is enough, in case a command stopped in between.
 */
export function allRuns() {
  let ids = []
  try {
    ids = readdirSync(runsFolder())
  } catch {
    return []
  }
  const runs = ids
    .flatMap((id) => {
      try {
        return [loadRun(id)]
      } catch {
        return []
      }
    })
    .sort((a, b) => startedAt(b) - startedAt(a))
  for (const { id, insteadOf } of runs) if (insteadOf) Object.assign(runs.find((run) => run.id === insteadOf) ?? {}, { replacedBy: id })
  return runs
}

const openingFile = (id) => join(runFolder(id), 'opening')

/** Opens the chats of a run while everybody can see that somebody is still at it. */
export async function whileOpening(id, action) {
  const lock = await takeLock(openingFile(id), 'this run')
  try {
    return await action()
  } finally {
    lock.release()
  }
}

/** Whether somebody is still opening the chats of this run, however long it takes. It never takes half an hour, so then it's another program with the same number. */
export const isOpening = (id) => existsSync(openingFile(id)) && !isAbandoned(openingFile(id)) && !isOlderThan(openingFile(id), 30 * 60_000)

/**
 * Changes a run while no other command can. `change(run, save)` may save along the way, so that a
 * command that dies halfway leaves behind what it had already done.
 */
export async function updateRun(id, change) {
  loadRun(id)
  const lock = await takeLock(join(runFolder(id), 'lock'), 'this run')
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
 * Does something while no task can start in this workspace, and nothing in its queue can change. Whoever also
 * needs a run's own lock takes this one first.
 */
export async function lockWorkspace(path, action) {
  const folder = join(dataFolder(), 'workspaces')
  mkdirSync(folder, { recursive: true })
  const real = realpathSync.native(path)
  const place = process.platform === 'win32' ? real.toLowerCase() : real
  const lock = await takeLock(join(folder, createHash('sha256').update(place).digest('hex').slice(0, 16)), 'this workspace')
  try {
    return await action()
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
  if (replacementOf(run)) throw new Problem("This task was started again in another chat, so it's over in this one. Change nothing more, and tell the user.")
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

/** A lock is only taken over when its process is gone. `what` is what it's for, in words. */
async function takeLock(file, what) {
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
    if (!removeAbandoned(file) && Date.now() > giveUpAt) {
      throw new Problem(`Another collab command is busy with ${what}. Try again in a minute. If none is running, delete ${file.replaceAll('\\', '/')}`)
    }
    await sleep(100)
  }
}

/**
 * Two processes can notice at once that a lock's owner is gone. Only one of them can make the second file, and
 * only that one looks again and deletes the lock. So nobody deletes a lock that somebody else has just taken.
 */
function removeAbandoned(file) {
  if (!isAbandoned(file)) return false
  const turn = `${file}.gone`
  try {
    writeFileSync(turn, '', { flag: 'wx' })
  } catch {
    // One that died right there left this file behind.
    if (isOlderThan(turn, 60_000)) rmSync(turn, { force: true })
    return false
  }
  try {
    if (isAbandoned(file)) rmSync(file, { force: true })
  } finally {
    rmSync(turn, { force: true })
  }
  return true
}

function isAbandoned(file) {
  try {
    process.kill(JSON.parse(readFileSync(file, 'utf8')).pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function isOlderThan(file, ms) {
  try {
    return Date.now() - statSync(file).mtimeMs > ms
  } catch {
    return false
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
