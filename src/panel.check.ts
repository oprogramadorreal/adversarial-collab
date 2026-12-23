// Every state of the panel, for `orca plugin check .` and `orca plugin shot . --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { Model, Prompt, View } from './protocol'

const context = { workspaceId: 'identity:my-app', branch: 'main', displayName: 'my-app', terminals: [] }
const workspace = { id: context.workspaceId, name: 'my-app', branch: 'main', isOnThisComputer: true }

const levels = (...values: string[]) => values.map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) }))
const model = (id: string, label: string, isDefault = false, efforts = levels('low', 'medium', 'high', 'extra high', 'max')): Model => ({ id, label, isDefault, efforts })
const models = {
  claude: { models: [model('opus', 'Opus 5.6', true), model('fable', 'Fable 5.2'), model('haiku', 'Haiku 4.5', false, [])], problem: '' },
  codex: { models: [model('astra', 'GPT-6.3-Astra', true), model('luna', 'GPT-6-Luna')], problem: '' }
}
const prompt = (role: Prompt['role'], text: string, ...names: string[]): Prompt => ({
  role, text: `{{task}}\n\n${text}`, original: `{{task}}\n\n${text}`, isOwn: role === 'reviewer', problem: '',
  results: names.map((name) => ({ name, text: `(what you type above)\n\n${text}` }))
})
const prompts = [
  prompt('lead', 'You lead this task. Talk to the reviewers with `{{ask}}`, and get a verdict with `{{review}}`.', 'Lead'),
  prompt('reviewer', 'Find out what is wrong before the user does.', 'Reviewer A', 'Reviewer B')
]

const working: View = {
  id: 'csv-1a2b',
  title: 'Add a CSV export to the reports page',
  isOver: false,
  notice: null,
  agents: [
    { name: 'Claude Code', role: 'Lead', setup: 'Fable 5.2, High', sessionId: 'lead', doing: 'Waiting for the review', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer A', setup: null, sessionId: 'a', doing: 'Reviewing', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer B', setup: 'GPT-6-Luna', sessionId: 'b', doing: 'Needs you in its tab', tone: 'danger' }
  ],
  rounds: [
    { title: 'Round 1: blocked', detail: 'Commit 4f1c2ab. Reviewer A approved, Reviewer B blocked', tone: 'danger' },
    { title: 'Round 2 of 3: in review', detail: 'Commit 9b7e310', tone: 'accent' }
  ],
  pullRequests: [],
  plan: null,
  retry: null
}
const finished: View = {
  ...working,
  isOver: true,
  notice: { tone: 'success', title: 'Approved', text: 'By both reviewers, on commit 9b7e310. Nothing was merged.' },
  agents: working.agents.map((agent) => ({ ...agent, doing: 'Finished', tone: 'neutral' as const })),
  rounds: [working.rounds[0], { title: 'Round 2: approved', detail: 'Commit 9b7e310. Reviewer A approved, Reviewer B approved', tone: 'success' }],
  pullRequests: [{ url: 'https://github.com/example/my-app/pull/12', label: 'Open the pull request' }]
}

const seeing = (run: View | null, more = {}) => ({
  requests: { 'collab.look': { workspace, run, hasCommand: false, chosen: {} }, 'collab.models': models, 'collab.prompts': prompts, ...more },
  events: [{ event: 'workspace.changed' as const, payload: { context } }]
})

const refining = (more = {}) => ({
  ...seeing(null, { 'collab.refined': { state: 'working', text: '' }, ...more }),
  persisted: { workspace: { ...twoReviewers, refining: { sessionId: 'refiner', mark: 'tag', model: 'Opus 5.6', agent: 'codex', task: twoReviewers.form.task, state: 'working' } } }
})

const twoReviewers = { form: { task: 'Add a CSV export to the reports page. Keep the current filters.', reviewers: '2', goal: 'pr' } }

export default defineCheck({
  form: seeing(null),
  'form with text': {
    ...seeing(null),
    persisted: {
      plugin: { lead: 'claude' },
      workspace: twoReviewers
    }
  },
  'form with models': {
    ...seeing(null, {
      'collab.look': {
        workspace, run: null, hasCommand: false,
        chosen: { lead: { claude: { model: 'fable', effort: 'extra high' } }, A: { codex: { model: 'astra', effort: 'max' } }, B: { codex: { model: 'gone', effort: 'low' } } }
      }
    }),
    persisted: { workspace: twoReviewers }
  },
  'refining the task': refining(),
  'the refiner needs you': refining({ 'collab.refined': { state: 'needs-user', text: '' } }),
  'the refiner stopped': refining({ 'collab.refined': { state: 'stopped', text: '' } }),
  'the refiner is gone': refining({ 'collab.refined': { state: 'failed', text: "The refiner's tab was closed before it finished." } }),
  'refined task': refining({ 'collab.refined': { state: 'done', text: 'Add a CSV export to the reports page.\n\nIt has every row that matches the current filters, not only the visible page.' } }),
  'refined task next to newer text': {
    ...seeing(null),
    persisted: { workspace: { ...twoReviewers, otherTask: { text: 'Add a CSV export.', isRefined: true, model: 'GPT-6.3-Astra' } } }
  },
  'form for this branch': { ...seeing(null), persisted: { workspace: { form: { ...twoReviewers.form, reviewers: '1', goal: 'current-branch' } } } },
  'form without lists': seeing(null, {
    'collab.models': { claude: models.claude, codex: { models: [], problem: 'Codex is signed out. Sign in, then try again.' } }
  }),
  'editing a prompt': { ...seeing(null), persisted: { plugin: { drafts: { lead: prompts[0].text }, models: { of: context.workspaceId, claude: [], codex: [] } }, workspace: twoReviewers } },
  'form while another task runs': { ...seeing(working), persisted: { workspace: { dismissed: working.id } } },
  working: seeing(working),
  approved: seeing(finished),
  'approved in two repositories': seeing({
    ...finished,
    notice: { tone: 'success', title: 'Approved', text: 'By both reviewers, on commits 9b7e310 in reports-api, 4f1c2ab in reports-site. Nothing was merged.' },
    rounds: [{ title: 'Round 1: approved', detail: 'Commits 9b7e310 in reports-api, 4f1c2ab in reports-site. Reviewer A approved, Reviewer B approved', tone: 'success' }],
    pullRequests: ['reports-api', 'reports-site'].map((repo) => ({ url: `https://github.com/example/${repo}/pull/12`, label: `Open the pull request in ${repo}` }))
  }),
  'approved plan': seeing({
    ...finished,
    notice: { tone: 'success', title: 'Approved', text: 'By both reviewers, on plan version 2.' },
    rounds: finished.rounds.map((round, index) => ({ ...round, detail: round.detail.replace(/Commit \w+/, `Plan version ${index + 1}`) })),
    pullRequests: [],
    plan: '# CSV export\n\n1. Export every filtered row, not only the visible page.\n2. Quote cells that hold commas.'
  }),
  'no agreement': seeing({
    ...finished,
    notice: { tone: 'warning', title: 'No agreement after 3 rounds', text: "The lead's tab has both sides. You decide." },
    rounds: [1, 2, 3].map((number) => ({ ...working.rounds[0], title: `Round ${number}: blocked` }))
  }),
  'could not start': seeing({
    ...working,
    isOver: true,
    notice: { tone: 'danger', title: "It couldn't start", text: "Orca can't open Codex." },
    agents: working.agents.map((agent) => ({ ...agent, sessionId: null, doing: "Didn't open", tone: 'neutral' as const })),
    rounds: [],
    retry: { task: 'Add a CSV export', reviewers: '2', goal: 'pr' }
  }),
  'another computer': {
    requests: { 'collab.look': { workspace: { ...workspace, isOnThisComputer: false }, run: null, hasCommand: false, chosen: {} } },
    events: [{ event: 'workspace.changed' as const, payload: { context } }]
  },
  'no workspace': { events: [{ event: 'workspace.changed' as const, payload: { context: null } }] }
})
