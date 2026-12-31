// What this keeps outside its own folder: the file the agents run, and the slash command.
import { lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Problem } from './problem.mjs'
import { fillPrompt } from './prompts.mjs'
import { dataFolder, replaceFile } from './store.mjs'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
/** Orca keeps each version it installs in <plugin's name>/<hash of its files>. */
const isInstalled = /^[0-9a-f]{64}$/.test(basename(here))

/** What Orca calls this copy. One that runs from somebody's own folder is always `local`. */
export const pluginKey = isInstalled ? basename(dirname(here)) : 'local.adversarial-collab'

/**
 * What the agents run. Orca deletes the folder of an old version, and people allow this command by its
 * path. So for an installed plugin it's a small file that never moves and finds the current version.
 */
export const helperPath = () => join(isInstalled ? join(dataFolder(), pluginKey) : here, 'collab.mjs').replaceAll('\\', '/')
/** For a command line. Shells take a $ in double quotes for the start of a variable. */
export const quotedHelper = () => (helperPath().includes('$') ? `'${helperPath()}'` : `"${helperPath()}"`)

const finder = `// Adversarial Collab, a plugin for Orca: the agents run this file. Orca keeps each version of the plugin
// in its own folder and says in a file called "current" which one it uses.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const lastUsed = ${JSON.stringify(here)}
const versions = [lastUsed]
try {
  versions.unshift(join(dirname(lastUsed), readFileSync(join(dirname(lastUsed), 'current'), 'utf8').trim()))
} catch {}
const command = versions.map((folder) => join(folder, 'collab.mjs')).find((file) => existsSync(file))
if (command) await import(pathToFileURL(command))
else {
  console.error("Adversarial Collab isn't installed in Orca any more. Install it again, or delete the adversarial-collab folders in ~/.claude/skills, ~/.agents/skills and ~/.gemini/config/skills.")
  process.exitCode = 1
}
`

/** Where each agent looks for the slash command. */
const FOLDERS = { codex: '.agents', claude: '.claude', antigravity: join('.gemini', 'config') }
const commandFile = (agent) => join(homedir(), FOLDERS[agent], 'skills', 'adversarial-collab', 'SKILL.md')
const commandFiles = () => Object.keys(FOLDERS).map(commandFile)
/** Those that get one. Antigravity's folder is only made when Orca can start it. */
const filesFor = (installed) => ['codex', 'claude', ...installed.filter((agent) => agent === 'antigravity')].map(commandFile)
const MARK = '<!-- Added by the Adversarial Collab plugin for Orca, which keeps this file up to date. -->'
const commandText = () => `${fillPrompt('command', { helper: quotedHelper() })}\n\n${MARK}\n`

/** A link to nowhere is there too. */
const isThere = (file) => Boolean(lstatSync(file, { throwIfNoEntry: false }))
const isOurs = (text) => text.trimEnd().endsWith(MARK)
/** There can be two copies of the plugin, and the command runs one of them. */
const runsThisCopy = (text) => isOurs(text) && text.includes(quotedHelper())

/** Nothing if there's no such file. */
function read(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return ''
    throw new Problem(`Can't read ${file} (${error.code}).`)
  }
}

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, text)
}

function remove(file) {
  rmSync(file, { force: true })
  try {
    rmdirSync(dirname(file))
  } catch {
    // Somebody keeps other files in there.
  }
}

/** Trouble with Antigravity's file is no reason to leave the others alone, unless it's about to get one. */
function canBeRead(file) {
  try {
    read(file)
    return true
  } catch {
    return false
  }
}

/**
 * Changes the slash command for all agents. `change` turns what a file says into what it should say, and
 * nothing means no file. With a problem halfway, all of them say again what they said before.
 */
function changeCommand(change, installed = []) {
  const files = commandFiles().filter((file) => filesFor(installed).includes(file) || canBeRead(file))
  const before = files.map(read)
  const after = before.map((text, index) => change(text, files[index]))
  const put = (file, text) => (text ? write(file, text) : remove(file))
  let index = 0
  try {
    for (; index < files.length; index++) if (after[index] !== before[index]) put(files[index], after[index])
  } catch (error) {
    while (index--) if (after[index] !== before[index]) put(files[index], before[index])
    throw error
  }
}

/** Whether there's a slash command that runs this copy. The panel asks all the time, so trouble with a file is a no. */
export const hasCommand = () =>
  commandFiles().some((file) => {
    try {
      return runsThisCopy(read(file))
    } catch {
      return false
    }
  })

/** `installed` are the agents that Orca can start. */
export function addCommand(installed) {
  const files = filesFor(installed)
  const taken = files.find((file) => isThere(file) && !isOurs(read(file)))
  if (taken) throw new Problem(`There's already another skill at ${dirname(taken)}. Move it away first.`)
  updateHelper()
  changeCommand((text, file) => (files.includes(file) || isOurs(text) ? commandText() : text), installed)
}

export const removeCommand = () => changeCommand((text) => (runsThisCopy(text) ? '' : text))

function updateHelper() {
  if (isInstalled && read(helperPath()) !== finder) write(helperPath(), finder)
}

/** Every run starts with this, so these files follow the plugin when it's updated. */
export function updateFiles(installed) {
  updateHelper()
  try {
    changeCommand((text) => (runsThisCopy(text) ? commandText() : text))
    // Antigravity can come after the command was turned on.
    const file = commandFile('antigravity')
    if (!hasCommand() || !filesFor(installed).includes(file) || isThere(file)) return
    mkdirSync(dirname(file), { recursive: true })
    // Only if there's still nothing: whatever came in the meantime is somebody else's.
    writeFileSync(file, commandText(), { flag: 'wx' })
  } catch {
    // The older text works too, and the next run tries again.
  }
}
