// What the lead and the reviewers of a task in the queue really get, for each way that it can finish.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { git, newProject } from './helpers.mjs'
import { newQueue } from './queue-helpers.mjs'
import { placeLater, settingsOf } from '../src/queue.mjs'
import { seePrompts } from '../src/start.mjs'
import { loadRun } from '../src/store.mjs'

const TASK = 'Add a CSV export to the reports page.'
const ENDS = { pr: /^The user wants a PR in the end, which is a draft until the work is approved\. An approval counts for exactly the commit that was reviewed\.$/, 'current-branch': /^The user wants the commits on that branch in the end\. /, plan: /^The user wants a plan in the end\. / }
const REQUIRED = { pr: 'open a draft PR for the review', 'current-branch': 'Commit and push as you go, with exactly this command', plan: 'Write the plan to a file outside the repo' }

/** A first task that's ready with its pull request from `a`, and one that started after it. */
async function second(more, texts) {
  const world = await newQueue()
  const id = await world.add({ task: TASK, reviewers: ['codex', 'codex'], ...more, ...(texts ? { texts } : {}) })
  const a = await world.approved(world.first, 'a')
  world.hub.set('a', { isDraft: false })
  await world.started(id)
  return { ...world, id, a, before: loadRun(id).before }
}

/** The lines that the queue adds to what the same task would get without it, for each agent. */
async function addedTo({ folder, id, textFor }, goal) {
  const [lead, reviewers] = await seePrompts({ lead: 'claude', reviewers: ['codex', 'codex'], goal, workspace: folder })
  return ['lead', 'A', 'B'].map((letter, index) => {
    const usual = (letter === 'lead' ? lead.results[0] : reviewers.results[index - 1]).text.split('\n')
    const text = textFor(id, letter).replaceAll(id, 'RUN-NAME').replace(TASK, '(what you type above)').split('\n')
    assert.deepEqual(usual.filter((line) => !text.includes(line)), [], 'nothing of it is missing')
    return text.filter((line) => !usual.includes(line))
  })
}

describe('what the agents of a task in the queue get', { concurrency: 6 }, () => {
  for (const goal of ['pr', 'current-branch', 'plan']) {
    for (const from of ['default', 'previous']) {
      test(`${goal}, from the ${from === 'default' ? 'default branch' : 'branch of the task before'}`, async () => {
        const world = await second({ goal, from })
        const { id, a, before, textFor, hub } = world
        assert.ok(textFor(id).startsWith(TASK))
        assert.ok(['A', 'B'].every((letter) => textFor(id, letter).includes(TASK)))
        assert.ok(textFor(id).includes(REQUIRED[goal]), 'how it finishes is there as always')

        // One paragraph with facts is everything that the queue adds. All the rest is as in any other task.
        const added = await addedTo(world, goal)
        const [url] = hub.pulls().map(({ url }) => url)
        for (const [index, lines] of added.entries()) {
          // The reviewers' own text doesn't say what the user wants to have in the end.
          assert.equal(lines.length, index ? 2 : 1, lines.join('\n'))
          if (index) assert.match(lines[1], ENDS[goal])
          assert.match(lines[0], /^This task waited in a queue behind another one, "The first thing", which is finished\. /)
          assert.ok(lines[0].includes(url) && lines[0].includes(`commit ${(from === 'default' ? hub.tip('main') : a).slice(0, 12)}`), lines[0])
          assert.ok(lines[0].length < 520, 'and it is short')
          assert.doesNotMatch(lines[0], /\b(first|then|step|before you|make sure|must|always)\b(?! thing)/i, 'it says what is true and what has to be, not how to get there')
        }
        assert.deepEqual(added[1], added[2], 'both reviewers hear the same')
        assert.equal(before.title, 'The first thing')
      })
    }
  }

  test('texts of your own, with the limits that nobody can take out', async () => {
    const { id, textFor } = await second({ goal: 'pr', from: 'previous' }, { lead: 'MY LEAD {{task}}\n{{rules}}\n{{ask}} {{review}}', reviewer: 'MY {{reviewer_name}} {{task}}\n{{rules}}' })
    assert.match(textFor(id), new RegExp(`^MY LEAD ${TASK}\nThis task waited in a queue[^\n]*Your PR has to go into \`a\`, not into \`main\`[^\n]*\nWhat I want in the end is a PR\\. It's a draft for the review\\. It's done when \`review\` has approved your latest commit, the checks pass and the PR is marked ready\\. Merging is up to me\\.\n\nYou make all the changes\\. Reviewers don't touch the repo\\.\n`))
    assert.match(textFor(id, 'B'), new RegExp(`^MY Reviewer B ${TASK}\nThis task waited in a queue[^\n]*\nThe user wants a PR in the end, which is a draft until the work is approved\\. An approval counts for exactly the commit that was reviewed\\.\\n\\n`))
    assert.doesNotMatch(textFor(id), /Brainstorm/)
  })

  test('the panel shows them before anybody knows how the task before ends', async () => {
    const folder = newProject()
    git(folder, 'remote', 'set-url', 'origin', 'https://github.com/a/b')
    const { first } = await newQueue({ folder, hub: null })
    for (const [goal, from, says] of [['pr', 'previous', /into `BRANCH-BEFORE`, not into `main`/], ['pr', 'default', /Start from the latest `main`, commit COMMIT/], ['current-branch', 'previous', /`BRANCH-BEFORE` has that work already/], ['plan', 'default', /This plan is about the latest `main`/]]) {
      const queue = { after: first, when: 'finished', from, chosen: {}, texts: { lead: 'MINE {{task}} {{rules}} {{ask}} {{review}}', reviewer: null } }
      const [lead, reviewer] = await seePrompts({ lead: 'claude', reviewers: ['codex'], goal, workspace: folder, ...queue }, { texts: settingsOf(queue).texts, place: placeLater })
      assert.deepEqual([lead.problem, lead.isOwn, reviewer.isOwn], ['', true, false])
      assert.match(lead.results[0].text, says)
      assert.match(lead.results[0].text, /^MINE /)
    }
  })
})
