import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { pauseOf, queuedViewOf, reviewsOf, shownBefore, viewOf } from '../src/view.mjs'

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
  asks: [],
  rounds: [],
  ...more
})
const two = { reviewers: ['A', 'B'].map((letter) => ({ letter, name: `Reviewer ${letter}`, agent: 'codex', sessionId: letter.toLowerCase() })) }
const chats = (states) => Object.entries(states).map(([orcaSessionId, state]) => ({ orcaSessionId, state }))
const round = (number, result, more) => ({ number, target: COMMIT, startedAt: NOW + number, result, moved: null, verdicts: { A: {}, B: {} }, ...more })
const doing = (view) => view.agents.map((agent) => agent.doing)
const see = (more, states = { lead: 'working', a: 'working', b: 'working' }, rest) => viewOf(run(more), { chats: chats(states), now: NOW, ...rest })

describe('what the panel says about each agent', () => {
  test('while they work', () => {
    assert.deepEqual(see().agents, [
      { name: 'Claude Code', role: 'Lead', setup: null, doing: 'Working', tone: 'accent' },
      { name: 'Codex', role: 'Reviewer', setup: null, doing: 'Writing its own take', tone: 'accent' }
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
      const { agents, notices } = see({}, { lead: 'working', a: state })
      assert.deepEqual(agents[1], { name: 'Codex', role: 'Reviewer', setup: null, doing: 'Needs you in its tab', tone: 'danger' })
      assert.deepEqual(notices, [{ tone: 'danger', title: 'The reviewer needs you', text: 'Answer in its chat tab.' }])
    }
    assert.deepEqual(doing(see({}, { lead: 'done', a: 'done' })), ['Stopped. Look at its tab', 'Waiting for the lead'])
    assert.deepEqual(doing(see({}, { lead: 'working' })), ['Working', 'Its tab is closed'])
  })

  test('while the chats open, and when one did not', () => {
    const opening = { status: 'starting', lead: { agent: 'claude', sessionId: null } }
    assert.deepEqual(doing(see(opening)), ['Opening', 'Writing its own take'])
    // One that never opened has nothing to say, but one that did may still be at work.
    assert.deepEqual(doing(see({ ...opening, status: 'failed', problem: 'No' })), ['Finishing up'])
    assert.deepEqual(see(opening).notices, [])
  })

  test('after the end, the idle and closed chats are one line', () => {
    const approved = { status: 'approved', rounds: [round(1, 'approved')], lead: { agent: 'claude', sessionId: 'lead', setup: 'Opus 5.6, High' } }
    const after = (states) => {
      const view = see(approved, states)
      return [doing(view), view.finished]
    }
    assert.deepEqual(after({ lead: 'working', a: 'done' }), [['Finishing up'], 'Reviewer (Codex)'])
    assert.deepEqual(after({ lead: 'done' }), [[], 'Lead (Claude Code, Opus 5.6, High), Reviewer (Codex)'])
    assert.equal(see({}, { lead: 'done', a: 'done' }).finished, '', 'before the end, nobody is finished')
  })

  test('an approval never hides that the lead needs the person', () => {
    // Marking the pull request ready may need a permission.
    const view = see({ status: 'approved', rounds: [round(1, 'approved')] }, { lead: 'blocked', a: 'done' })
    assert.deepEqual(view.notices.map(({ title }) => title), ['The lead needs you', 'Approved'])
    assert.deepEqual([doing(view), view.finished], [['Needs you in its tab'], 'Reviewer (Codex)'])
    assert.deepEqual(view.chats, ['lead', 'a'], 'the panel has to hear from every one of them')
  })
})

describe('what comes first', () => {
  const titles = (more, states) => see(more, states).notices.map(({ title, tone }) => [title, tone])

  test('whoever waits for the person, by name', () => {
    assert.deepEqual(titles({}, { lead: 'working', a: 'working' }), [])
    assert.deepEqual(titles(two, { lead: 'working', a: 'done', b: 'waiting' }), [['Reviewer B needs you', 'danger']])
    assert.deepEqual(titles(two, { lead: 'blocked', a: 'blocked', b: 'waiting' }), [['The lead, Reviewer A and Reviewer B need you', 'danger']])
  })

  test('a closed tab, but only while the task goes on', () => {
    assert.deepEqual(titles({}, { lead: 'working' }), [["The reviewer's tab is closed", 'danger']])
    assert.deepEqual(titles(two, {}), [['The tabs of the lead, Reviewer A and Reviewer B are closed', 'danger']])
    assert.deepEqual(titles({ status: 'needs-human', rounds: [round(1, 'blocked')] }, {}), [['No agreement after 1 rounds', 'warning']])
  })

  test('a lead that stopped, unless it can be waiting for a reviewer', () => {
    assert.deepEqual(titles({}, { lead: 'done', a: 'done' }), [['The lead stopped', 'warning']])
    assert.deepEqual(titles({}, { lead: 'done', a: 'working' }), [])
    assert.deepEqual(titles({}, { lead: 'done', a: 'blocked' }), [['The reviewer needs you', 'danger']])
  })
})

describe('what the panel says about the run', () => {
  test('the rounds, once it is over', () => {
    const verdicts = { A: { verdict: 'APPROVE' }, B: { verdict: 'BLOCK' } }
    const earlier = [round(1, 'blocked', { verdicts }), round(2, 'outdated', { moved: 'The latest commit changed during the review.' })]
    for (const last of [[], [round(3, null)]]) assert.deepEqual(see({ ...two, rounds: [...earlier, ...last] }).rounds, [], 'until then, what each agent is doing says enough')
    const { rounds } = see({ ...two, status: 'approved', rounds: [...earlier, round(3, 'approved', { verdicts: { A: { verdict: 'APPROVE' }, B: { verdict: 'APPROVE' } } })] })
    assert.deepEqual(rounds, [
      { number: 3, title: 'Round 3: approved', summary: 'A approved, B approved', detail: 'Commit 4f1c2ab.', startedAt: NOW + 3, isOpen: false },
      { number: 2, title: "Round 2: doesn't count", summary: 'A gave no verdict, B gave no verdict', detail: 'Commit 4f1c2ab. The latest commit changed during the review.', startedAt: NOW + 2, isOpen: false },
      { number: 1, title: 'Round 1: blocked', summary: 'A approved, B blocked', detail: 'Commit 4f1c2ab.', startedAt: NOW + 1, isOpen: false }
    ], 'the newest first')
    assert.deepEqual(see({ status: 'approved', rounds: [round(1, 'approved')] }).rounds, [{ number: 1, title: 'Round 1: approved', summary: '', detail: 'Commit 4f1c2ab.', startedAt: NOW + 1, isOpen: false }])
  })

  test('what each reviewer wrote in a round', () => {
    const line = (kind) => `VERDICT: ${kind} r1a-ab12 ${COMMIT}`
    const read = (A, B = {}) => reviewsOf(run({ ...two, rounds: [round(1, 'blocked', { verdicts: { A: { mark: 'r1a-ab12', ...A }, B: { mark: 'r1a-ab12', ...B } } })] }), 1)
    assert.deepEqual(read({ verdict: 'APPROVE', reply: `I tried three things.\n\n${line('APPROVE')}` }, { verdict: 'BLOCK', reply: `**B1** It breaks.\n\n\`\`\`\n${line('BLOCK')}\n\`\`\`` }), [
      { name: 'Reviewer A', verdict: 'Approved', tone: 'success', text: 'I tried three things.' },
      { name: 'Reviewer B', verdict: 'Blocked', tone: 'warning', text: '**B1** It breaks.' }
    ])
    const [a] = read({ verdict: 'BLOCK', reminded: true, reasons: 'B1: it breaks. So, no.', reply: line('BLOCK') })
    assert.deepEqual([a.verdict, a.text], ['Blocked', 'B1: it breaks. So, no.'], 'after a reminder, the reasons are in the reply before it')
    const both = `Fine, I think.\n${line('APPROVE')}\n${line('BLOCK')}`
    assert.equal(read({ verdict: 'APPROVE', reminded: true, reasons: both, reply: line('APPROVE') })[0].text, both, 'half of an unclear reply would say the opposite')
    for (const other of [line('BLOCK').replace('ab12', 'zz99'), line('BLOCK').replace(COMMIT, LATER)]) {
      const text = `This one is for something else:\n${other}`
      assert.equal(read({ verdict: 'APPROVE', reply: `${text}\n${line('APPROVE')}` })[0].text, text, 'only the line that counted goes')
    }
    for (const verdict of ['APPROVE', 'BLOCK']) assert.equal(read({ verdict, reply: line(verdict) })[0].text, 'It gave its verdict without a comment.')
    const unclear = `${line('APPROVE')}\n${line('BLOCK')}`
    assert.deepEqual(read({ verdict: null, reply: unclear })[0], { name: 'Reviewer A', verdict: 'No verdict', tone: 'neutral', text: unclear }, 'what was not clear is there to see')
    assert.equal(read({ verdict: null, reasons: 'Hm.', failed: 'Its chat is gone.' })[0].text, 'Hm.\n\nIts chat is gone.')
    assert.equal(read({})[0].text, 'It had not answered when this round ended.')
    const long = read({ verdict: 'BLOCK', reply: 'x'.repeat(70_000) })[0].text
    assert.ok(long.length < 17_000 && long.endsWith('(The rest is in its chat tab.)'), 'Orca refuses to draw a text that is too long')
  })

  test('an approval, until the branch gets another commit', () => {
    const approved = { status: 'approved', pullRequest: 'https://example.com/pull/1', rounds: [round(1, 'blocked'), round(2, 'approved', { target: LATER })] }
    const view = see(approved, {}, { tips: [LATER] })
    assert.deepEqual([view.notices, view.isApproved], [[{ tone: 'success', title: 'Approved', text: 'By the reviewer, on commit 9b7e310. Nothing was merged.' }], true])
    assert.equal(view.startedAt, NOW)
    assert.deepEqual(view.pullRequests, [{ url: 'https://example.com/pull/1', label: 'Open the pull request' }])
    assert.ok(view.isOver)
    // A branch that's gone was probably merged and deleted.
    assert.equal(see(approved, {}, { tips: [null] }).notices[0].title, 'Approved')
    const moved = see(approved, {}, { tips: [COMMIT] })
    assert.deepEqual([moved.notices[0].tone, moved.isApproved], ['warning', false])
    assert.match(moved.notices[0].text, /approval was for commit 9b7e310/)
  })

  test('commits in several repositories say where they are', () => {
    const commits = [{ repo: 'api', id: COMMIT, branch: 'csv', base: LATER, isPushed: true }, { repo: 'client/site', id: LATER, branch: 'csv', base: COMMIT, isPushed: true }]
    const approved = { status: 'approved', pullRequests: { api: 'https://example.com/api/1', 'client/site': 'https://example.com/site/2' }, rounds: [round(1, 'approved', { target: 'ab12', commits })] }
    const view = see(approved, {}, { tips: [COMMIT, LATER] })
    assert.equal(view.notices[0].text, 'By the reviewer, on commits 4f1c2ab in api, 9b7e310 in client/site. Nothing was merged.')
    assert.equal(view.rounds[0].detail, 'Commits 4f1c2ab in api, 9b7e310 in client/site.')
    assert.deepEqual(view.pullRequests, [
      { url: 'https://example.com/api/1', label: 'Open the pull request in api' },
      { url: 'https://example.com/site/2', label: 'Open the pull request in client/site' }
    ])
    const onlyApi = see({ ...approved, rounds: [...approved.rounds, round(2, 'approved', { commits: commits.slice(0, 1) })] })
    assert.deepEqual(onlyApi.pullRequests.map(({ label }) => label), ['Open the pull request in api'])
    const { title, text } = see(approved, {}, { tips: [COMMIT, COMMIT] }).notices[0]
    assert.equal(title, 'New commits since the approval')
    assert.match(text, /^They're in client\/site\. The approval was for commits 4f1c2ab in api, /)
    assert.equal(see(approved, {}, { tips: [null, LATER] }).notices[0].title, 'Approved')
  })

  test('an approved plan', () => {
    const view = see({ ...two, goal: 'plan', status: 'approved', rounds: [round(1, 'blocked', { plan: '# Too short' }), round(2, 'approved', { plan: '# The plan' })] })
    assert.equal(view.notices[0].text, 'By both reviewers, on plan version 2.')
    assert.equal(view.plan, '# The plan')
  })

  test('approved work on the branch that the user had', () => {
    const approved = { goal: 'current-branch', status: 'approved' }
    const commit = (repo, branch) => ({ repo, id: COMMIT, branch, base: LATER, isPushed: true })
    const text = (...commits) => see({ ...approved, rounds: [round(1, 'approved', { commits })] }).notices.at(-1).text
    assert.equal(text(commit('', 'main')), 'By the reviewer, on commit 4f1c2ab. The work is on main.')
    assert.match(text(commit('api', 'main'), commit('docs', 'main'), commit('site', 'dev')), /The work is on main, dev\.$/)
  })

  test('a reviewer that the user stopped, until they let it go on', () => {
    const stopped = { letter: 'A', mark: 'r1a-ab12', stopped: true }
    const paused = (message, more = { rounds: [round(1, 'blocked')] }) => see({ ...two, ...more, sent: [message] }, { lead: 'done', a: 'done', b: 'done' })
    assert.deepEqual(paused(stopped).stops, ['r1a-ab12'])
    assert.deepEqual(paused(stopped).notices.map(({ title }) => title), ['Reviewer A was stopped'], 'and not that the lead stopped, because it has to wait')
    assert.deepEqual([paused({ ...stopped, resumed: true })].map(({ stops, notices }) => [stops, notices[0].title]), [[[], 'The lead stopped']])
    const approved = { status: 'approved', goal: 'plan', rounds: [round(1, 'approved', { plan: '# The plan' })] }
    const { isApproved, isOver, plan } = paused(stopped, approved)
    assert.deepEqual([isApproved, isOver, plan], [false, false, null], 'an approval waits too')
    assert.equal(paused({ ...stopped, resumed: true }, approved).plan, '# The plan')
    assert.deepEqual(pauseOf(run({ ...two, sent: [stopped] })), { id: run().id, title: run().title, who: 'Reviewer A was stopped', stops: ['r1a-ab12'] })
    assert.equal(pauseOf(run()), null)
  })

  test('no agreement, from before there was no limit', () => {
    const { notices, isOver, isApproved, rounds } = see({ status: 'needs-human', rounds: [1, 2, 3].map((number) => round(number, 'blocked')) })
    assert.deepEqual([notices[0].title, notices[0].tone, isOver, isApproved], ['No agreement after 3 rounds', 'warning', true, false])
    assert.deepEqual(rounds.map(({ number, isOpen }) => [number, isOpen]), [[3, true], [2, false], [1, false]], 'the last reasons are there to decide with')
  })

  test('a start that failed can be tried again with the same request', () => {
    const view = see({ status: 'failed', problem: "Orca can't open it", goal: 'branch' })
    assert.equal(view.notices.at(-1).text, "Orca can't open it")
    assert.deepEqual(view.retry, { task: 'Add a CSV export', lead: 'claude', reviewers: ['codex'], goal: 'pr' })
    assert.equal(see().retry, null)
    for (const goal of ['pr', 'current-branch', 'plan']) assert.equal(see({ status: 'failed', goal }).retry.goal, goal)
  })

  test('a start that was cut short is not shown as opening forever', () => {
    const starting = { status: 'starting', ...two, lead: { agent: 'claude', sessionId: null } }
    assert.deepEqual(see(starting, {}, { now: NOW + 60_000 }).notices, [])
    const stuck = see(starting, {}, { now: NOW + 6 * 60_000 })
    assert.match(stuck.notices[0].text, /Orca closed while the chats were opening/)
    assert.deepEqual([stuck.isOver, stuck.retry.reviewers], [true, ['codex', 'codex']])
  })
})

describe('tasks in a queue', () => {
  const state = (...args) => see(...args).state.text
  test('how each task is, in a word or two', () => {
    assert.equal(state(), 'Working')
    assert.equal(state({}, { lead: 'done', a: 'done' }), 'Stopped')
    assert.equal(state({}, { lead: 'done', a: 'working' }), 'Working', 'the lead can be waiting for it')
    assert.equal(state({}, { lead: 'blocked', a: 'done' }), 'Needs you')
    assert.equal(state({}, { a: 'done' }), 'Tab closed')
    assert.equal(state({ status: 'starting' }), 'Opening')
    assert.equal(state({ status: 'failed' }), "Didn't start")
    assert.equal(state({ status: 'failed', lead: { agent: 'codex', sessionId: null, step: 'sending' } }), 'Unclear')
    assert.equal(state({ sent: [{ mark: 'r1a', letter: 'A', stopped: true }] }), 'Paused')
    const approved = { status: 'approved', rounds: [round(1, 'approved', { branch: 'feature' })] }
    assert.equal(state(approved, { lead: 'done', a: 'done' }), 'Approved')
    assert.equal(state(approved, { lead: 'working', a: 'done' }), 'Finishing up')
    assert.equal(state(approved, { lead: 'done', a: 'done' }, { tips: [LATER] }), 'New commits')
    assert.deepEqual(see().queued, null)
    assert.deepEqual([see().isFromQueue, see({ queue: {} }).isFromQueue], [false, true])
  })

  test('which branch and pull request a task depends on', () => {
    const before = { title: 'The first thing' }
    const onto = { branch: 'a', name: 'a', pullRequest: 'https://github.com/a/b/pull/1' }
    assert.deepEqual(see().builtOn, [])
    assert.deepEqual(see({ before, start: { onto } }).builtOn, [{ text: 'Built on a, the branch of "The first thing", so it depends on that pull request.', url: onto.pullRequest }])
    assert.deepEqual(see({ before, start: { onto: { ...onto, pullRequest: null } } }).builtOn, [{ text: 'Built on a, the branch of "The first thing".', url: null }])
    // Git couldn't read one of them. That's no reason for the panel to stop working.
    assert.deepEqual(see({ before, start: { repos: { api: { onto }, docs: {}, broken: null } } }).builtOn.map(({ text }) => text), ['In api: Built on a, the branch of "The first thing", so it depends on that pull request.'])
  })

  test('what was chosen for a task that waits, and why it waits', () => {
    const queue = { when: 'finished', from: 'default', merge: false, deleteBranch: false, waiting: null }
    const viewFor = (goal, more, isNext = true) => queuedViewOf(run({ status: 'queued', goal, queue: { ...queue, ...more } }), { before: shownBefore(run({ id: 'one', title: 'One' })), isNext, main: 'trunk' })
    const choices = (...args) => viewFor(...args).queued.choices.slice(0, 3).map(({ value }) => value)
    assert.deepEqual(choices('pr'), ['When "One" is finished', 'The latest trunk', 'A pull request'])
    assert.deepEqual(choices('pr', { from: 'previous' }), ['When "One" is finished', 'The branch of "One"', 'A pull request into that branch'])
    assert.deepEqual(choices('current-branch'), ['When "One" is finished', 'The latest trunk', 'Commits on trunk itself'])
    assert.deepEqual(choices('current-branch', { from: 'previous' }), ['When "One" is finished', 'The branch of "One"', 'Commits on that branch'])
    assert.deepEqual(choices('plan', { when: 'merged' }), ['When somebody has merged the pull request of "One"', 'The latest trunk', 'A plan only'])
    assert.equal(choices('pr', { when: 'merged', merge: true })[0], 'When "One" is finished and its pull request is merged for you')
    assert.equal(choices('pr', { when: 'merged', merge: true, deleteBranch: true })[0], 'When "One" is finished and its pull request is merged for you, and its branch deleted')
    assert.equal(viewFor('pr', { waiting: 'Because.' }).queued.waiting, 'Because.')
    assert.equal(viewFor('pr', { waiting: 'Old.' }, false).queued.waiting, 'Waits for "One", which waits too.')
    assert.deepEqual([viewFor('pr').state.text, viewFor('pr', {}, false).state.text], ['Next', 'Queued'])
  })
})
