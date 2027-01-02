import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeOrca, folderWith, git, newFolder, newProject, TEAMS, withAntigravity, write } from './helpers.mjs'
import { fill, originalPrompt } from '../src/prompts.mjs'
import { changePrompt, editedPrompts, resetPrompts, seePrompts, startRun, titleOf } from '../src/start.mjs'

async function prompts(options) {
  const orca = withAntigravity()
  await startRun({ task: 'Fix the {{answer}} & "quotes".\n- keep $HOME', reviewers: 1, goal: 'pr', ...options }, { orca })
  const lead = orca.launched.find((chat) => chat.focus)
  return { lead: lead.prompt, reviewers: orca.launched.filter((chat) => !chat.focus).map((chat) => chat.prompt) }
}

const NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }

test('every kind of task gives clean prompts', async () => {
  const places = { remote: newProject(), local: newProject({ remote: false }), folder: newFolder('plain') }
  for (const [lead, ...teams] of [['claude', ['codex'], ['antigravity', 'codex']], ['codex', ['claude'], ['claude', 'claude']], ['antigravity', ['codex'], ['codex', 'claude']]]) {
    for (const agents of teams) {
      const reviewers = agents.length
      for (const goal of ['pr', 'plan']) {
        await Promise.all(Object.entries(places).map(async ([place, workspace]) => {
          const name = `${lead} ${agents} ${goal} ${place}`
          const made = await prompts({ lead, reviewers: agents, goal, workspace })
          assert.equal(made.reviewers.length, reviewers, name)
          for (const text of [made.lead, ...made.reviewers]) {
            assert.ok(text.includes('Fix the {{answer}} & "quotes".\n- keep $HOME'), `${name}: the task is untouched`)
            assert.doesNotMatch(text.replace('{{answer}}', ''), /\{\{|\}\}|undefined|null/, name)
            assert.doesNotMatch(text, /\n{4,}|[ \t]\n/, `${name}: no leftover gaps`)
          }
          assert.equal(/generated images/.test(made.lead), lead === 'claude', `${name}: images only when Claude leads`)
          assert.equal(/images/.test(made.reviewers[0]), lead === 'claude', name)
          assert.equal(/Run it with escalated permissions: your sandbox can't reach Orca\./.test(made.lead), lead === 'codex', name)
          assert.equal(/Run it outside your sandbox, which can't reach Orca\./.test(made.lead), lead === 'antigravity', name)
          assert.match(made.lead, /ask for another verdict on your own, as many times as it takes\. Don't ask me if you should continue/, name)
          assert.doesNotMatch(made.lead + made.reviewers, /\b(two|three|\d) rounds/, name)
          assert.equal(/draft PR/.test(made.lead), goal === 'pr' && place === 'remote', `${name}: PR only with a remote`)
          assert.equal(/no remote/.test(made.lead), goal === 'pr' && place === 'local', name)
          assert.equal(/isn't a Git repository/.test(made.lead), goal === 'pr' && place === 'folder', name)
          assert.equal(/commit and push as you go/i.test(made.lead), goal === 'pr' && place === 'remote', name)
          assert.equal(/commit as you go/i.test(made.lead), goal === 'pr' && place !== 'remote', name)
          assert.equal(/git status/.test(made.reviewers[0]), goal !== 'plan', `${name}: a reviewer can run tests`)
          if (goal === 'plan') {
            for (const text of [made.lead, ...made.reviewers]) assert.doesNotMatch(text, /\bPR\b|\bpush|as you go|git status|Merging/, name)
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

test('the lead knows who reviews, and each reviewer knows who leads, in every team', async () => {
  for (const [lead, reviewers] of TEAMS) {
    const name = `${lead} ${reviewers}`
    const made = await prompts({ lead, reviewers, goal: 'plan', workspace: newFolder(), task: 'Fix it' })
    const [A, B] = reviewers.map((agent) => NAMES[agent])
    if (B) {
      assert.ok(made.lead.includes(`You lead this task. You have two reviewers, each open in its own tab:
- Reviewer A is ${A}. It looks hardest at correctness and regressions.
- Reviewer B is ${B}. It looks hardest at edge cases, operational risks and what I actually asked for.`), name)
      assert.match(made.lead, /Brainstorm with both of them, .* until all three of you agree that it's ready\./, name)
      assert.match(made.lead, /Both answer, unless you add `--to A` or `--to B`\./, name)
      assert.match(made.lead, /ready when all three of you agree on the latest version/, name)
      assert.doesNotMatch(made.lead, /Your reviewer is|you both/, name)
    } else {
      assert.ok(made.lead.includes(`You lead this task. Your reviewer is ${A}, open in its own tab.`), name)
      assert.match(made.lead, /Brainstorm with them, .* until you agree that it's ready\. .*[^]*ready when you both agree on the latest version/, name)
      assert.doesNotMatch(made.lead, /two reviewers|Reviewer [AB]|all three|--to/, name)
    }
    const others = Object.values(NAMES).filter((other) => ![A, B].includes(other))
    for (const other of others) assert.ok(!made.lead.includes(other), `${name}: nobody else is named`)
    for (const [index, text] of made.reviewers.entries()) {
      const who = B ? `Reviewer ${'AB'[index]}` : 'the reviewer'
      assert.ok(text.startsWith(`You are ${who} on this task. ${NAMES[lead]} leads it from its own tab.`), name)
      assert.equal(/Look hardest at correctness and regressions, but/.test(text), Boolean(B) && index === 0, name)
      assert.equal(/Look hardest at edge cases, operational risks/.test(text), Boolean(B) && index === 1, name)
    }

    // And the panel shows exactly that, before anything starts.
    const [leadPrompt, reviewerPrompt] = await seePrompts({ lead, reviewers, goal: 'plan' })
    const shown = [...leadPrompt.results, ...reviewerPrompt.results].map(({ text }) => text.replace('(what you type above)', 'Fix it').replaceAll('RUN-NAME', 'fix-it-xxxx'))
    assert.deepEqual(shown, [made.lead, ...made.reviewers].map((text) => text.replaceAll(/fix-it-\w{4}/g, 'fix-it-xxxx')), name)
  }
})

test("a person's own text can name the agents, and one from before Antigravity still works", async () => {
  changePrompt('lead', '{{task}} {{rules}} {{ask}} {{review}} Reviewed by {{reviewer_agent}}: {{reviewer_a_agent}}{{#if two}}, {{reviewer_b_agent}}{{/if}}.')
  changePrompt('reviewer', '{{task}} {{rules}} I am {{reviewer_agent}}, {{lead_agent}} leads.')
  const endsOf = async (lead, reviewers) => {
    const made = await prompts({ lead, reviewers, goal: 'plan', workspace: newFolder(), task: 'Fix it' })
    return [made.lead.match(/Reviewed by .*/)[0], ...made.reviewers.map((text) => text.match(/I am .*/)[0])]
  }
  assert.deepEqual(await endsOf('claude', ['antigravity', 'codex']), ['Reviewed by Antigravity and Codex: Antigravity, Codex.', 'I am Antigravity, Claude Code leads.', 'I am Codex, Claude Code leads.'])
  assert.deepEqual(await endsOf('antigravity', ['codex', 'codex']), ['Reviewed by Codex: Codex, Codex.', 'I am Codex, Antigravity leads.', 'I am Codex, Antigravity leads.'])
  assert.deepEqual(await endsOf('codex', ['claude']), ['Reviewed by Claude Code: Claude Code.', 'I am Claude Code, Codex leads.'])

  // It's fine as long as one of those two leads, so that's still possible.
  const old = '{{task}} {{rules}} {{#if claude_leads}}{{ask}} {{review}}{{/if}}{{#if codex_leads}}{{ask}} {{review}}{{/if}}'
  assert.throws(() => changePrompt('lead', old), /needs \{\{ask\}\} in every case/, 'a new text has to work with every agent')
  write(join(homedir(), '.adversarial-collab', 'prompts'), 'lead.md', old)
  const options = { goal: 'plan', workspace: newFolder(), task: 'Fix it' }
  assert.match((await prompts({ ...options, lead: 'claude', reviewers: ['antigravity', 'codex'] })).lead, /^Fix it .* ask fix-it/)
  await assert.rejects(prompts({ ...options, lead: 'antigravity', reviewers: 1 }), /your own text for the lead\. The text needs \{\{ask\}\} in every case/)
  resetPrompts(['lead', 'reviewer'])
})

test('both texts become the originals again together, or neither does', () => {
  assert.deepEqual(editedPrompts(), [])
  changePrompt('lead', LEAD)
  assert.deepEqual(editedPrompts(), ['lead'])
  changePrompt('reviewer', '{{task}} {{rules}}')
  assert.deepEqual(editedPrompts(), ['lead', 'reviewer'])
  assert.throws(() => resetPrompts(['lead', 'command']), /no such prompt/)
  assert.deepEqual(editedPrompts(), ['lead', 'reviewer'])
  resetPrompts(['reviewer'])
  assert.deepEqual(editedPrompts(), ['lead'])
  // One that can't be deleted: a folder in its place.
  mkdirSync(ownFile('reviewer'))
  try {
    assert.throws(() => resetPrompts(['lead', 'reviewer']))
    assert.ok(readFileSync(ownFile('lead'), 'utf8').startsWith('My own words.'), 'the other one is still there')
  } finally {
    rmSync(ownFile('reviewer'), { recursive: true })
  }
  resetPrompts(['lead', 'reviewer'])
  assert.deepEqual(editedPrompts(), [])
  resetPrompts(['lead'])
})

test('work on this branch gives clean prompts that never ask for a new branch or pull request', async () => {
  const branch = (project) => (git(project, 'switch', '-qc', 'my-branch'), project)
  const places = {
    remote: branch(newProject()),
    local: branch(newProject({ remote: false })),
    several: folderWith({ api: newProject(), site: newProject({ remote: false }) }),
    folder: newFolder('plain')
  }
  for (const [lead, reviewers] of [['claude', ['antigravity']], ['codex', ['claude', 'claude']], ['antigravity', ['claude', 'codex']]]) {
    await Promise.all(Object.entries(places).map(async ([place, workspace]) => {
      const name = `${lead} ${reviewers} ${place}`
      const made = await prompts({ lead, reviewers, goal: 'current-branch', workspace })
      for (const text of [made.lead, ...made.reviewers]) {
        assert.doesNotMatch(text.replace('{{answer}}', ''), /\{\{|\}\}|undefined|null/, name)
        assert.doesNotMatch(text, /\n{4,}|[ \t]\n/, `${name}: no leftover gaps`)
        assert.doesNotMatch(text, /[Cc]reate a branch|open a draft PR|mark the PR ready/, name)
        assert.equal(/on the branch we're on, my-branch[.,]/.test(text), ['remote', 'local'].includes(place), name)
        assert.equal(/the branch (it's|that each one is) on now/.test(text), place === 'several', name)
      }
      const stays = place !== 'folder'
      const isPushed = ['remote', 'several'].includes(place)
      assert.equal(/Commit and push as you go, with exactly this command/.test(made.lead), isPushed, name)
      assert.equal(/[Cc]ommit as you go/.test(made.lead), place !== 'remote', name)
      assert.equal(/Never rewrite commits that were already there/.test(made.lead), stays, `${name}: also those that nobody pushed yet`)
      assert.equal(/If the branch has an open PR, keep it up to date, but don't merge it\. If it has none, don't open one\./.test(made.lead), isPushed, name)
      assert.equal(/never force-push/.test(made.lead), isPushed, `${name}: somebody else can push there too`)
      assert.equal(/`git push -u origin refs\/heads\/my-branch:refs\/heads\/my-branch`/.test(made.lead), place === 'remote', name)
      assert.equal(/This repo has no remote, so there's nothing to push and no PR/.test(made.lead), place === 'local', name)
      assert.equal(/what was on (the|a) branch before is only context/.test(made.reviewers[0]), stays, name)
      assert.match(made.reviewers[0], /switch branches, commit or push\..*git status/, name)
      assert.equal(/isn't a Git repository yet/.test(made.lead), !stays, `${name}: without a repository there's no branch yet`)
    }))
  }
})

test('what the refiner takes out of a task is what the lead hears anyway, however it finishes', async () => {
  const steps = ['create a branch', 'commit and push as you go', 'open a draft PR']
  for (const step of steps) assert.ok(originalPrompt('refiner').includes(`"${step}"`), step)
  const workspace = newProject()
  const heard = async (goal) => {
    const { lead } = await prompts({ lead: 'claude', goal, workspace, task: 'Fix it' })
    return steps.filter((step) => lead.toLowerCase().includes(step.toLowerCase()))
  }
  assert.deepEqual(await heard('pr'), steps)
  assert.deepEqual(await heard('current-branch'), ['commit and push as you go'])
  assert.deepEqual(await heard('plan'), [])
})

test('only a lead that can push is told to ask when the request wants another ending', async () => {
  const rule = 'If my request asks for another way to finish than these instructions, stop before you change or push anything and ask me'
  const [remote, local] = [newProject(), newProject({ remote: false })]
  for (const [goal, workspace, times] of [['pr', remote, 1], ['current-branch', remote, 1], ['plan', remote, 0], ['pr', local, 0], ['current-branch', local, 0], ['current-branch', folderWith({ api: newProject({ remote: false }), web: newProject() }), 1], ['current-branch', folderWith({ api: newProject({ remote: false }) }), 0]]) {
    const { lead, reviewers } = await prompts({ lead: 'claude', goal, workspace, task: 'Fix it' })
    assert.equal(lead.split(rule).length - 1, times, `${goal} ${workspace}`)
    for (const text of reviewers) assert.ok(!text.includes(rule))
  }
})

test('a mistake in a prompt file is explained, not sent to an agent', () => {
  assert.throws(() => fill('Hi {{nmae}}', { name: 'x', task: 'y' }, 'prompts/lead.md'), /prompts\/lead\.md: \{\{nmae\}\} isn't one I know\. There are name, task\./)
  assert.throws(() => fill('{{#if a}}open', { a: true }, 'x'), /never closed/)
  assert.throws(() => fill('{{/if}}', {}, 'x'), /without an \{\{#if\}\}/)
  assert.equal(fill('{{#if a}}\nA{{#if b}}B{{else}}C{{/if}}\n{{/if}}\nend', { a: true, b: false }), 'AC\nend')
  assert.equal(fill('{{#if a}}{{b}}{{/if}}.', { a: false, b: 'no' }), '.')
})

const ownFile = (role) => join(homedir(), '.adversarial-collab', 'prompts', `${role}.md`)
const LEAD = 'My own words.\n\n{{task}}\n\n{{rules}}\nTalk: {{ask}}\n{{#if two}}\nThere are two of them.\n{{/if}}\nVerdict: {{review}}'

test("a person's own text is what the agents get, until it's the original again", async () => {
  changePrompt('lead', LEAD)
  changePrompt('reviewer', 'Só isto: {{task}} ({{reviewer_name}}) {{rules}}')
  const made = await prompts({ lead: 'claude', reviewers: 2, goal: 'plan', workspace: newFolder(), task: 'Fix it' })
  assert.match(made.lead, /^My own words\.\n\nFix it\n\nThis is planning only\. Nobody .*\nTalk: node ".*collab\.mjs" ask fix-it-\w+ <file>\nThere are two of them\.\nVerdict: node ".*" review fix-it-\w+ <plan file>$/)
  assert.deepEqual(made.reviewers, ['A', 'B'].map((letter) => `Só isto: Fix it (Reviewer ${letter}) This is planning only. Don't change anything in the project.`))

  const [lead, reviewer] = await seePrompts({ lead: 'claude', reviewers: 1, goal: 'plan' })
  assert.deepEqual([lead.isOwn, lead.text, lead.original], [true, LEAD, originalPrompt('lead')])
  assert.deepEqual(reviewer.results, [{ name: 'Reviewer', text: "Só isto: (what you type above) (the reviewer) This is planning only. Don't change anything in the project." }])

  for (const role of ['lead', 'reviewer']) {
    // A text field on Windows can end lines in its own way.
    changePrompt(role, `${originalPrompt(role).replaceAll('\n', '\r\n')}\r\n`)
    assert.ok(!existsSync(ownFile(role)), 'an original that is kept would no longer follow the plugin')
  }
  assert.deepEqual((await seePrompts({ lead: 'claude', reviewers: 1, goal: 'plan' })).map(({ isOwn }) => isOwn), [false, false])
})

test("a text that wouldn't work in some task is refused, and the last good one stays", () => {
  changePrompt('lead', LEAD)
  const refuses = (role, text, message) => assert.throws(() => changePrompt(role, text), { message })
  refuses('lead', LEAD.replace('{{task}}', ''), /needs \{\{task\}\} in every case\. .*won't know what you want done/)
  refuses('lead', LEAD.replace('{{ask}}', 'ask'), /needs \{\{ask\}\} .*can't talk to the reviewers/)
  refuses('lead', LEAD.replace('{{review}}', ''), /needs \{\{review\}\} .*nobody can approve/)
  refuses('reviewer', '', /needs \{\{task\}\}/)
  refuses('lead', LEAD.replace('{{rules}}', ''), /needs \{\{rules\}\} .*won't know if it can change anything/)
  refuses('reviewer', '{{task}}', /needs \{\{rules\}\} .*won't know that they can't change anything/)
  // Copied from what an agent would get, so it would name the wrong run in every task.
  refuses('lead', LEAD.replace('{{ask}}', 'node "collab.mjs" ask RUN-NAME <file>'), /needs \{\{ask\}\}/)
  // Fine in most tasks, but not in all.
  refuses('lead', LEAD.replace('{{review}}', '{{#if plan}}{{review}}{{/if}}'), /needs \{\{review\}\} in every case/)
  refuses('lead', LEAD.replace('{{ask}}', '{{#if one}}{{ask}}{{/if}}'), /needs \{\{ask\}\} in every case/)
  refuses('reviewer', '{{rules}} {{#if one}}{{task}}{{/if}}{{#if reviewer_a}}{{task}}{{/if}}', /in every case/)
  refuses('lead', `${LEAD}{{#if no_repo}}{{tsak}}{{/if}}`, /^\{\{tsak\}\} isn't one I know\. There are task, .*no_repo/)
  refuses('reviewer', '{{task}} {{ask}}', /^\{\{ask\}\} isn't one I know/)
  refuses('lead', `${LEAD}{{#if two}}`, /never closed/)
  refuses('lead', LEAD + 'x'.repeat(16_000), /too long/)
  refuses('command', 'Hi {{task}}', /no such prompt/)
  assert.equal(originalPrompt('lead').includes(LEAD), false)
  return seePrompts({ lead: 'claude', reviewers: 1, goal: 'plan' }).then(([lead]) => {
    assert.equal(lead.text, LEAD)
    changePrompt('lead', lead.original)
  })
})

test('a text of your own also says how to work in a folder with several repositories', async () => {
  changePrompt('lead', LEAD)
  const [lead] = await seePrompts({ lead: 'claude', reviewers: 1, goal: 'pr', workspace: folderWith({ api: newProject({ remote: false }) }) })
  assert.equal(lead.isOwn, true)
  assert.match(lead.results[0].text, /several inside\. In each one you change, create a branch[^]*review RUN-NAME <repo folder>\.\.\./)
  changePrompt('lead', lead.original)
})

test('a file changed by hand is checked too, before any chat opens', async () => {
  changePrompt('reviewer', 'Hello {{task}} {{rules}}')
  write(join(homedir(), '.adversarial-collab', 'prompts'), 'reviewer.md', '\uFEFF{{#if plan}}\r\nPlan of {{task}}\r\n{{else}}\r\nWork on {{task}}\r\n{{/if}}\r\n{{rules}}\r\n')
  const options = { lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), task: 'Fix it' }
  assert.deepEqual((await prompts(options)).reviewers, ["Plan of Fix it\nThis is planning only. Don't change anything in the project."])

  write(join(homedir(), '.adversarial-collab', 'prompts'), 'reviewer.md', 'Hello')
  const orca = fakeOrca()
  await assert.rejects(startRun(options, { orca }), /your own text for the reviewer\. The text needs \{\{task\}\}.*Edit the prompt in the panel/)
  assert.equal(orca.launched.length, 0)
  const [lead, reviewer] = await seePrompts(options)
  assert.deepEqual([lead.problem, lead.results.length], ['', 1])
  assert.match(reviewer.problem, /needs \{\{task\}\}/)
  assert.deepEqual([reviewer.text, reviewer.results], ['Hello', []], 'it can still be repaired in the panel')
  changePrompt('reviewer', reviewer.original)
})

test('a text from before there was work on this branch still works for everything else', async () => {
  const old = `{{task}} {{ask}} {{review}} ${['plan', 'pull_request', 'only_branch'].map((name) => `{{#if ${name}}}{{rules}}{{/if}}`).join('')}`
  assert.throws(() => changePrompt('lead', old), /needs \{\{rules\}\} in every case/, 'a new text has to work for that too')
  changePrompt('lead', LEAD)
  write(join(homedir(), '.adversarial-collab', 'prompts'), 'lead.md', old)
  const options = { lead: 'claude', reviewers: 1, workspace: newProject(), task: 'Fix it' }
  assert.match((await prompts({ ...options, goal: 'pr' })).lead, /^Fix it .*You make all the changes/)
  assert.match((await prompts({ ...options, goal: 'plan' })).lead, /^Fix it .*This is planning only/)

  const orca = fakeOrca()
  const problem = /your own text for the lead when the work stays on this branch\. The text needs \{\{rules\}\} in every case\..*Edit the prompt in the panel/
  await assert.rejects(startRun({ ...options, goal: 'current-branch' }, { orca }), problem)
  assert.equal(orca.launched.length, 0)
  assert.match((await seePrompts({ ...options, goal: 'current-branch' }))[0].problem, problem)
  assert.equal((await seePrompts({ ...options, goal: 'pr' }))[0].problem, '')

  // One that has them in every case needs no change to say it.
  changePrompt('lead', LEAD)
  assert.match((await prompts({ ...options, goal: 'current-branch' })).lead, /Work on the branch we're on, main, and don't create another one/)
  changePrompt('lead', originalPrompt('lead'))
})

test('a long task and a long text of your own still reach the agents', async () => {
  changePrompt('lead', `${LEAD}\n{{task}}\n${'More. '.repeat(850)}`)
  const options = { lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), task: `Fix "it" ${'all '.repeat(4000)}` }
  const made = await prompts(options)
  for (const text of [made.lead, ...made.reviewers]) assert.match(text, /it's in a file\. Read all of it first:\n.*request\.md/)
  assert.throws(() => changePrompt('lead', `${LEAD}\n${'{{ask}}'.repeat(1000)}`), /too long once every \{\{word\}\} in it is filled in/)
  assert.throws(() => changePrompt('lead', `${LEAD}\n{{#if task}}${'{{ask}}'.repeat(1000)}{{/if}}`), /too long once/)
  // Nothing opens when not even a file helps.
  changePrompt('lead', `${LEAD}\n${'{{task}}'.repeat(500)}`)
  const orca = fakeOrca()
  await assert.rejects(startRun(options, { orca }), /too long to start an agent with/)
  assert.equal(orca.launched.length, 0)
  changePrompt('lead', originalPrompt('lead'))
})

test('the originals pass their own check', () => {
  for (const role of ['lead', 'reviewer']) changePrompt(role, `${originalPrompt(role)} `)
})

test('titles come from the first line that says something', () => {
  assert.equal(titleOf('\n\n## Add CSV export\nmore'), 'Add CSV export')
  assert.equal(titleOf('Add a CSV export to the reports page and keep the current filters'), 'Add a CSV export to the reports page and keep…')
  assert.equal(titleOf('x'.repeat(80)).length, 49)
})
