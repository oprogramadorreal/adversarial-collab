// A stand-in for Orca, and real Git repositories in a temporary folder.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { startRun } from '../src/start.mjs'

const root = mkdtempSync(join(tmpdir(), 'collab-test-'))
process.env.ADVERSARIAL_COLLAB_HOME = join(root, 'home')
// As on a computer without GitHub's command line, unless a test brings its own.
process.env.GH_PATH = join(root, 'not-installed')
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

let folders = 0
const nextPath = (name) => join(root, `${name}-${++folders}`)

export function newFolder(name = 'folder') {
  const folder = nextPath(name)
  mkdirSync(folder)
  return folder
}

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

export function write(folder, file, text) {
  writeFileSync(join(folder, file), text)
  return join(folder, file)
}

/** Read from .git directly: starting Git takes about 70 ms on Windows, and the tests need this a lot. */
const inGit = (folder, ...path) => readFileSync(join(folder, '.git', ...path), 'utf8').trim()
const branchOf = (folder) => inGit(folder, 'HEAD').replace('ref: refs/heads/', '')

export function commit(folder, file, text) {
  write(folder, file, text)
  git(folder, 'add', file)
  git(folder, 'commit', '-qm', `Change ${file}`)
  return inGit(folder, 'refs', 'heads', branchOf(folder))
}

let template
/** Built once and then copied, because Git is slow to start on Windows. */
function templateProject() {
  if (template) return template
  const folder = newFolder('template')
  git(folder, 'init', '-qb', 'main')
  writeFileSync(
    join(folder, '.git', 'config'),
    `${inGit(folder, 'config')}\n[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n`
  )
  commit(folder, 'app.js', 'export const answer = 41\n')
  const bare = nextPath('template-remote')
  git(root, 'clone', '-q', '--bare', folder, bare)
  return (template = { folder, bare })
}

/** A project with one commit on main. `remote` adds a bare repository to push to. */
export function newProject({ remote = true } = {}) {
  const { folder: from, bare } = templateProject()
  const folder = nextPath('project')
  cpSync(from, folder, { recursive: true })
  if (remote) {
    const url = nextPath('remote')
    cpSync(bare, url, { recursive: true })
    writeFileSync(
      join(folder, '.git', 'config'),
      `${inGit(folder, 'config')}\n[remote "origin"]\n\turl = ${url.replaceAll('\\', '/')}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
    )
    // What a fetch would leave behind.
    const main = inGit(folder, 'refs', 'heads', 'main')
    mkdirSync(join(folder, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(join(folder, '.git', 'refs', 'remotes', 'origin', 'main'), `${main}\n`)
    writeFileSync(join(folder, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n')
  }
  return folder
}

/** Starts a branch, commits a change and pushes it, as a lead does. */
export function work(folder, text = 'export const answer = 42\n', { push = true } = {}) {
  if (branchOf(folder) === 'main') git(folder, 'switch', '-qc', 'feature')
  const id = commit(folder, 'app.js', text)
  if (push && inGit(folder, 'config').includes('[remote')) git(folder, 'push', '-qu', 'origin', 'feature')
  return id
}

export const user = (text) => ({ kind: 'message', role: 'user', text })
export const assistant = (text) => ({ kind: 'message', role: 'assistant', text })
/** A chat's newest 100 entries are all Orca shows, so this many push everything before them out of sight. */
export const tools = (count) => Array.from({ length: count }, () => ({ kind: 'tool', name: 'shell' }))

/**
 * `answer(text, chat)` decides what a chat says to a message: a string, or an object with some of
 * reply, outcome, turn, working, blockedOn, or a whole `wait` result with its status.
 */
export function fakeOrca(answer = () => 'Fine.') {
  const chats = new Map()
  const requests = new Map()
  const orca = {
    answer,
    chats,
    /** @type {{ id: string, agent: string, workspace: string, prompt: string, focus: boolean }[]} */
    launched: [],
    sent: [],
    installed: ['claude', 'codex'],
    /** Which chat can't open: 1 is the first. */
    failToLaunch: 0,
    /** 'before' or 'after' the next message arrives. */
    crash: '',
    isTemporary: (error) => error.code === 'runtime_unavailable',
    isGone: (error) => error.code === 'agent_unknown',
    installedAgents: async () => orca.installed,
    async launchChat({ agent, workspace, prompt, focus }) {
      if (orca.failToLaunch === chats.size + 1) throw new Error(`${agent} can't open`)
      const id = `${agent}-${chats.size + 1}`
      chats.set(id, { id, agent, prompt, state: 'done', limited: false, entries: [user(prompt), assistant(`${id}: my own take.`)] })
      orca.launched.push({ id, agent, workspace, prompt, focus })
      return id
    },
    async rename(id, name) {
      chats.get(id).name = name
    },
    async send(id, text) {
      if (chats.get(id).isGone) throw gone()
      const { crash } = orca
      orca.crash = ''
      if (crash === 'before') throw new Error('died before sending')
      orca.sent.push({ id, text })
      const requestId = `request-${orca.sent.length}`
      const chat = chats.get(id)
      chat.entries.push(user(text))
      requests.set(requestId, { chat, text, at: chat.entries.length })
      if (crash === 'after') {
        // The answer comes anyway. Only the command that asked is gone.
        await orca.wait(requestId)
        throw new Error('died after sending')
      }
      return requestId
    },
    async wait(requestId) {
      const request = requests.get(requestId)
      if (request.ended) return request.ended
      const said = await orca.answer(request.text, request.chat)
      const result = typeof said === 'string' ? { reply: said } : said
      if (result.reply) request.chat.entries.splice(request.at, 0, assistant('Looking at it.'), assistant(result.reply))
      if (result.status) return result
      if (result.working || result.blockedOn) return { status: 'timed_out', stage: 'turn_running', blockedOn: result.blockedOn }
      request.ended = { status: 'done', turn: result.turn ?? 'own', outcome: result.outcome ?? 'success' }
      return request.ended
    },
    async read(id) {
      const { entries, state, limited, isGone } = chats.get(id)
      if (isGone) throw gone()
      return { entries: entries.slice(-100), state, limited: limited || entries.length > 100 }
    }
  }
  return orca
}

const gone = () => Object.assign(new Error('No agent with this ID.'), { code: 'agent_unknown' })

/** An Orca whose first answer to `method` arrives late: `meanwhile` happens before it, and can replace it. */
export function lateBy(orca, method, meanwhile) {
  let isFirst = true
  return {
    ...orca,
    async [method](...args) {
      const old = await orca[method](...args)
      if (!isFirst) return old
      isFirst = false
      const other = await meanwhile()
      return typeof other === 'object' ? other : old
    }
  }
}

/** The verdict line a well-behaved reviewer copies from the request it got. */
export const verdict = (kind, text) => text.match(new RegExp(`^VERDICT: ${kind} .*$`, 'm'))[0]
export const approve = (text) => `Tried three things, all fine.\n\n${verdict('APPROVE', text)}`
export const block = (text) => `B1, app.js:1: it returns the wrong answer.\n\n${verdict('BLOCK', text)}`

/** A started run. Plan runs need no repository, so they're the quick way to test the talking. */
export async function newRun({ orca = fakeOrca(), goal = 'plan', reviewers = 1, lead = 'claude', workspace = newFolder(), ...rest } = {}) {
  const { id } = await startRun({ task: 'Fix the answer', lead, reviewers, goal, workspace, ...rest }, { orca })
  return { id, orca, workspace }
}
