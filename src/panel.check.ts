// Every state of the panel, for `orca plugin check .` and `orca plugin shot . --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { View } from './protocol'

const context = { workspaceId: 'identity:my-app', branch: 'main', displayName: 'my-app', terminals: [] }
const workspace = { id: context.workspaceId, name: 'my-app', branch: 'main', isOnThisComputer: true }

const working: View = {
  id: 'csv-1a2b',
  title: 'Add a CSV export to the reports page',
  isOver: false,
  notice: null,
  agents: [
    { name: 'Claude Code', role: 'Lead', sessionId: 'lead', doing: 'Waiting for the review', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer A', sessionId: 'a', doing: 'Reviewing', tone: 'accent' },
    { name: 'Codex', role: 'Reviewer B', sessionId: 'b', doing: 'Needs you in its tab', tone: 'danger' }
  ],
  rounds: [
    { title: 'Round 1: blocked', detail: 'Commit 4f1c2ab. Reviewer A approved, Reviewer B blocked', tone: 'danger' },
    { title: 'Round 2 of 3: in review', detail: 'Commit 9b7e310', tone: 'accent' }
  ],
  pullRequest: null,
  plan: null,
  retry: null
}
const finished: View = {
  ...working,
  isOver: true,
  notice: { tone: 'success', title: 'Approved', text: 'By both reviewers, on commit 9b7e310. Nothing was merged.' },
  agents: working.agents.map((agent) => ({ ...agent, doing: 'Finished', tone: 'neutral' as const })),
  rounds: [working.rounds[0], { title: 'Round 2: approved', detail: 'Commit 9b7e310. Reviewer A approved, Reviewer B approved', tone: 'success' }],
  pullRequest: 'https://github.com/example/my-app/pull/12'
}

const seeing = (run: View | null, more = {}) => ({
  requests: { 'collab.look': { workspace, run, hasCommand: false }, ...more },
  events: [{ event: 'workspace.changed' as const, payload: { context } }]
})

export default defineCheck({
  form: seeing(null),
  'form with text': {
    ...seeing(null),
    persisted: {
      plugin: { lead: 'claude' },
      workspace: { form: { task: 'Add a CSV export to the reports page. Keep the current filters.', reviewers: '2', goal: 'pr' } }
    }
  },
  'form while another task runs': { ...seeing(working), persisted: { workspace: { dismissed: working.id } } },
  working: seeing(working),
  approved: seeing(finished),
  'approved plan': seeing({
    ...finished,
    notice: { tone: 'success', title: 'Approved', text: 'By both reviewers, on plan version 2.' },
    rounds: finished.rounds.map((round, index) => ({ ...round, detail: round.detail.replace(/Commit \w+/, `Plan version ${index + 1}`) })),
    pullRequest: null,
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
    requests: { 'collab.look': { workspace: { ...workspace, isOnThisComputer: false }, run: null, hasCommand: false } },
    events: [{ event: 'workspace.changed' as const, payload: { context } }]
  },
  'no workspace': { events: [{ event: 'workspace.changed' as const, payload: { context: null } }] }
})
