// What this keeps outside its own folder: the file the agents run, and the slash command.
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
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
  console.error("Adversarial Collab isn't installed in Orca any more. Install it again, or delete the adversarial-collab folders in ~/.claude/skills and ~/.agents/skills.")
  process.exitCode = 1
}
`

/** Where Codex and Claude Code look for the slash command. */
const commandFiles = () =>
  ['.agents', '.claude'].map((folder) => join(homedir(), folder, 'skills', 'adversarial-collab', 'SKILL.md'))
const MARK = '<!-- Added by the Adversarial Collab plugin for Orca, which keeps this file up to date. -->'
const commandText = () => `${fillPrompt('command', { helper: quotedHelper() })}\n\n${MARK}\n`

/** Nothing if it isn't there or can't be read: the panel asks this all the time and has to keep working. */
function read(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const isOurs = (file) => read(file).trimEnd().endsWith(MARK)
/** There can be two copies of the plugin, and the command runs one of them. */
const runsThisCopy = (file) => isOurs(file) && read(file).includes(quotedHelper())

function write(file, text) {
  if (read(file) === text) return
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

/** Changes every file, or none: with a problem halfway, the ones before it go back to what they were. */
function changeAll(files, change) {
  const undo = []
  try {
    for (const file of files) {
      const before = read(file)
      change(file)
      undo.unshift(() => (before ? write(file, before) : remove(file)))
    }
  } catch (error) {
    for (const step of undo) step()
    throw error
  }
}

/** Whether there's a slash command that runs this copy. */
export const hasCommand = () => commandFiles().some(runsThisCopy)

export function addCommand() {
  const taken = commandFiles().find((file) => existsSync(file) && !isOurs(file))
  if (taken) throw new Problem(`There's already another skill at ${dirname(taken)}. Move it away first.`)
  updateFiles()
  changeAll(commandFiles(), (file) => write(file, commandText()))
}

export const removeCommand = () => changeAll(commandFiles().filter(runsThisCopy), remove)

/** Every run starts with this, so these files follow the plugin when it's updated. */
export function updateFiles() {
  if (isInstalled) write(helperPath(), finder)
  for (const file of commandFiles().filter(runsThisCopy)) write(file, commandText())
}
