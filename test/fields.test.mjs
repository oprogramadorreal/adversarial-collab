import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fieldsOf, LONGEST_TEXT } from '../src/fields.mjs'

const paragraphs = (count) => Array.from({ length: count }, (_, number) => `Paragraph ${number}: ${'word '.repeat(40)}`).join('\n\n')
const fits = (fields) => fields.every(({ length }) => length <= LONGEST_TEXT)

test('a text that fits stays in one field', () => {
  assert.deepEqual(fieldsOf(''), [''])
  assert.deepEqual(fieldsOf('x'.repeat(LONGEST_TEXT)), ['x'.repeat(LONGEST_TEXT)])
})

test('a longer one is cut where it hurts least, and nothing gets lost', () => {
  const long = (gap) => `${'a'.repeat(7_000)}${gap}${'b'.repeat(3_000)}${gap}${'c'.repeat(9_000)}`
  for (const [why, text, end] of [
    ['between paragraphs', `${long('\n\n')}\nx y`, 'b\n\n'],
    ['between lines', long('\n'), 'b\n'],
    ['between lines from Windows', long('\r\n'), 'b\r\n'],
    ['between words', long(' '), 'b '],
    ['anywhere', 'x'.repeat(40_000), 'x'],
    ['not through a line break from Windows', `${'x'.repeat(11_999)}\r\n${'z'.repeat(6_000)}`, 'x'],
    ['not through an emoji', `x${'🙂'.repeat(20_000)}`, '🙂'],
    ['not right after the start', `Title\n\n${'x'.repeat(30_000)}`, 'x'],
    ['many paragraphs', paragraphs(300), '\n\n']
  ]) {
    const fields = fieldsOf(text)
    assert.ok(fields.length > 1 && fits(fields), why)
    assert.equal(fields.join(''), text, why)
    assert.ok(fields[0].endsWith(end), why)
    assert.ok(fields.every((field) => field.isWellFormed()), why)
  }
})
