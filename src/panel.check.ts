// Every state of the panel, for `orca plugin check .` and `orca plugin shot . --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { Agent, Before, Model, Prompt, Review, TaskLine, View } from './protocol'

const context = { workspaceId: 'identity:my-app', branch: 'main', displayName: 'my-app', terminals: [] }
const workspace = { id: context.workspaceId, name: 'my-app', branch: 'main', isOnThisComputer: true }

const levels = (...values: string[]) => values.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }))
const model = (id: string, label: string, isDefault = false, efforts = levels('low', 'medium', 'high', 'extra high', 'max')): Model => ({ id, label, isDefault, efforts, ultracode: /Opus|Fable/.test(label) })
const models = {
  claude: { models: [model('opus', 'Opus 5.6', true), model('fable', 'Fable 5.2'), model('haiku', 'Haiku 4.5', false, [])], problem: '' },
  codex: { models: [model('astra', 'GPT-6.3-Astra', true), model('luna', 'GPT-6-Luna')], problem: '' },
  antigravity: { models: [model('neon', 'Gemini Neon', true, levels('low', 'medium', 'high')), model('carbon', 'Gemini Carbon', false, levels('low', 'medium', 'high'))], problem: '' }
}
const { antigravity: _, ...withoutAntigravity } = models
const prompt = (role: Prompt['role'], text: string, ...names: string[]): Prompt => ({
  role, text: `{{task}}\n\n${text}`, original: `{{task}}\n\n${text}`, isOwn: role === 'reviewer', problem: '',
  results: names.map((name) => ({ name, text: `(what you type above)\n\n${text}` }))
})
const prompts = [
  prompt('lead', 'You lead this task. Talk to the reviewers with `{{ask}}`, and get a verdict with `{{review}}`.', 'Lead'),
  prompt('reviewer', 'Find out what is wrong before the user does.', 'Reviewer A', 'Reviewer B')
]

const ago = (minutes: number) => Date.now() - minutes * 60_000
const blocked = { number: 1, title: 'Round 1: blocked', summary: 'A approved, B blocked', detail: 'Commit 4f1c2ab.', startedAt: ago(25), isOpen: false }
const approved = { number: 2, title: 'Round 2: approved', summary: 'A approved, B approved', detail: 'Commit 9b7e310.', startedAt: ago(9), isOpen: false }
const reviews: Review[] = [
  { name: 'Reviewer A', verdict: 'Approved', tone: 'success', text: 'I tried an empty report, 10,000 rows and names with accents. All of them open in Excel.' },
  { name: 'Reviewer B', verdict: 'Blocked', tone: 'warning', text: '**B1**, `export.js:42`. A name with a comma ends up in two columns, because the cell has no quotes. Whoever opens the file sees every value after it in the wrong place.' }
]

const working: View = {
  id: 'csv-1a2b',
  title: 'Add a CSV export to the reports page',
  startedAt: ago(48),
  state: { text: 'Working', tone: 'accent' },
  isOver: false,
  isApproved: false,
  stops: [],
  mayStillWork: false,
  notices: [],
  chats: ['lead', 'a', 'b'],
  agents: [
    { name: 'Claude Code', role: 'Lead', setup: 'Fable 5.2, High, Ultracode', doing: 'Waiting for the review', tone: 'accent' },
    { name: 'Antigravity', role: 'Reviewer A', setup: null, doing: 'Reviewing', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer B', setup: 'GPT-6-Luna', doing: 'Reviewing', tone: 'accent' }
  ],
  finished: '',
  rounds: [],
  pullRequests: [{ url: 'https://github.com/example/my-app/pull/12', label: 'Open the pull request' }],
  builtOn: [],
  queued: null,
  isFromQueue: false,
  plan: null,
  retry: null
}
const needsYou = { doing: 'Needs you in its tab', tone: 'danger' as const }
const finished: View = {
  ...working,
  state: { text: 'Approved', tone: 'success' },
  isOver: true,
  isApproved: true,
  notices: [{ tone: 'success', title: 'Approved', text: 'By both reviewers, on commit 9b7e310. Nothing was merged.' }],
  agents: [],
  finished: 'Lead (Claude Code, Fable 5.2, High), Reviewer A (Antigravity), Reviewer B (Codex, GPT-6-Luna)',
  rounds: [approved, blocked]
}

/** What the panel hears when it looks. */
const looking = (more = {}) => ({ workspace, run: null as View | null, paused: [], tasks: [] as TaskLine[], last: null as Before | null, main: 'main', hasCommand: false, chosen: {}, edited: [], ...more })
const seeing = (run: View | null, more = {}) => ({
  requests: { 'collab.look': looking({ run }), 'collab.models': models, 'collab.prompts': prompts, 'collab.reviews': reviews, ...more },
  events: [{ event: 'workspace.changed' as const, payload: { context } }]
})

const before: Before = { id: working.id, version: '1', title: working.title, goal: 'pr', branch: 'csv-export' }
const inQueue: View = {
  ...working, id: 'xlsx-5e6f', title: 'Add an Excel export next to it', startedAt: ago(3), state: { text: 'Next', tone: 'accent' }, chats: [], agents: [], pullRequests: [], isFromQueue: true,
  queued: {
    before,
    waiting: '"Add a CSV export to the reports page" is approved, but the lead is still working.',
    choices: [
      { label: 'It can start', value: 'When "Add a CSV export to the reports page" is finished' }, { label: 'It starts from', value: 'The branch of "Add a CSV export to the reports page"' },
      { label: 'It finishes with', value: 'A pull request into that branch' }, { label: 'Lead', value: 'Claude Code, Opus 5.6, High, Ultracode' }, { label: 'Reviewer A', value: 'Antigravity' }, { label: 'Reviewer B', value: 'Codex, GPT-6-Luna' }
    ]
  }
}
const tasks: TaskLine[] = [
  { id: 'login-3c4d', title: 'Fix the login page on small screens', text: 'Approved', tone: 'success', isQueued: false, note: null, chats: [] },
  { id: working.id, title: working.title, text: 'Working', tone: 'accent', isQueued: false, note: null, chats: [] },
  { id: inQueue.id, title: inQueue.title, text: 'Next', tone: 'accent', isQueued: true, note: inQueue.queued!.waiting, chats: [] },
  { id: 'docs-7a8b', title: 'Describe both exports in the user guide', text: 'Queued', tone: 'neutral', isQueued: true, note: 'Waits for "Add an Excel export next to it", which waits too.', chats: [] }
]
/** The form for the queue, for a new task or for one that's there. */
const queueing = (more = {}, id = 'new', seen = {}) => ({
  ...seeing(null, { 'collab.look': looking({ run: id === 'new' ? working : inQueue, last: before, tasks, ...seen }) }),
  persisted: {
    workspace: {
      queueing: id, ...(id === 'new' ? {} : { shown: id }),
      queued: { [id]: { after: before.id, version: before.version, task: 'Add an Excel export next to it.', reviewers: '2', goal: 'pr', lead: 'claude', chosen: { reviewers: { A: 'antigravity', B: 'codex' } }, texts: {}, drafts: {}, otherTask: null, when: 'finished', from: 'default', merge: false, deleteBranch: false, ...more } }
    }
  }
})
const failedInQueue: View = {
  ...finished, id: inQueue.id, title: inQueue.title, state: { text: "Didn't start", tone: 'danger' }, isApproved: false, isFromQueue: true, chats: [], finished: '', rounds: [], pullRequests: [],
  notices: [{ tone: 'danger', title: "It couldn't start", text: "Orca can't open Codex." }], retry: { task: 'Add an Excel export', lead: 'claude', reviewers: ['antigravity', 'codex'], goal: 'pr' }
}

const refining = (more = {}) => ({
  ...seeing(null, { 'collab.refined': { state: 'working', text: '' }, ...more }),
  persisted: { workspace: { ...twoReviewers, refining: { sessionId: 'refiner', mark: 'tag', model: 'Opus 5.6', agent: 'codex', task: twoReviewers.form.task, state: 'working' } } }
})

const twoReviewers = { form: { task: 'Add a CSV export to the reports page. Keep the current filters.', reviewers: '2', goal: 'pr' } }
/** One reviewer of each agent that doesn't lead. */
const oneOfEach = (A: Agent, B: Agent, more = {}) => ({ 'collab.look': looking({ chosen: { reviewers: { A, B }, ...more } }) })

export default defineCheck({
  form: seeing(null),
  'Ultracode on for one reviewer, and not available for the other': {
    ...seeing(null, oneOfEach('claude', 'claude', { A: { claude: { model: '', effort: '', ultracode: true } }, B: { claude: { model: 'haiku', effort: '', ultracode: true } } })),
    persisted: { plugin: { lead: 'codex' }, workspace: twoReviewers }
  },
  'form with text': { ...seeing(null, oneOfEach('antigravity', 'codex')), persisted: { plugin: { lead: 'claude' }, workspace: twoReviewers } },
  'Antigravity leads': { ...seeing(null, oneOfEach('claude', 'codex')), persisted: { plugin: { lead: 'antigravity' }, workspace: twoReviewers } },
  // Then there's only one agent for each reviewer, so nothing to choose.
  'form without Antigravity': { ...seeing(null, { 'collab.models': withoutAntigravity }), persisted: { workspace: twoReviewers } },
  'form with a long task': {
    ...seeing(null),
    persisted: { workspace: { form: { ...twoReviewers.form, reviewers: '1', task: ['Add a CSV export to the reports page.', ...['Every row that matches the current filters, not only the visible page.', 'The same columns, in the same order.', 'Names with commas and quotes stay in one cell.', 'The file opens in Excel with the right accents.', 'A report without rows still has a header.'].map((line, index) => `${index + 1}. ${line}`)].join('\n\n') } } }
  },
  'form with models': {
    ...seeing(null, {
      ...oneOfEach('codex', 'codex', { lead: { claude: { model: 'fable', effort: 'extra high' } }, A: { codex: { model: 'astra', effort: 'max' } }, B: { codex: { model: 'gone', effort: 'low' } } })
    }),
    persisted: { workspace: twoReviewers }
  },
  'refining the task': refining(),
  'the refiner needs you': refining({ 'collab.refined': { state: 'needs-user', text: '' } }),
  'the refiner stopped': refining({ 'collab.refined': { state: 'stopped', text: '' } }),
  'the refiner is gone': refining({ 'collab.refined': { state: 'failed', text: "The refiner's tab was closed before it finished." } }),
  'refined task': refining({ 'collab.refined': { state: 'done', text: 'Add a CSV export to the reports page.\n\nIt has every row that matches the current filters, not only the visible page.' } }),
  'refined task that asks for another ending': refining({ 'collab.refined': { state: 'done', text: 'Write a plan for a CSV export on the reports page. Nothing in the project changes for now.', wants: 'plan' } }),
  'long refined task': refining({ 'collab.refined': { state: 'done', text: 'Add a CSV export to the reports page. Keep the current filters.\n\n'.repeat(300) } }),
  'refined task next to newer text': {
    ...seeing(null),
    persisted: { workspace: { ...twoReviewers, otherTask: { text: 'Add a CSV export.', isRefined: true, model: 'GPT-6.3-Astra' } } }
  },
  'form for this branch': { ...seeing(null), persisted: { workspace: { form: { ...twoReviewers.form, reviewers: '1', goal: 'current-branch' } } } },
  'form without lists': seeing(null, {
    'collab.models': { ...models, codex: { models: [], problem: 'Codex is signed out. Sign in, then try again.' } }
  }),
  'editing a prompt': { ...seeing(null), persisted: { plugin: { drafts: { lead: prompts[0].text }, models: { of: context.workspaceId, claude: [], codex: [] } }, workspace: twoReviewers } },
  'form while another task runs': { ...seeing(working), persisted: { workspace: { dismissed: working.id } } },
  'chats are opening': seeing({
    ...working,
    startedAt: ago(0),
    chats: [],
    agents: working.agents.map((agent) => ({ ...agent, doing: 'Opening', tone: 'neutral' as const })),
    pullRequests: []
  }),
  'before the first review': seeing({
    ...working,
    agents: [{ ...working.agents[0], doing: 'Working' }, ...working.agents.slice(1).map((agent) => ({ ...agent, doing: 'Writing its own take' }))],
    pullRequests: []
  }),
  working: seeing(working),
  'a reviewer needs you': seeing({
    ...working,
    notices: [{ tone: 'danger', title: 'Reviewer B needs you', text: 'Answer in its chat tab.' }],
    agents: [...working.agents.slice(0, 2), { ...working.agents[2], ...needsYou }]
  }),
  'the lead stopped': seeing({
    ...working,
    notices: [{ tone: 'warning', title: 'The lead stopped', text: 'Look at its chat tab to see why.' }],
    agents: [{ ...working.agents[0], doing: 'Stopped. Look at its tab', tone: 'warning' }, ...working.agents.slice(1).map((agent) => ({ ...agent, doing: 'Waiting for the lead', tone: 'neutral' as const }))]
  }),
  approved: seeing(finished),
  // Nobody has to open the round for this one. It's how the README shows what is in there.
  'approved with a review open': seeing({ ...finished, rounds: [approved, { ...blocked, isOpen: true }] }),
  'approved while the lead needs you': seeing({
    ...finished,
    notices: [{ tone: 'danger', title: 'The lead needs you', text: 'Answer in its chat tab.' }, ...finished.notices],
    agents: [{ ...working.agents[0], ...needsYou }],
    finished: 'Reviewer A (Antigravity), Reviewer B (Codex, GPT-6-Luna)'
  }),
  'new commits since the approval': seeing({
    ...finished,
    isApproved: false,
    notices: [{ tone: 'warning', title: 'New commits since the approval', text: 'The approval was for commit 9b7e310. Ask the lead to run the review again.' }]
  }),
  'approved in two repositories': seeing({
    ...finished,
    notices: [{ tone: 'success', title: 'Approved', text: 'By both reviewers, on commits 9b7e310 in reports-api, 4f1c2ab in reports-site. Nothing was merged.' }],
    rounds: [{ ...approved, detail: 'Commits 9b7e310 in reports-api, 4f1c2ab in reports-site.' }],
    pullRequests: ['reports-api', 'reports-site'].map((repo) => ({ url: `https://github.com/example/${repo}/pull/12`, label: `Open the pull request in ${repo}` }))
  }),
  'approved plan': seeing({
    ...finished,
    notices: [{ tone: 'success', title: 'Approved', text: 'By both reviewers, on plan version 2.' }],
    rounds: finished.rounds.map((round) => ({ ...round, detail: `Plan version ${round.number}.` })),
    pullRequests: [],
    plan: '# CSV export\n\n1. Export every filtered row, not only the visible page.\n2. Quote cells that hold commas.'
  }),
  'a reviewer was stopped': seeing({
    ...working,
    stops: ['r1a-ab12'],
    notices: [{ tone: 'warning', title: 'Reviewer A was stopped', text: "The lead can't ask for another review until you let it go on." }]
  }),
  'an earlier task is paused': seeing(working, { 'collab.look': looking({ run: working, paused: [{ id: 'login-3c4d', title: 'Fix the login page on small screens', who: 'Reviewer B was stopped', stops: ['r2b-ab12'] }] }) }),
  'no agreement': seeing({
    ...finished,
    isApproved: false,
    notices: [{ tone: 'warning', title: 'No agreement after 3 rounds', text: "The lead's tab has both sides. You decide." }],
    rounds: [3, 2, 1].map((number) => ({ ...blocked, number, title: `Round ${number}: blocked`, isOpen: number === 3 }))
  }),
  "a review that can't be read": seeing({ ...finished, rounds: [{ ...approved, isOpen: true }] }, { 'collab.reviews': () => { throw new Error('There\'s no run called "csv-1a2b".') } }),
  'the lead may be working': seeing({
    ...working,
    isOver: true,
    mayStillWork: true,
    notices: [
      { tone: 'warning', title: 'The lead may be working already', text: "Orca can't say if it got the task. Look at its tab before you start this again, so that two agents don't change the same files." },
      { tone: 'warning', title: 'Ultracode may be on for the lead', text: "Only if your Claude Code settings turn it on for every chat. This Claude Code can't turn it off for one chat, so update it to be sure. It said: Invalid argument: ultracode off" }
    ],
    pullRequests: [],
    retry: { task: 'Add a CSV export', lead: 'claude', reviewers: ['antigravity', 'codex'], goal: 'pr' }
  }),
  'could not start': seeing({
    ...finished,
    isApproved: false,
    notices: [{ tone: 'danger', title: "It couldn't start", text: "Orca can't open Codex." }],
    chats: [],
    finished: '',
    rounds: [],
    pullRequests: [],
    retry: { task: 'Add a CSV export', lead: 'claude', reviewers: ['antigravity', 'codex'], goal: 'pr' }
  }),
  'queue a task': queueing(),
  'queue a task on top of the one before': queueing({ from: 'previous' }),
  'queue a task after a merge': queueing({ when: 'merged', merge: true, deleteBranch: true }),
  'queue commits after a plan': queueing({ goal: 'current-branch' }, 'new', { last: { ...before, goal: 'plan', branch: 'a-branch-with-a-name-that-is-too-long-for-a-line' } }),
  'change a task in the queue': queueing({ from: 'previous', texts: { lead: prompts[0].text } }, inQueue.id),
  'change a task that has started': queueing({}, inQueue.id, { run: { ...working, id: inQueue.id, isFromQueue: true } }),
  'several tasks': seeing(working, { 'collab.look': looking({ run: working, tasks, last: before }) }),
  'a task in the queue': seeing(null, { 'collab.look': looking({ run: inQueue, tasks, last: before }) }),
  'a pull request on top of another one': seeing({ ...finished, builtOn: [{ text: 'Built on csv-export, the branch of "Add a CSV export to the reports page", so it depends on that pull request.', url: 'https://github.com/example/my-app/pull/12' }] }),
  'a task from the queue could not start': seeing(failedInQueue),
  'the lead of a task from the queue may be working': seeing({ ...failedInQueue, mayStillWork: true, notices: [{ tone: 'warning', title: 'The lead may be working already', text: "Orca can't say if it got the task. Look at its tab before you start this again, so that two agents don't change the same files." }] }),
  'another computer': {
    requests: { 'collab.look': looking({ workspace: { ...workspace, isOnThisComputer: false } }) },
    events: [{ event: 'workspace.changed' as const, payload: { context } }]
  },
  'no workspace': { events: [{ event: 'workspace.changed' as const, payload: { context: null } }] }
})
