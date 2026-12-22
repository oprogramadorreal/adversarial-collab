// Fills in prompts/*.md. Two kinds of tags: {{name}} and {{#if name}} … {{else}} … {{/if}}.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Problem } from './problem.mjs'

const TAG = /\{\{\s*(?:#if\s+(?<when>\w+)|(?<other>else)|(?<end>\/if)|(?<name>\w+))\s*\}\}/g
/** An {{#if}}, {{else}} or {{/if}} alone on its line takes the whole line with it. */
const ALONE = /^[ \t]*(\{\{\s*(?:#if\s+\w+|else|\/if)\s*\}\})[ \t]*(?:\r?\n|$)/gm

/** What was typed by a person goes in as it is: tags inside a value are never filled in. */
export function fill(template, values, source = 'template') {
  const text = template.replace(ALONE, '$1')
  const blocks = []
  let out = ''
  let from = 0
  const showing = () => blocks.every((block) => block.show)
  const fail = (message) => {
    throw new Problem(`${source}: ${message}`)
  }
  const valueOf = (name) => (Object.hasOwn(values, name) ? values[name] : fail(`"${name}" isn't a name I know.`))

  for (const tag of text.matchAll(TAG)) {
    if (showing()) out += text.slice(from, tag.index)
    from = tag.index + tag[0].length
    const { when, other, end, name } = tag.groups
    if (when) blocks.push({ name: when, show: Boolean(valueOf(when)) })
    else if (other) {
      const block = blocks.at(-1) ?? fail('there is an {{else}} without an {{#if}}.')
      block.show = !block.show
    } else if (end) blocks.pop() ?? fail('there is an {{/if}} without an {{#if}}.')
    else {
      const value = valueOf(name)
      if (showing()) out += value
    }
  }
  if (blocks.length) fail(`{{#if ${blocks.at(-1).name}}} is never closed with {{/if}}.`)
  return out + text.slice(from)
}

const promptFile = (name) => fileURLToPath(new URL(`../prompts/${name}.md`, import.meta.url))

export function fillPrompt(name, values) {
  return fill(readFileSync(promptFile(name), 'utf8'), values, `prompts/${name}.md`).trim()
}
