import { readFileSync } from 'node:fs'
import { Problem } from './problem.mjs'

export function readText(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    throw new Problem(error.code === 'ENOENT' ? `There's no file at ${file}` : `Can't read ${file}: ${error.message}`)
  }
}

export const shortList = (names, separator = ', ') =>
  names.slice(0, 15).join(separator) + (names.length > 15 ? `${separator}and ${names.length - 15} more` : '')

/** Orca doesn't show longer ones in a text field. */
export const LONGEST_TEXT = 16_000

/** Windows takes about 32,000 characters per command, and quotes count twice. Longer texts travel as a file. */
export const fitsInACommand = (text) => text.length + (text.match(/["\\]/g)?.length ?? 0) <= 28_000
