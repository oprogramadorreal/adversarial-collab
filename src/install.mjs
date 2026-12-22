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
export const helperPath = () => join(isInstalled ? dataFolder() : here, 'collab.mjs').replaceAll('\\', '/')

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

/** Where Codex and Claude Code look for it. */
const commandFiles = () =>
  ['.agents', '.claude'].map((folder) => join(homedir(), folder, 'skills', 'adversarial-collab', 'SKILL.md'))
const commandText = () => `${fillPrompt('command', { helper: helperPath() })}\n`

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const isOurs = (file) => read(file).includes('Added by the Adversarial Collab plugin for Orca')
/** There can be two copies of the plugin, and the command runs one of them. */
const runsThisCopy = (file) => isOurs(file) && read(file).includes(`"${helperPath()}"`)

function write(file, text) {
  if (read(file) === text) return
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, text)
}

/** Whether both agents have the slash command. */
export const hasCommand = () => commandFiles().every(runsThisCopy)

export function addCommand() {
  const taken = commandFiles().find((file) => existsSync(file) && !isOurs(file))
  if (taken) throw new Problem(`There's already another skill at ${dirname(taken)}. Move it away first.`)
  for (const file of commandFiles()) write(file, commandText())
  updateFiles()
}

export function removeCommand() {
  for (const file of commandFiles().filter(isOurs)) {
    rmSync(file)
    try {
      rmdirSync(dirname(file))
    } catch {
      // Somebody keeps other files in there.
    }
  }
}

/** Every run starts with this, so these files follow the plugin when it's updated. */
export function updateFiles() {
  if (isInstalled) write(helperPath(), finder)
  for (const file of commandFiles().filter(runsThisCopy)) write(file, commandText())
}
