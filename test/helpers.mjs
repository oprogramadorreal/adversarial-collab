// A stand-in for Orca, and real Git repositories in a temporary folder.
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after } from 'node:test'
import { mayHaveOpened } from '../src/orca.mjs'
import { startRun } from '../src/start.mjs'

const root = mkdtempSync(join(tmpdir(), 'collab-test-'))
// The tests get a home folder of their own.
process.env.HOME = process.env.USERPROFILE = join(root, 'home')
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

/** Does something as on a computer where no program can be found. */
export async function withoutPrograms(action) {
  const { PATH } = process.env
  process.env.PATH = newFolder('no-programs')
  try {
    return await action()
  } finally {
    process.env.PATH = PATH
  }
}

/**
 * From now on, SSH knows these names and where they lead. Without any, its settings can't be read. Git for Windows can
 * insist on its own SSH, which finds them in the tests' home folder. Anywhere else a script takes its place.
 */
export function fakeSsh(hosts) {
  const [folder, settings] = [newFolder('ssh'), join(process.env.HOME, '.ssh')]
  const known = Object.entries(hosts ?? {})
  mkdirSync(settings, { recursive: true })
  write(settings, 'config', hosts ? known.map(([name, host]) => `Host ${name}\n  HostName ${host}\n`).join('') : 'Nonsense yes\n')
  const answers = known.map(([name, host]) => `[ "$*" = "-G ${name}" ] && echo "hostname ${host}" && exit 0`)
  chmodSync(write(folder, 'ssh', ['#!/bin/sh', ...answers, 'exit 255', ''].join('\n')), 0o755)
  process.env.PATH = `${folder}${delimiter}${process.env.PATH}`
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

/** A folder that isn't a repository, with these projects inside, by their path. */
export function folderWith(projects) {
  const folder = newFolder('many')
  for (const [path, project] of Object.entries(projects)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    renameSync(project, join(folder, path))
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

/**
 * From now on, Node stands in for GitHub's command line: a preloaded script gives the answers that a
 * project has in .git. One without them isn't on GitHub.
 */
export function fakeGitHub() {
  const script = write(
    newFolder(),
    'gh.cjs',
    `const { argv } = process
const { existsSync, readFileSync, writeSync } = require('fs')
const isList = argv.includes('--head')
const isView = argv.includes('view')
if (isList || isView || argv.includes('--hostname')) {
  const fail = (text) => {
    writeSync(2, text)
    process.exit(1)
  }
  if (existsSync('.git/gh-fails')) fail(readFileSync('.git/gh-fails', 'utf8'))
  if (!existsSync('.git/github')) fail('none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use "gh auth login"')
  const { pullRequests, compared } = JSON.parse(readFileSync('.git/github', 'utf8'))
  const branch = argv[argv.indexOf('--head') + 1]
  // One with isElsewhere is in a repository where gh doesn't look on its own.
  const listed = () => pullRequests.filter(({ headRefName, isElsewhere }) => headRefName === branch && !isElsewhere)
  const shown = () => ({ state: 'OPEN', ...(pullRequests.find(({ url }) => argv.includes(url)) ?? { state: 'CLOSED' }) })
  const said = isList || isView ? JSON.stringify(isList ? listed() : shown()) : compared[argv.find((arg) => arg.startsWith('repos/'))]
  if (!said) fail('gh: Bad credentials (HTTP 401)\\nTry authenticating with:  gh auth login')
  writeSync(1, said)
  process.exit(0)
}`
  )
  Object.assign(process.env, { GH_PATH: process.execPath, NODE_OPTIONS: `--require=${JSON.stringify(script.replaceAll('\\', '/'))}` })
}

/** A pushed branch that was made from a release branch. `has` sets its pull requests on GitHub. */
export function projectOnGitHub() {
  const folder = newProject()
  const main = git(folder, 'rev-parse', 'HEAD')
  git(folder, 'switch', '-qc', 'release/1.0')
  const release = commit(folder, 'release.js', 'x\n')
  git(folder, 'switch', '-qc', 'feature')
  const id = work(folder)
  const link = 'https://github.com/a/b/pull/1'
  const [login, name] = git(folder, 'remote', 'get-url', 'origin').split('/').slice(-2)
  const compared = { [`repos/a/b/compare/release%2F1.0...${id}`]: release, [`repos/a/b/compare/main...${id}`]: main, [`repos/${login}/${name}`]: `${login}/${name}` }
  const has = (...some) => {
    const pullRequests = some.map((more) => ({ url: link, headRefName: 'feature', headRefOid: id, baseRefName: 'release/1.0', headRepository: { name }, headRepositoryOwner: { login }, ...more }))
    write(folder, '.git/github', JSON.stringify({ pullRequests, compared }))
  }
  return { folder, main, release, link, compared, has }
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
    /** @type {{ id: string, agent: string, workspace: string, prompt: string, model?: string, effort?: string, focus: boolean }[]} */
    launched: [],
    sent: [],
    /** Claude Code's own commands, which aren't messages. `answerCommand` is like `answer`. */
    commands: [],
    answerCommand: (text) => (text.endsWith(' off') ? 'Ultracode off. Effort stays high.' : ULTRACODE_ON),
    /** Without Antigravity, as on most computers. */
    installed: ['claude', 'codex'],
    /** Which chat can't open: 1 is the first. */
    failToLaunch: 0,
    /** 'before' or 'after' the next message arrives. */
    crash: '',
    isTemporary: (error) => error.code === 'runtime_unavailable',
    mayHaveOpened,
    isGone: (error) => error.code === 'agent_unknown',
    isNoChat: (error) => error.code === 'agent_invalid_id',
    /** The open tabs. A test closes one with `isClosed`. */
    agents: async () => [...chats.values()].filter(({ isClosed }) => !isClosed).map(({ id, agent, state, worktreeId, title }) => ({ orcaSessionId: id, agent, state, worktreeId, title })),
    installedAgents: async () => orca.installed,
    models: async (agent) => MODELS[agent],
    async launchChat({ agent, workspace, prompt, model, effort, focus }) {
      if (orca.failToLaunch === chats.size + 1) throw new Error(`${agent} can't open`)
      const id = `${agent}-${chats.size + 1}`
      chats.set(id, { id, agent, prompt, state: 'done', limited: false, entries: prompt ? [user(prompt), assistant(`${id}: my own take.`)] : [] })
      orca.launched.push({ id, agent, workspace, prompt, model, effort, focus })
      return id
    },
    async rename(id, name) {
      chats.get(id).name = name
    },
    async send(id, text, agent) {
      if (chats.get(id).isGone) throw gone()
      const chat = chats.get(id)
      if (agent && agent !== chat.agent) throw new Error(`${id} isn't ${agent}`)
      if (text.startsWith('/')) {
        orca.commands.push({ id, text })
        chat.entries.push(user(text))
        requests.set(`command-${orca.commands.length}`, { chat, text, at: chat.entries.length })
        return `command-${orca.commands.length}`
      }
      if (!chat.prompt) {
        // It was opened without a prompt, so this is it.
        chat.prompt = orca.launched.find((launched) => launched.id === id).prompt = text
        chat.entries.push(user(text), assistant(`${id}: my own take.`))
        return 'prompt'
      }
      const { crash } = orca
      orca.crash = ''
      if (crash === 'before') throw new Error('died before sending')
      orca.sent.push({ id, text, agent })
      const requestId = `request-${orca.sent.length}`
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
      const isCommand = request.text.startsWith('/')
      const said = await (isCommand ? orca.answerCommand : orca.answer)(request.text, request.chat)
      const result = typeof said === 'string' ? { reply: said } : said
      if (result.reply) request.chat.entries.splice(request.at, 0, ...(isCommand ? [] : [assistant('Looking at it.')]), assistant(result.reply))
      if (result.status) return result
      if (result.working || result.blockedOn) return { status: 'timed_out', stage: 'turn_running', blockedOn: result.blockedOn }
      request.ended = { status: 'done', turn: result.turn ?? 'own', outcome: result.outcome ?? 'success' }
      return request.ended
    },
    async read(id) {
      if (!chats.has(id)) throw Object.assign(new Error('This is not an Orca session ID.'), { code: 'agent_invalid_id' })
      const { entries, state, limited, isGone } = chats.get(id)
      if (isGone) throw gone()
      return { entries: entries.slice(-100), state, limited: limited || entries.length > 100 }
    }
  }
  return orca
}

const levels = (...values) => values.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }))
export const MODELS = {
  claude: [
    { id: 'opus', label: 'Opus 5.6', isDefault: true, efforts: levels('medium', 'high', 'max'), ultracode: true },
    { id: 'haiku', label: 'Haiku 4.5', isDefault: false, efforts: [], ultracode: false }
  ],
  codex: [
    { id: 'astra', label: 'GPT-6.3-Astra', isDefault: true, efforts: levels('low', 'high', 'ultra'), ultracode: false },
    { id: 'luna', label: 'GPT-6-Luna', isDefault: false, efforts: levels('low', 'high'), ultracode: false }
  ],
  antigravity: [
    { id: 'neon', label: 'Gemini Neon', isDefault: true, efforts: levels('low', 'medium', 'high'), ultracode: false },
    { id: 'carbon', label: 'Gemini Carbon', isDefault: false, efforts: levels('low', 'medium', 'high'), ultracode: false }
  ]
}

/** An Orca that can also start Antigravity. */
export const withAntigravity = (orca = fakeOrca()) => Object.assign(orca, { installed: ['claude', 'codex', 'antigravity'] })
/** Everybody who can work together, as [lead, reviewers]. */
export const TEAMS = ['claude', 'codex', 'antigravity'].flatMap((lead, _, all) => {
  const others = all.filter((agent) => agent !== lead)
  return [...others.map((A) => [A]), ...others.flatMap((A) => others.map((B) => [A, B]))].map((reviewers) => [lead, reviewers])
})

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

/** What Claude Code really says to `/effort ultracode`. */
export const ULTRACODE_ON = 'Ultracode on (this session only): dynamic workflows on every task. Effort stays high.'
