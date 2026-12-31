// The real command line, with Node standing in for orca.exe: a preloaded script answers for it.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { newFolder, write } from './helpers.mjs'
import * as orca from '../src/orca.mjs'
import { loadRun } from '../src/store.mjs'

const folder = newFolder()
const answers = join(folder, 'answers.json')
const calls = join(folder, 'calls.jsonl')
const stub = join(folder, 'stub.cjs')
writeFileSync(
  stub,
  `const fs = require('fs')
if (process.env.STUB_ANSWERS && process.argv.includes('--json')) {
  const args = process.argv.slice(2)
  fs.appendFileSync(process.env.STUB_CALLS, JSON.stringify(args) + '\\n')
  const answers = JSON.parse(fs.readFileSync(process.env.STUB_ANSWERS, 'utf8'))
  const answer = answers.shift()
  fs.writeFileSync(process.env.STUB_ANSWERS, JSON.stringify(answers))
  fs.writeSync(1, typeof answer === 'string' ? answer : JSON.stringify(answer))
  process.exit(answer.ok ? 0 : 1)
}`
)
Object.assign(process.env, {
  ORCA_CLI_COMMAND: process.execPath,
  NODE_OPTIONS: `--require=${JSON.stringify(stub.replaceAll('\\', '/'))}`,
  STUB_ANSWERS: answers,
  STUB_CALLS: calls
})

const ok = (result) => ({ ok: true, result })
const failed = (code, message, data) => ({ ok: false, error: { code, message, data } })
const reply = (...list) => writeFileSync(answers, JSON.stringify(list))
const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
const chat = (prompt = { outcome: 'journaled' }) => ok({ outcome: { kind: 'structured', sessionId: 'chat-1' }, receipt: { detail: '' }, prompt })
const accepted = (requestId) => ok({ status: 'accepted', receipt: { requestId } })

beforeEach(() => writeFileSync(calls, ''))

const AWKWARD = 'Say "hi" to %PATH% & $HOME\\\n\n--focus `x` \'y\' <tag> | ^ ! çãé 日本 🙂 "C:\\dir\\" \\\\srv\\'

test('any text arrives as it was written', async () => {
  reply(chat())
  assert.equal(await orca.launchChat({ agent: 'codex', workspace: 'path:C:\\my dir\\', prompt: AWKWARD, focus: true }), 'chat-1')
  const [args] = called()
  assert.ok(args.includes(`--prompt=${AWKWARD}`))
  assert.ok(args.includes('--worktree=path:C:\\my dir\\'))
  assert.ok(args.includes('--surface=chat') && args.includes('--focus'))

  reply(accepted('request-1'))
  assert.equal(await orca.send('chat-1', AWKWARD), 'request-1')
  assert.ok(called()[1].includes(`--text=${AWKWARD}`))
})

test('Antigravity gets a /command in a text as a text, and everything else as it was written', async () => {
  const text = 'See /grill-me, or\n/goal and "/plan".\nNot: C:/a/b, /usr/bin, a/b, 1 / 2, https://example.com/x, src/**/*.ts /'
  const plain = text.replace('/grill-me', '/\u200Bgrill-me').replace('/goal', '/\u200Bgoal')
  reply(chat({ outcome: 'not-delivered' }), accepted('request-1'), accepted('request-2'))
  await orca.launchChat({ agent: 'antigravity', workspace: 'id:x', prompt: text })
  await orca.send('chat-1', text, 'antigravity')
  assert.deepEqual(called().map((args) => args.find((arg) => /^--(prompt|text)=/.test(arg))), [`--prompt=${plain}`, `--text=${plain}`, `--text=${plain}`])
  // The others only run one at the start of a message, and this plugin turns Ultracode on with that.
  for (const agent of ['claude', 'codex', undefined]) {
    reply(accepted('request-3'))
    await orca.send('chat-1', text, agent)
    assert.ok(called().at(-1).includes(`--text=${text}`), agent)
  }
})

test('a model and an effort reach the chat, and an effort alone does not', async () => {
  const launch = async (more) => {
    reply(chat())
    await orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: 'Hi', ...more })
    return called().at(-1).filter((arg) => /^--(model|effort)/.test(arg))
  }
  assert.deepEqual(await launch({ model: 'opus', effort: 'high' }), ['--model=opus', '--effort=high'])
  assert.deepEqual(await launch({ model: 'opus', effort: '' }), ['--model=opus'])
  assert.deepEqual(await launch({ effort: 'high' }), [])
})

test('a chat can open without a first message', async () => {
  reply(chat())
  await orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: '' })
  assert.ok(!called()[0].some((arg) => arg.startsWith('--prompt')))
})

test('Ultracode is only offered where it leaves the effort alone', async () => {
  const ultracode = async (more) => {
    reply(ok({ models: [{ id: 'opus', label: 'Opus', efforts: [], ...more }] }))
    return (await orca.models('claude', 'id:x'))[0].ultracode
  }
  const chatEfforts = [{ value: 'ultracode' }]
  assert.equal(await ultracode({ chatEfforts, ultracodeAtAnyLevel: true }), true)
  assert.equal(await ultracode({ chatEfforts }), false)
  assert.equal(await ultracode({ chatEfforts: [{ value: 'other' }], ultracodeAtAnyLevel: true }), false)
  assert.equal(await ultracode({ ultracodeAtAnyLevel: true }), false)
})

test('the default model is only named when Orca is sure of it', async () => {
  const listed = { id: 'opus', label: 'Opus', isDefault: true, efforts: [{ value: 'high', label: 'High', description: 'x' }], chatEfforts: [{ value: 'ultracode' }], ultracodeAtAnyLevel: true }
  reply(ok({ models: [listed], listingNamesConfiguredModel: true }), ok({ models: [listed] }))
  assert.deepEqual(await orca.models('claude', 'id:x'), [{ id: 'opus', label: 'Opus', isDefault: true, efforts: [{ value: 'high', label: 'High' }], ultracode: true }])
  assert.deepEqual(called()[0], ['models', '--agent=claude', '--worktree=id:x', '--json'])
  assert.equal((await orca.models('claude', 'id:x'))[0].isDefault, false)
})

test('a lost answer is looked up, never sent again', async () => {
  reply(failed('agent_session_operation_unknown', 'lost', { operationId: 'op-1' }), chat())
  assert.equal(await orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: 'Hi' }), 'chat-1')
  const [first, second] = called()
  assert.deepEqual(second, [...first.slice(0, -1), '--retry-launch=op-1', '--json'])

  reply(failed('runtime_timeout', 'lost', { orchestrationRequestId: 'request-7' }), accepted('request-7'))
  assert.equal(await orca.send('chat-1', 'Hi'), 'request-7')
  assert.ok(called()[3].includes('--retry-request=request-7'))
})

test('a failed look-up says nothing about the first send', async () => {
  reply(failed('runtime_timeout', 'lost', { orchestrationRequestId: 'request-7' }), failed('retry_not_replayable', 'No receipt.', { effectsApplied: false }))
  await assert.rejects(orca.send('chat-1', 'Hi'), (error) => error.code === 'retry_not_replayable' && error.data.effectsApplied === undefined)
  reply(failed('agent_session_unsupported', 'Not here.', { orchestrationRequestId: 'request-8', effectsApplied: false }))
  await assert.rejects(orca.send('chat-1', 'Hi'), (error) => error.data.effectsApplied === false)
})

test('a clear refusal is not retried', async () => {
  reply(failed('agent_session_unsupported', 'Not here.'))
  await assert.rejects(orca.send('chat-1', 'Hi'), { code: 'agent_session_unsupported', message: 'Not here.' })
  assert.equal(called().length, 1)
})

test('a chat is only gone when Orca says it three times', async () => {
  const unknown = failed('agent_unknown', 'No such agent.')
  reply(unknown, unknown, accepted('request-1'))
  assert.equal(await orca.send('chat-1', 'Hi'), 'request-1')
  reply(unknown, unknown, unknown)
  await assert.rejects(orca.read('chat-1'), { code: 'agent_unknown' })
  assert.equal(called().length, 6)
})

test('a first message that did not arrive is sent on its own', async () => {
  reply(chat({ outcome: 'not-delivered' }), accepted('request-1'))
  await orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: 'Hi' })
  assert.ok(called()[1].includes('send') && called()[1].includes('--text=Hi'))
  reply(chat({ outcome: 'unconfirmed' }))
  await assert.rejects(orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: 'Hi' }), /Look at the new tab/)
})

test('problems are put in words', async () => {
  reply(ok({ outcome: { kind: 'terminal', handle: 't' }, receipt: { detail: 'Chats are off.' } }))
  await assert.rejects(orca.launchChat({ agent: 'claude', workspace: 'id:x', prompt: 'Hi' }), /terminal instead of a chat: Chats are off/)
  reply(failed('runtime_access_denied', 'EPERM'))
  await assert.rejects(orca.agents(), /Run the same command again outside of it, with escalated permissions/)
  reply('not json')
  await assert.rejects(orca.agents(), /an answer I can't read\. not json/)
  process.env.ORCA_CLI_COMMAND = join(folder, 'missing.exe')
  await assert.rejects(orca.agents(), /Can't find Orca's command line/)
  process.env.ORCA_CLI_COMMAND = process.execPath
})

test('a chat can start a task and say how many review it, or who', async () => {
  const brief = write(folder, 'brief.md', 'Fix it')
  const installed = ok({ agents: ['claude', 'codex', 'antigravity'].map((id) => ({ id })) })
  const start = async (me, ...more) => {
    writeFileSync(calls, '')
    reply(ok({ agents: [{ orcaSessionId: 'me', agent: me, worktreeId: `repo::${folder}` }] }), installed, ...[1, 2].flatMap(() => [chat(), ok({})]))
    const collab = fileURLToPath(new URL('../collab.mjs', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, [collab, 'start', '--brief', brief, '--goal', 'plan', ...more], { env: { ...process.env, ORCA_AGENT_SESSION_ID: 'me' } })
    const { lead, reviewers } = loadRun(stdout.match(/ ask (\S+) <file>/)[1])
    assert.deepEqual([lead.agent, lead.sessionId], [me, 'me'])
    const launched = called().filter(([command]) => command === 'launch').map((args) => args.find((arg) => arg.startsWith('--agent=')).slice(8))
    assert.deepEqual(launched, reviewers.map(({ agent }) => agent))
    return { launched, stdout }
  }
  const { launched, stdout } = await start('claude', '--reviewers', 'antigravity,codex')
  assert.deepEqual(launched, ['antigravity', 'codex'])
  assert.match(stdout, /^The reviewers are open\.[^]*- Reviewer A is Antigravity\.[^]*- Reviewer B is Codex\./)
  assert.deepEqual((await start('antigravity', '--reviewers', 'Codex')).launched, ['codex'])
  assert.deepEqual((await start('claude', '--reviewers', '2')).launched, ['codex', 'codex'])
  assert.deepEqual((await start('claude')).launched, ['codex'])
  await assert.rejects(start('codex', '--reviewers', 'claude,codex'), /Codex leads this task, so it can't review it too/)
  await assert.rejects(start('codex', '--reviewers', 'gemini'), /no agent called "gemini"/)
  await assert.rejects(start('codex', '--reviewers', '3'), /Choose 1 or 2 reviewers/)
})

test("the worker finds the command line in the app it's running in", () => {
  const apps = {
    win32: ['Orca.exe', 'resources/bin/orca.exe'],
    linux: ['orca-ide', 'resources/bin/orca-ide'],
    darwin: ['Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', 'Contents/Resources/bin/orca']
  }
  for (const [platform, [program, commandLine]] of Object.entries(apps)) {
    const app = newFolder('app')
    const file = join(app, commandLine)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    assert.equal(orca.orcaExecutable({ env: {}, platform, program: join(app, program) }), file)
    // Orca can also run it with a program from another folder, and then says where the app is.
    const env = { ORCA_APP_RESOURCES_PATH: dirname(dirname(file)) }
    assert.equal(orca.orcaExecutable({ env, platform, program: join(folder, 'orca-runtime') }), file)
  }
  assert.equal(orca.orcaExecutable({ env: {}, platform: 'linux', program: join(folder, 'node') }), 'orca-ide')
})

test('the panel opens by the name Orca gives this copy', async () => {
  reply(ok({}))
  await orca.openPanel()
  assert.deepEqual(called()[0], ['open', 'local.adversarial-collab', '--panel=collab', '--json'])
})

test('an outage is temporary, and a chat that no longer exists is gone', () => {
  const kindOf = (error) => [orca.isTemporary(error) && 'temporary', orca.isGone(error) && 'gone'].filter(Boolean).join()
  assert.equal(kindOf(new orca.OrcaError('runtime_unavailable', '')), 'temporary')
  assert.equal(kindOf(new orca.OrcaError('agent_unknown', '')), 'gone')
  // The message may have arrived. Only the chat can tell.
  assert.equal(kindOf(new orca.OrcaError('operation_unknown', '')), '')
  assert.equal(kindOf(new Error('x')), '')
})
