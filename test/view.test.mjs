import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { viewOf } from '../src/view.mjs'

const NOW = 1_000_000_000
const COMMIT = '4f1c2ab9d0e14f1c2ab9d0e14f1c2ab9d0e14f1c'
const LATER = '9b7e310c2d4f9b7e310c2d4f9b7e310c2d4f9b7e'

const run = (more) => ({
  id: 'csv-1a2b',
  title: 'Add a CSV export',
  task: 'Add a CSV export',
  createdAt: NOW,
  status: 'running',
  goal: 'pr',
  lead: { agent: 'claude', sessionId: 'lead' },
  reviewers: [{ letter: 'A', name: 'Reviewer', agent: 'codex', sessionId: 'a' }],
  maxRounds: 3,
  asks: [],
  rounds: [],
  ...more
})
const two = { reviewers: ['A', 'B'].map((letter) => ({ letter, name: `Reviewer ${letter}`, agent: 'codex', sessionId: letter.toLowerCase() })) }
const chats = (states) => Object.entries(states).map(([orcaSessionId, state]) => ({ orcaSessionId, state }))
const round = (number, result, more) => ({ number, target: COMMIT, result, moved: null, verdicts: { A: {}, B: {} }, ...more })
const doing = (view) => view.agents.map((agent) => agent.doing)
const see = (more, states = { lead: 'working', a: 'working', b: 'working' }, rest) => viewOf(run(more), { chats: chats(states), now: NOW, ...rest })

describe('what the panel says about each agent', () => {
  test('while they work', () => {
    assert.deepEqual(see().agents, [
      { name: 'Claude Code', role: 'Lead', setup: null, sessionId: 'lead', doing: 'Working', tone: 'accent' },
      { name: 'Codex', role: 'Reviewer', setup: null, sessionId: 'a', doing: 'Writing its own take', tone: 'accent' }
    ])
    assert.deepEqual(doing(see({ asks: [{ to: { A: { sentAt: 1 } } }] })), ['Asking for opinions', 'Answering the lead'])
    assert.deepEqual(doing(see({ asks: [{ to: { A: { sentAt: 1, reply: 'Yes' } } }] }, { lead: 'working', a: 'done' })), ['Working', 'Waiting for the lead'])
    assert.deepEqual(doing(see({ asks: [{ to: { A: { sentAt: 1, failed: 'No' } } }] }, { lead: 'working', a: 'done' })), ['Working', 'Waiting for the lead'])
  })

  test('which model it was started with, when somebody chose one', () => {
    const { agents } = see({ lead: { agent: 'claude', sessionId: 'lead', model: 'opus', effort: 'high', setup: 'Opus 5.6, High' } })
    assert.deepEqual(agents.map(({ setup }) => setup), ['Opus 5.6, High', null])
  })

  test('during a round, each reviewer from its question to its verdict', () => {
    const verdicts = { A: { sentAt: 1 }, B: {} }
    const see2 = (a, b) => doing(see({ ...two, rounds: [round(1, null, { verdicts })] }, { lead: 'working', a, b }))
    assert.deepEqual(see2('working', 'done'), ['Waiting for the review', 'Reviewing', 'Waiting for the lead'])
    verdicts.B.sentAt = 1
    assert.deepEqual(see2('done', 'working'), ['Waiting for the review', 'Gave its verdict', 'Reviewing'])
    verdicts.A.failed = 'Its chat is gone.'
    assert.deepEqual(see2('done', 'working'), ['Waiting for the review', 'Waiting for the lead', 'Reviewing'])
  })

  test('only the reviewer that was asked is answering', () => {
    const view = see({ ...two, asks: [{ to: { B: { sentAt: 1 } } }] }, { lead: 'working', a: 'done', b: 'working' })
    assert.deepEqual(doing(view), ['Asking for opinions', 'Waiting for the lead', 'Answering the lead'])
  })

  test('when one of them needs the person', () => {
    for (const state of ['blocked', 'waiting']) {
      const { agents } = see({}, { lead: 'working', a: state })
      assert.deepEqual(agents[1], { name: 'Codex', role: 'Reviewer', setup: null, sessionId: 'a', doing: 'Needs you in its tab', tone: 'danger' })
    }
    assert.deepEqual(doing(see({}, { lead: 'done', a: 'done' })), ['Stopped. Look at its tab', 'Waiting for the lead'])
    assert.deepEqual(doing(see({}, { lead: 'working' })), ['Working', 'Its tab is closed'])
  })

  test('while the chats open, and when one did not', () => {
    const opening = { status: 'starting', lead: { agent: 'claude', sessionId: null } }
    assert.deepEqual(doing(see(opening)), ['Opening', 'Writing its own take'])
    assert.deepEqual(doing(see({ ...opening, status: 'failed', problem: 'No' })), ["Didn't open", 'Finishing up'])
  })

  test('after the end, an idle or closed chat is just finished', () => {
    const approved = { status: 'approved', rounds: [round(1, 'approved')] }
    assert.deepEqual(doing(see(approved, { lead: 'working', a: 'done' })), ['Finishing up', 'Finished'])
    assert.deepEqual(doing(see(approved, { lead: 'done' })), ['Finished', 'Finished'])
    // Marking the pull request ready may need a permission.
    assert.deepEqual(doing(see(approved, { lead: 'blocked', a: 'done' })), ['Needs you in its tab', 'Finished'])
  })
})

describe('what the panel says about the run', () => {
  test('rounds', () => {
    const verdicts = { A: { verdict: 'APPROVE' }, B: { verdict: 'BLOCK' } }
    const { rounds } = see({ ...two, rounds: [round(1, 'blocked', { verdicts }), round(2, 'outdated', { moved: 'The latest commit changed during the review.' }), round(3, null)] })
    assert.deepEqual(rounds, [
      { title: 'Round 1: blocked', detail: 'Commit 4f1c2ab. Reviewer A approved, Reviewer B blocked', tone: 'danger' },
      { title: "Round 2: doesn't count", detail: 'Commit 4f1c2ab. The latest commit changed during the review. Reviewer A gave no verdict, Reviewer B gave no verdict', tone: 'warning' },
      { title: 'Round 3 of 3: in review', detail: 'Commit 4f1c2ab', tone: 'accent' }
    ])
    assert.deepEqual(see({ rounds: [round(1, 'approved')] }).rounds, [{ title: 'Round 1: approved', detail: 'Commit 4f1c2ab', tone: 'success' }])
  })

  test('an approval, until the branch gets another commit', () => {
    const approved = { status: 'approved', pullRequest: 'https://example.com/pull/1', rounds: [round(1, 'blocked'), round(2, 'approved', { target: LATER })] }
    const view = see(approved, {}, { tips: [LATER] })
    assert.deepEqual(view.notice, { tone: 'success', title: 'Approved', text: 'By the reviewer, on commit 9b7e310. Nothing was merged.' })
    assert.deepEqual(view.pullRequests, [{ url: 'https://example.com/pull/1', label: 'Open the pull request' }])
    assert.ok(view.isOver)
    // A branch that's gone was probably merged and deleted.
    assert.equal(see(approved, {}, { tips: [null] }).notice.title, 'Approved')
    const moved = see(approved, {}, { tips: [COMMIT] }).notice
    assert.equal(moved.tone, 'warning')
    assert.match(moved.text, /approval was for commit 9b7e310/)
  })

  test('commits in several repositories say where they are', () => {
    const commits = [{ repo: 'api', id: COMMIT, branch: 'csv', base: LATER, isPushed: true }, { repo: 'client/site', id: LATER, branch: 'csv', base: COMMIT, isPushed: true }]
    const approved = { status: 'approved', pullRequests: { api: 'https://example.com/api/1', 'client/site': 'https://example.com/site/2' }, rounds: [round(1, 'approved', { target: 'ab12', commits })] }
    const view = see(approved, {}, { tips: [COMMIT, LATER] })
    assert.equal(view.notice.text, 'By the reviewer, on commits 4f1c2ab in api, 9b7e310 in client/site. Nothing was merged.')
    assert.equal(view.rounds[0].detail, 'Commits 4f1c2ab in api, 9b7e310 in client/site')
    assert.deepEqual(view.pullRequests, [
      { url: 'https://example.com/api/1', label: 'Open the pull request in api' },
      { url: 'https://example.com/site/2', label: 'Open the pull request in client/site' }
    ])
    const onlyApi = see({ ...approved, rounds: [...approved.rounds, round(2, 'approved', { commits: commits.slice(0, 1) })] })
    assert.deepEqual(onlyApi.pullRequests.map(({ label }) => label), ['Open the pull request in api'])
    const { title, text } = see(approved, {}, { tips: [COMMIT, COMMIT] }).notice
    assert.equal(title, 'New commits since the approval')
    assert.match(text, /^They're in client\/site\. The approval was for commits 4f1c2ab in api, /)
    assert.equal(see(approved, {}, { tips: [null, LATER] }).notice.title, 'Approved')
  })

  test('an approved plan', () => {
    const view = see({ ...two, goal: 'plan', status: 'approved', rounds: [round(1, 'blocked', { plan: '# Too short' }), round(2, 'approved', { plan: '# The plan' })] })
    assert.equal(view.notice.text, 'By both reviewers, on plan version 2.')
    assert.equal(view.plan, '# The plan')
  })

  test('approved work on the branch that the user had', () => {
    const approved = { goal: 'current-branch', status: 'approved' }
    const commit = (repo, branch) => ({ repo, id: COMMIT, branch, base: LATER, isPushed: true })
    const text = (...commits) => see({ ...approved, rounds: [round(1, 'approved', { commits })] }).notice.text
    assert.equal(text(commit('', 'main')), 'By the reviewer, on commit 4f1c2ab. The work is on main.')
    assert.match(text(commit('api', 'main'), commit('docs', 'main'), commit('site', 'dev')), /The work is on main, dev\.$/)
  })

  test('no agreement', () => {
    const { notice, isOver } = see({ status: 'needs-human', rounds: [1, 2, 3].map((number) => round(number, 'blocked')) })
    assert.deepEqual([notice.title, notice.tone, isOver], ['No agreement after 3 rounds', 'warning', true])
  })

  test('a start that failed can be tried again with the same request', () => {
    const view = see({ status: 'failed', problem: "Orca can't open it", goal: 'branch' })
    assert.equal(view.notice.text, "Orca can't open it")
    assert.deepEqual(view.retry, { task: 'Add a CSV export', reviewers: '1', goal: 'pr' })
    assert.equal(see().retry, null)
    for (const goal of ['pr', 'current-branch', 'plan']) assert.equal(see({ status: 'failed', goal }).retry.goal, goal)
  })

  test('a start that was cut short is not shown as opening forever', () => {
    const starting = { status: 'starting', ...two, lead: { agent: 'claude', sessionId: null } }
    assert.equal(see(starting, {}, { now: NOW + 60_000 }).notice, null)
    const stuck = see(starting, {}, { now: NOW + 6 * 60_000 })
    assert.match(stuck.notice.text, /Orca closed while the chats were opening/)
    assert.deepEqual([stuck.isOver, stuck.retry.reviewers], [true, '2'])
  })
})
