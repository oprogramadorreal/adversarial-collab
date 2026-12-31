// The copies that Orca installs from GitHub, and the slash command.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs, { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeOrca, newFolder, withAntigravity } from './helpers.mjs'
import { addCommand, hasCommand, helperPath, pluginKey, removeCommand } from '../src/install.mjs'
import { startRun } from '../src/start.mjs'

const repository = dirname(dirname(fileURLToPath(import.meta.url)))
/** Without Antigravity. */
const BOTH = ['claude', 'codex']
const ALL = [...BOTH, 'antigravity']
const commandFiles = (home) => ['.agents', '.claude'].map((folder) => join(home, folder, 'skills', 'adversarial-collab', 'SKILL.md'))
/** What the agents of an installed plugin run. */
const commandOf = (home, owner = 'someone') => join(home, '.adversarial-collab', `${owner}.adversarial-collab`, 'collab.mjs')

/** Runs a command on a computer whose home folder is `home`. */
const run = (home, file, ...args) =>
  new Promise((resolve) => {
    // It has no Orca, so what's on this computer makes no difference.
    const env = { ...process.env, HOME: home, USERPROFILE: home, ORCA_CLI_COMMAND: join(home, 'not-installed') }
    execFile(process.execPath, [file, ...args], { env, encoding: 'utf8' }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, text: (stdout + stderr).trim() })
    )
  })

/** Orca's folder for this plugin. Each version is in a folder named after its content. */
function orcaPlugins(owner = 'someone') {
  const plugin = join(newFolder('plugins'), `${owner}.adversarial-collab`)
  const folderOf = (letter) => join(plugin, letter.repeat(64))
  return {
    folderOf,
    install(letter) {
      for (const name of ['collab.mjs', 'src', 'prompts']) cpSync(join(repository, name), join(folderOf(letter), name), { recursive: true })
      writeFileSync(join(plugin, 'current'), letter.repeat(64))
      return join(folderOf(letter), 'collab.mjs')
    },
    forgetCurrent: () => rmSync(join(plugin, 'current'))
  }
}

test('agents of an installed plugin always run the version that is installed now', async () => {
  const home = newFolder("somebody's home")
  const orca = orcaPlugins()
  const first = orca.install('a')
  assert.equal((await run(home, first, 'setup')).text, 'New Claude Code chats now have /adversarial-collab, and new Codex chats have $adversarial-collab.')
  const command = commandOf(home)
  for (const file of commandFiles(home)) assert.ok(readFileSync(file, 'utf8').includes(`node "${command.replaceAll('\\', '/')}" start --brief`))
  assert.deepEqual(await run(home, command, 'status'), { code: 0, text: 'There are no runs yet.' })

  // Open chats from before version 1.9 were told to use this.
  assert.match((await run(home, command, 'review', 'csv-1a2b', '--extra-rounds', '2')).text, /^There's no run called "csv-1a2b"/)
  assert.doesNotMatch((await run(home, command, 'help')).text, /extra-rounds/)

  const second = orca.install('b')
  writeFileSync(second, 'console.log("second version:", ...process.argv.slice(2))')
  assert.equal((await run(home, command, 'review', 'csv-1a2b')).text, 'second version: review csv-1a2b')

  // Orca only keeps the version before the current one.
  rmSync(orca.folderOf('a'), { recursive: true })
  assert.equal((await run(home, command, 'status')).text, 'second version: status')
})

test('without Orca\'s note about the current version, the last one that was used still runs', async () => {
  const home = newFolder('home')
  const orca = orcaPlugins()
  await run(home, orca.install('a'), 'setup')
  const command = commandOf(home)
  orca.forgetCurrent()
  assert.equal((await run(home, command, 'status')).text, 'There are no runs yet.')
  rmSync(orca.folderOf('a'), { recursive: true })
  const { code, text } = await run(home, command, 'status')
  assert.equal(code, 1)
  assert.match(text, /isn't installed in Orca any more/)
})

test('an installed plugin knows the name Orca gave it', async () => {
  const orca = orcaPlugins()
  orca.install('a')
  const code = `import { pluginKey } from '${pathToFileURL(join(orca.folderOf('a'), 'src', 'install.mjs'))}'; console.log(pluginKey)`
  assert.equal((await run(newFolder('home'), '--input-type=module', '--eval', code)).text, 'someone.adversarial-collab')
})

test('the plugin and a fork of it can be installed side by side', async () => {
  const home = newFolder('home')
  for (const [owner, letter] of [['someone', 'a'], ['other', 'b']]) {
    const command = orcaPlugins(owner).install(letter)
    await run(home, command, 'setup')
    writeFileSync(command, `console.log("the one from ${owner}")`)
  }
  assert.equal((await run(home, commandOf(home, 'someone'), 'status')).text, 'the one from someone')
  assert.equal((await run(home, commandOf(home, 'other'), 'status')).text, 'the one from other')
})

test('a home folder with a $ in its name works in every shell', async () => {
  const home = newFolder('home of $User')
  await run(home, orcaPlugins().install('a'), 'setup')
  const line = `node '${commandOf(home).replaceAll('\\', '/')}' start --brief`
  for (const file of commandFiles(home)) assert.ok(readFileSync(file, 'utf8').includes(line))
})

test('a copy that runs from its own folder is used directly', () => {
  assert.equal(helperPath(), join(repository, 'collab.mjs').replaceAll('\\', '/'))
  assert.equal(pluginKey, 'local.adversarial-collab')
})

// ---- The slash command ---------------------------------------------------------------------------

const [codex, claude] = commandFiles(homedir())
/** Antigravity's own folder for skills. `.gemini` alone can also be from Gemini's command line. */
const antigravity = join(homedir(), '.gemini', 'config', 'skills', 'adversarial-collab', 'SKILL.md')
const areThere = (...files) => files.map((file) => existsSync(file))
const startAnyRun = (orca = fakeOrca()) =>
  startRun({ task: 'x', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder() }, { orca })
const skillsOf = (file) => dirname(dirname(file))
beforeEach(() => {
  for (const file of [codex, claude]) {
    mkdirSync(dirname(skillsOf(file)), { recursive: true })
    rmSync(skillsOf(file), { recursive: true, force: true })
  }
  rmSync(join(homedir(), '.gemini'), { recursive: true, force: true })
})

test('the slash command can be added, kept up to date and removed', async () => {
  assert.equal(hasCommand(), false)
  addCommand(BOTH)
  assert.equal(hasCommand(), true)
  const text = readFileSync(claude, 'utf8')
  assert.equal(readFileSync(codex, 'utf8'), text)
  assert.match(text, /^---\nname: adversarial-collab\ndescription: .+\n/)
  assert.doesNotMatch(text, /\{\{|\}\}/)

  // Left by an older version.
  writeFileSync(claude, text.replace('# Adversarial collaboration', '# Something older'))
  await startAnyRun()
  assert.equal(readFileSync(claude, 'utf8'), text)

  writeFileSync(join(dirname(codex), 'notes.txt'), 'mine')
  removeCommand()
  assert.equal(hasCommand(), false)
  assert.deepEqual(areThere(dirname(claude), codex, join(dirname(codex), 'notes.txt')), [false, false, true])
})

test('Antigravity gets the slash command too when Orca can start it, and nothing of its own before that', async () => {
  addCommand(BOTH)
  await startAnyRun()
  assert.equal(existsSync(join(homedir(), '.gemini')), false)
  removeCommand()

  addCommand(ALL)
  assert.deepEqual(areThere(codex, claude, antigravity), [true, true, true])
  assert.equal(readFileSync(antigravity, 'utf8'), readFileSync(claude, 'utf8'))
  writeFileSync(antigravity, readFileSync(claude, 'utf8').replace('# Adversarial collaboration', '# Something older'))
  await startAnyRun()
  assert.equal(readFileSync(antigravity, 'utf8'), readFileSync(claude, 'utf8'), 'kept up to date, also while Orca has it turned off')
  removeCommand()
  assert.deepEqual([hasCommand(), ...areThere(codex, claude, antigravity)], [false, false, false, false])
})

test('Antigravity that comes later gets it with the next task, if the command is on', async () => {
  await startAnyRun(withAntigravity())
  assert.deepEqual(areThere(codex, claude, antigravity), [false, false, false], 'nobody asked for it')
  addCommand(BOTH)
  await startAnyRun(withAntigravity())
  assert.equal(readFileSync(antigravity, 'utf8'), readFileSync(claude, 'utf8'))
  // One that somebody deleted from another agent stays away.
  rmSync(claude)
  await startAnyRun(withAntigravity())
  assert.deepEqual(areThere(codex, claude, antigravity), [true, false, true])
})

test("what somebody else has in Antigravity's folder is left alone", async () => {
  mkdirSync(dirname(antigravity), { recursive: true })
  writeFileSync(antigravity, 'mine')
  addCommand(BOTH)
  await startAnyRun(withAntigravity())
  assert.equal(readFileSync(antigravity, 'utf8'), 'mine')
  assert.throws(() => addCommand(ALL), /already another skill at .*adversarial-collab/)
  removeCommand()
  assert.equal(readFileSync(antigravity, 'utf8'), 'mine')

  rmSync(dirname(antigravity), { recursive: true })
  mkdirSync(dirname(antigravity), { recursive: true })
  symlinkSync(join(newFolder(), 'missing'), antigravity, 'junction')
  addCommand(BOTH)
  await startAnyRun(withAntigravity())
  assert.equal(lstatSync(antigravity).isSymbolicLink(), true)
  assert.equal(existsSync(claude), true)
})

test("trouble in Antigravity's folder does not get in the way of the others", async () => {
  mkdirSync(antigravity, { recursive: true })
  addCommand(BOTH)
  assert.deepEqual([hasCommand(), ...areThere(codex, claude)], [true, true, true])
  await startAnyRun(withAntigravity())
  removeCommand()
  assert.deepEqual([hasCommand(), ...areThere(codex, claude, antigravity)], [false, false, false, true])
  assert.throws(() => addCommand(ALL), /Can't read .*SKILL\.md \(EISDIR\)/)
  assert.deepEqual(areThere(codex, claude), [false, false])
})

test("a command that somebody else adds for Antigravity at the last moment is theirs", async (t) => {
  addCommand(BOTH)
  const { mkdirSync: original } = fs
  t.mock.method(fs, 'mkdirSync', (folder, ...rest) => {
    original(folder, ...rest)
    if (folder === dirname(antigravity)) writeFileSync(antigravity, 'theirs')
  })
  syncBuiltinESMExports()
  try {
    await startAnyRun(withAntigravity())
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(readFileSync(antigravity, 'utf8'), 'theirs')
})

test('if somebody deletes one of the two, the other can still be switched off', () => {
  addCommand(BOTH)
  rmSync(claude)
  assert.equal(hasCommand(), true)
  removeCommand()
  assert.deepEqual(areThere(codex, claude), [false, false])
})

test('it is added for both agents or for neither', () => {
  addCommand(BOTH)
  const fromAnotherCopy = readFileSync(codex, 'utf8').replaceAll(helperPath(), '/another/copy/collab.mjs')
  removeCommand()
  rmSync(skillsOf(claude), { recursive: true })
  writeFileSync(skillsOf(claude), 'a file where the folder should be')
  assert.throws(() => addCommand(BOTH))
  assert.equal(existsSync(codex), false)

  mkdirSync(dirname(codex), { recursive: true })
  writeFileSync(codex, fromAnotherCopy)
  assert.throws(() => addCommand(BOTH))
  assert.equal(readFileSync(codex, 'utf8'), fromAnotherCopy)
})

/** Does something while one kind of change to a file is refused. */
async function whileLocked(t, method, locked, action) {
  const original = fs[method]
  t.mock.method(fs, method, (...args) => {
    if (args.includes(locked)) throw new Error('It is locked.')
    return original(...args)
  })
  syncBuiltinESMExports()
  try {
    await action()
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}

test('it is removed for both agents or for neither', async (t) => {
  addCommand(BOTH)
  const text = readFileSync(codex, 'utf8')
  await whileLocked(t, 'rmSync', claude, () => assert.throws(removeCommand, /It is locked/))
  assert.deepEqual([readFileSync(codex, 'utf8'), readFileSync(claude, 'utf8')], [text, text])
})

test('a task starts even when the command cannot be updated', async (t) => {
  addCommand(BOTH)
  const older = readFileSync(codex, 'utf8').replace('# Adversarial collaboration', '# Something older')
  for (const file of [codex, claude]) writeFileSync(file, older)
  await whileLocked(t, 'renameSync', claude, startAnyRun)
  assert.deepEqual([readFileSync(codex, 'utf8'), readFileSync(claude, 'utf8')], [older, older])
})

test('both agents can share one folder of skills', () => {
  const shared = newFolder('shared')
  for (const file of [codex, claude]) symlinkSync(shared, skillsOf(file), 'junction')
  addCommand(BOTH)
  assert.equal(hasCommand(), true)
  removeCommand()
  assert.deepEqual(readdirSync(shared), [])
})

test("somebody else's command with the same name is left alone", async () => {
  // The last one has our name in it, and still isn't ours.
  for (const theirs of ['mine', `${readFileSync(join(repository, 'prompts', 'command.md'), 'utf8')}\nI changed this one.`]) {
    mkdirSync(dirname(claude), { recursive: true })
    writeFileSync(claude, theirs)
    assert.throws(() => addCommand(BOTH), /already another skill at .*adversarial-collab/)
    removeCommand()
    await startAnyRun()
    assert.equal(readFileSync(claude, 'utf8'), theirs)
    assert.equal(existsSync(codex), false)
  }
})

test('a link to nowhere is somebody else\'s too', () => {
  mkdirSync(dirname(claude), { recursive: true })
  symlinkSync(join(newFolder(), 'missing'), claude, 'junction')
  assert.throws(() => addCommand(BOTH), /already another skill/)
  assert.equal(lstatSync(claude).isSymbolicLink(), true)
})

test('when one cannot be read, nothing changes, and the panel and new tasks keep working', async () => {
  addCommand(BOTH)
  rmSync(claude)
  mkdirSync(claude)
  assert.equal(hasCommand(), true)
  for (const change of [() => addCommand(BOTH), removeCommand]) assert.throws(change, /Can't read .*SKILL\.md \(EISDIR\)/)
  await startAnyRun()
  assert.deepEqual(areThere(codex, claude), [true, true])
  rmSync(codex)
  assert.equal(hasCommand(), false)
})

test('two copies of the plugin do not fight over it', async () => {
  addCommand(BOTH)
  const other = readFileSync(codex, 'utf8').replaceAll(helperPath(), '/another/copy/collab.mjs')
  for (const file of [codex, claude]) writeFileSync(file, other)
  assert.equal(hasCommand(), false)
  removeCommand()
  await startAnyRun()
  assert.equal(readFileSync(codex, 'utf8'), other)
  addCommand(BOTH)
  assert.equal(hasCommand(), true)
})
