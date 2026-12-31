// Fills in the prompts. Two kinds of tags: {{name}} and {{#if name}} … {{else}} … {{/if}}.
// They come from prompts/*.md, or from the person's own version in ~/.adversarial-collab/prompts.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Problem } from './problem.mjs'
import { dataFolder, replaceFile } from './store.mjs'

const TAG = /\{\{\s*(?:#if\s+(?<when>\w+)|(?<other>else)|(?<end>\/if)|(?<name>\w+))\s*\}\}/g
/** An {{#if}}, {{else}} or {{/if}} alone on its line takes the whole line with it. */
const ALONE = /^[ \t]*(\{\{\s*(?:#if\s+\w+|else|\/if)\s*\}\})[ \t]*(?:\r?\n|$)/gm

/** What was typed by a person goes in as it is: tags inside a value are never filled in. */
export function fill(template, values, source = '') {
  const text = template.replace(ALONE, '$1')
  const blocks = []
  let out = ''
  let from = 0
  const showing = () => blocks.every((block) => block.show)
  const fail = (message) => {
    throw new Problem(source ? `${source}: ${message}` : message)
  }
  const valueOf = (name) => (Object.hasOwn(values, name) ? values[name] : fail(`{{${name}}} isn't one I know. There are ${Object.keys(values).join(', ')}.`))

  for (const tag of text.matchAll(TAG)) {
    if (showing()) out += text.slice(from, tag.index)
    from = tag.index + tag[0].length
    const { when, other, end, name } = tag.groups
    if (when) blocks.push({ name: when, show: Boolean(valueOf(when)) })
    else if (other) {
      const block = blocks.at(-1) ?? fail('There is an {{else}} without an {{#if}}.')
      block.show = !block.show
    } else if (end) blocks.pop() ?? fail('There is an {{/if}} without an {{#if}}.')
    else {
      const value = valueOf(name)
      if (showing()) out += value
    }
  }
  if (blocks.length) fail(`{{#if ${blocks.at(-1).name}}} is never closed with {{/if}}.`)
  return out + text.slice(from)
}

export const tidy = (text) => text.replaceAll('\r\n', '\n').trim()
const read = (file) => tidy(readFileSync(file, 'utf8'))

export const originalPrompt = (name) => read(new URL(`../prompts/${name}.md`, import.meta.url))
const ownFile = (name) => join(dataFolder(), 'prompts', `${name}.md`)

/** What the person made of a prompt, or null while it's the original. */
export function ownPrompt(name) {
  try {
    return read(ownFile(name))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** Without reading it, because the panel asks all the time. */
export const hasOwnPrompt = (name) => existsSync(ownFile(name))

/** The original isn't kept, so it goes on changing with the plugin. */
export function keepPrompt(name, text) {
  const file = ownFile(name)
  if (tidy(text) === originalPrompt(name)) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true })
  replaceFile(file, `${tidy(text)}\n`)
}

/** The originals again, for all of these or for none of them. */
export function dropPrompts(names) {
  const before = names.map((name) => [name, ownPrompt(name)])
  try {
    for (const name of names) rmSync(ownFile(name), { force: true })
  } catch (error) {
    for (const [name, text] of before) if (text !== null && !hasOwnPrompt(name)) keepPrompt(name, text)
    throw error
  }
}

export const fillPrompt = (name, values) => fill(originalPrompt(name), values, `prompts/${name}.md`).trim()
