// A task can be longer than what Orca shows in one text field, so the form can show it in several.
// Put together again, they're always exactly the task.

/** Orca doesn't show a text that's longer than about this in a text field. */
export const LONGEST_TEXT = 16_000

/** Orca refuses more than about 65,000 bytes from the panel at once, and starting a task needs that. */
export const fitsInTheForm = (text) => new TextEncoder().encode(text).length <= 60_000

/** Less than what fits, so there's room to write. */
const FULL = 12_000

/** Cuts a long text between paragraphs if it can, or else between lines or words. */
export function fieldsOf(text) {
  const fields = []
  let rest = text
  while (rest.length > LONGEST_TEXT) {
    const end = endOfField(rest.slice(0, FULL))
    fields.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  return [...fields, rest]
}

function endOfField(start) {
  for (const gap of ['\n\n', '\n', ' ']) {
    const at = start.lastIndexOf(gap)
    // Much earlier would leave a field nearly empty.
    if (at > FULL / 2) return at + gap.length
  }
  // Never through the middle of an emoji, or of a line break from Windows.
  return /[\uD800-\uDBFF\r]$/.test(start) ? start.length - 1 : start.length
}
