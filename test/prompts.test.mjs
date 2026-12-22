import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeOrca, newFolder, newProject } from './helpers.mjs'
import { fill } from '../src/prompts.mjs'
import { startRun, titleOf } from '../src/start.mjs'

async function prompts(options) {
  const orca = fakeOrca()
  await startRun({ task: 'Fix the {{answer}} & "quotes".\n- keep $HOME', reviewers: 1, goal: 'pr', ...options }, { orca })
  const lead = orca.launched.find((chat) => chat.focus)
  return { lead: lead.prompt, reviewers: orca.launched.filter((chat) => !chat.focus).map((chat) => chat.prompt) }
}

test('every combination gives clean prompts for the right agents', async () => {
  const places = { remote: newProject(), local: newProject({ remote: false }), folder: newFolder('plain') }
  for (const lead of ['claude', 'codex']) {
    for (const reviewers of [1, 2]) {
      for (const goal of ['pr', 'plan']) {
        await Promise.all(Object.entries(places).map(async ([place, workspace]) => {
          const name = `${lead} ${reviewers} ${goal} ${place}`
          const made = await prompts({ lead, reviewers, goal, workspace })
          assert.equal(made.reviewers.length, reviewers, name)
          for (const text of [made.lead, ...made.reviewers]) {
            assert.ok(text.includes('Fix the {{answer}} & "quotes".\n- keep $HOME'), `${name}: the task is untouched`)
            assert.doesNotMatch(text.replace('{{answer}}', ''), /\{\{|\}\}|undefined|null/, name)
            assert.doesNotMatch(text, /\n{4,}|[ \t]\n/, `${name}: no leftover gaps`)
          }
          assert.equal(/generated images/.test(made.lead), lead === 'claude', `${name}: images only when Claude leads`)
          assert.equal(/images/.test(made.reviewers[0]), lead === 'claude', name)
          assert.equal(/escalated permissions/.test(made.lead), lead === 'codex', name)
          assert.match(made.lead, lead === 'claude' ? /Codex agent/ : /Claude Code agent/, name)
          assert.match(made.reviewers[0], lead === 'claude' ? /Claude Code agent leads/ : /Codex agent leads/, name)
          assert.equal(/draft PR/.test(made.lead), goal === 'pr' && place === 'remote', `${name}: PR only with a remote`)
          assert.equal(/no remote/.test(made.lead), goal === 'pr' && place === 'local', name)
          assert.equal(/isn't a Git repository/.test(made.lead), goal === 'pr' && place === 'folder', name)
          if (goal === 'plan') {
            for (const text of [made.lead, ...made.reviewers]) assert.doesNotMatch(text, /\bPR\b|commit id|Commit and push|git status/, name)
          }
          if (reviewers === 2) {
            assert.match(made.reviewers[0], /You are Reviewer A .*[^]*Look hardest at correctness and regressions, but/, name)
            assert.match(made.reviewers[1], /You are Reviewer B .*[^]*Look hardest at edge cases/, name)
          }
        }))
      }
    }
  }
})

test('a mistake in a prompt file is explained, not sent to an agent', () => {
  assert.throws(() => fill('Hi {{nmae}}', { name: 'x' }, 'prompts/lead.md'), /prompts\/lead\.md: "nmae" isn't a name I know/)
  assert.throws(() => fill('{{#if a}}open', { a: true }, 'x'), /never closed/)
  assert.throws(() => fill('{{/if}}', {}, 'x'), /without an \{\{#if\}\}/)
  assert.equal(fill('{{#if a}}\nA{{#if b}}B{{else}}C{{/if}}\n{{/if}}\nend', { a: true, b: false }), 'AC\nend')
  assert.equal(fill('{{#if a}}{{b}}{{/if}}.', { a: false, b: 'no' }), '.')
})

test('titles come from the first line that says something', () => {
  assert.equal(titleOf('\n\n## Add CSV export\nmore'), 'Add CSV export')
  assert.equal(titleOf('Add a CSV export to the reports page and keep the current filters'), 'Add a CSV export to the reports page and keep…')
  assert.equal(titleOf('x'.repeat(80)).length, 49)
})
