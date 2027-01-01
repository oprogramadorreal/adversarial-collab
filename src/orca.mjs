// Every call to Orca goes through this file, so an Orca update has one place to break.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pluginKey } from './install.mjs'

export class OrcaError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'OrcaError'
    this.code = code
    this.data = data
  }
}

/**
 * Chats get the exact path in ORCA_CLI_COMMAND. A plugin's worker doesn't, but the program that runs it is
 * Orca's own, and the command line is in the same app. On a Mac that program is a helper deep inside the app.
 * The last two places are for a plain terminal.
 */
export function orcaExecutable({ env = process.env, platform = process.platform, program = process.execPath } = {}) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND
  // On Linux, plain `orca` is usually the screen reader.
  const name = { win32: 'orca.exe', linux: 'orca-ide' }[platform] ?? 'orca'
  const resources = [
    env.ORCA_APP_RESOURCES_PATH,
    join(dirname(program), 'resources'),
    join(program.split(/[\\/]Contents[\\/]/)[0], 'Contents', 'Resources'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources'),
    '/Applications/Orca.app/Contents/Resources'
  ]
  return resources.filter(Boolean).map((folder) => join(folder, 'bin', name)).find((file) => existsSync(file)) ?? name
}

const SANDBOXED =
  "Your sandbox blocked the connection to Orca. Run the same command again outside of it, with escalated permissions."

/** Values go as --flag=value, which is safe for any text, including text that starts with dashes. */
function call(args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const options = {
      // Not the project folder: a sandboxed Orca leaves a debug.log wherever it runs.
      cwd: tmpdir(),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true
    }
    execFile(orcaExecutable(), [...args, '--json'], options, (error, stdout, stderr) => {
      const reply = parse(stdout)
      if (reply?.ok) return resolve(reply.result)
      if (reply?.error) {
        const { code, message, data } = reply.error
        return reject(new OrcaError(code, code === 'runtime_access_denied' ? SANDBOXED : message, data))
      }
      if (error?.code === 'ENOENT') {
        return reject(new OrcaError('orca_not_found', "Can't find Orca's command line. Is Orca installed?"))
      }
      if (error?.code === 'EPERM' || error?.code === 'EACCES') {
        return reject(new OrcaError('runtime_access_denied', SANDBOXED))
      }
      if (error?.killed) return reject(new OrcaError('timeout', "Orca didn't answer in time."))
      const detail = `${stderr || stdout || error?.message || ''}`.trim().slice(0, 400)
      reject(new OrcaError('orca_failed', `Orca gave an answer I can't read. ${detail}`))
    })
  })
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Orca is briefly unreachable while it restarts or is very busy, and a chat while it opens or closes. */
const TEMPORARY = ['runtime_unavailable', 'runtime_timeout', 'timeout', 'agent_unavailable', 'agent_session_ownership_unknown']
export const isTemporary = (error) => TEMPORARY.includes(error?.code)

/**
 * Whether an agent can be working although its launch ended with this error. Orca says so itself when it isn't sure.
 * Everything else that it says is a refusal, and then nothing opened.
 */
export const mayHaveOpened = (error) => isTemporary(error) || ['agent_session_operation_unknown', 'prompt_unconfirmed', 'not_a_chat', 'orca_failed'].includes(error?.code)

/** The chat no longer exists. One with a closed tab still does. */
export const isGone = (error) => error?.code === 'agent_unknown'

/** It never was one in Orca, like when somebody runs the commands in another terminal. */
export const isNoChat = (error) => error?.code === 'agent_invalid_id'

/** Orca also says that about a chat that's fine, when it can't open its records. So it has to say it three times. */
async function callChat(args, timeoutMs) {
  for (let triesLeft = 2; ; triesLeft--) {
    try {
      return await call(args, timeoutMs)
    } catch (error) {
      if (!isGone(error) || !triesLeft) throw error
      await sleep(1000)
    }
  }
}

/**
 * Antigravity runs a /command anywhere in a message, also when the text only talks about it. An invisible
 * character after the slash prevents that, and Antigravity takes it out before the model reads the text. Orca
 * does the same with what it adds to a chat. A path has more slashes, so it stays as it is.
 */
const asText = (agent, text) => (agent === 'antigravity' ? text.replace(/(^|\s)\/(?=[^\s/]+(?!\S))/g, '$1/\u200B') : text)

/** Opens an agent as a chat tab and gives it its first message, if there is one. Orca only takes an effort together with a model. */
export async function launchChat({ agent, workspace, prompt, model, effort, focus = false }) {
  const args = ['agent', 'launch', `--agent=${agent}`, '--surface=chat', `--worktree=${workspace}`]
  if (prompt) args.push(`--prompt=${asText(agent, prompt)}`)
  if (model) args.push(`--model=${model}`)
  if (model && effort) args.push(`--effort=${effort}`)
  if (focus) args.push('--focus')
  let result
  try {
    result = await call(args, 90_000)
  } catch (error) {
    // Orca started it but the answer got lost. With this ID it reports that launch, never a second one.
    const operationId = error.data?.operationId
    if (!operationId) throw error
    result = await call([...args, `--retry-launch=${operationId}`], 90_000)
  }
  const { outcome, receipt } = result
  if (outcome.kind !== 'structured') {
    throw new OrcaError('not_a_chat', `Orca opened a terminal instead of a chat: ${receipt.detail}`)
  }
  if (result.prompt?.outcome === 'not-delivered') await send(outcome.sessionId, prompt, agent)
  if (result.prompt?.outcome === 'unconfirmed') {
    throw new OrcaError('prompt_unconfirmed', "Orca restarted while opening the chat and can't say if its first message arrived. Look at the new tab.")
  }
  return outcome.sessionId
}

/** Puts a message in a chat, behind whatever it's doing now. `agent` is who works in that chat. Returns the ID to wait on. */
export async function send(sessionId, text, agent) {
  const args = ['agent', 'send', `--id=orca_session_id:${sessionId}`, `--text=${asText(agent, text)}`]
  try {
    return (await callChat(args, 60_000)).receipt.requestId
  } catch (error) {
    // Same idea: this ID replays the first send and can't send twice.
    const requestId = error.data?.orchestrationRequestId
    if (!requestId || error.data.effectsApplied === false) throw error
    try {
      return (await call([...args, `--retry-request=${requestId}`], 60_000)).receipt.requestId
    } catch (failed) {
      // It only says that the replay did nothing. The first send can have arrived all the same.
      throw new OrcaError(failed.code, failed.message, { ...failed.data, effectsApplied: undefined })
    }
  }
}

/**
 * Waits for the turn that took a message.
 * `status` is done, timed_out, unproven, fenced or refused; `blockedOn` says it needs a person.
 */
export const wait = (requestId, seconds) =>
  call(['agent', 'wait', `--request-id=${requestId}`, `--timeout=${seconds}`], (seconds + 30) * 1000)

/** The newest entries of a chat, oldest first. */
export const read = (sessionId, limit = 100) =>
  callChat(['agent', 'read', `--id=orca_session_id:${sessionId}`, `--limit=${limit}`])

export const rename = (sessionId, name) => call(['chat', 'rename', `--session=${sessionId}`, `--name=${name}`])

/** Every open agent, with its state: working, blocked, waiting or done. */
export const agents = async () => (await call(['agent', 'list'])).agents

/** Shows the panel in the right sidebar. */
export const openPanel = () => call(['plugin', 'open', pluginKey, '--panel=collab'])

/**
 * The models an agent offers. `isDefault` is the one that a new chat in this workspace gets when nobody chooses.
 * `ultracode` says if it can be turned on without changing the effort.
 */
export async function models(agent, workspace) {
  const { models, listingNamesConfiguredModel } = await call(['agent', 'models', `--agent=${agent}`, `--worktree=${workspace}`], 25_000)
  return models.map(({ id, label, isDefault, efforts, chatEfforts = [], ultracodeAtAnyLevel }) => ({
    id,
    label,
    isDefault: Boolean(isDefault && listingNamesConfiguredModel),
    efforts: efforts.map(({ value, label }) => ({ value, label })),
    ultracode: Boolean(ultracodeAtAnyLevel && chatEfforts.some(({ value }) => value === 'ultracode'))
  }))
}

export const installedAgents = async () => (await call(['agent', 'installed'])).agents.map((agent) => agent.id)
