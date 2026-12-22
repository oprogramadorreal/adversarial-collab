// The copies that Orca installs from GitHub, and the slash command.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeOrca, newFolder } from './helpers.mjs'
import { addCommand, hasCommand, helperPath, pluginKey, removeCommand } from '../src/install.mjs'
import { startRun } from '../src/start.mjs'

const repository = dirname(dirname(fileURLToPath(import.meta.url)))
const commandFiles = (home) => ['.agents', '.claude'].map((folder) => join(home, folder, 'skills', 'adversarial-collab', 'SKILL.md'))

/** Runs a command on a computer whose home folder is `home`. */
const run = (home, file, ...args) =>
  new Promise((resolve) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    execFile(process.execPath, [file, ...args], { env, encoding: 'utf8' }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, text: (stdout + stderr).trim() })
    )
  })

/** Orca's folder for this plugin. Each version is in a folder named after its content. */
function orcaPlugins() {
  const plugin = join(newFolder('plugins'), 'someone.adversarial-collab')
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
  assert.match((await run(home, first, 'setup')).text, /New Claude Code chats now have \/adversarial-collab/)
  const command = join(home, '.adversarial-collab', 'collab.mjs')
  for (const file of commandFiles(home)) assert.ok(readFileSync(file, 'utf8').includes(`node "${command.replaceAll('\\', '/')}" start --brief`))
  assert.deepEqual(await run(home, command, 'status'), { code: 0, text: 'There are no runs yet.' })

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
  const command = join(home, '.adversarial-collab', 'collab.mjs')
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

test('a copy that runs from its own folder is used directly', () => {
  assert.equal(helperPath(), join(repository, 'collab.mjs').replaceAll('\\', '/'))
  assert.equal(pluginKey, 'local.adversarial-collab')
})

test('the slash command can be added, kept up to date and removed', async () => {
  const [codex, claude] = commandFiles(homedir())
  assert.equal(hasCommand(), false)
  addCommand()
  assert.equal(hasCommand(), true)
  const text = readFileSync(claude, 'utf8')
  assert.equal(readFileSync(codex, 'utf8'), text)
  rmSync(codex)
  assert.equal(hasCommand(), false, 'only one of the agents has it')
  addCommand()
  assert.match(text, /^---\nname: adversarial-collab\ndescription: .+\n/)
  assert.doesNotMatch(text, /\{\{|\}\}/)

  // Left by an older version.
  writeFileSync(claude, `${text}\nold`)
  await startRun({ task: 'x', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder() }, { orca: fakeOrca() })
  assert.equal(readFileSync(claude, 'utf8'), text)

  writeFileSync(join(dirname(codex), 'notes.txt'), 'mine')
  removeCommand()
  assert.equal(hasCommand(), false)
  assert.deepEqual([existsSync(dirname(claude)), existsSync(codex), existsSync(join(dirname(codex), 'notes.txt'))], [false, false, true])
})

test("somebody else's command with the same name is left alone", async () => {
  const [codex, claude] = commandFiles(homedir())
  mkdirSync(dirname(claude), { recursive: true })
  writeFileSync(claude, 'mine')
  assert.throws(addCommand, /already another skill at .*adversarial-collab/)
  removeCommand()
  await startRun({ task: 'x', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder() }, { orca: fakeOrca() })
  assert.equal(readFileSync(claude, 'utf8'), 'mine')
  assert.equal(existsSync(codex), false, 'nothing is added halfway')
  rmSync(claude)
})

test('two copies of the plugin do not fight over the slash command', async () => {
  addCommand()
  const [codex] = commandFiles(homedir())
  const other = readFileSync(codex, 'utf8').replaceAll(helperPath(), '/another/copy/collab.mjs')
  for (const file of commandFiles(homedir())) writeFileSync(file, other)
  assert.equal(hasCommand(), false)
  await startRun({ task: 'x', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder() }, { orca: fakeOrca() })
  assert.equal(readFileSync(codex, 'utf8'), other)
  addCommand()
  assert.equal(hasCommand(), true)
  removeCommand()
})
