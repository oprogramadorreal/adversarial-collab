// The panel in Orca's right sidebar: a form, and then how the run is going. Orca draws it with its
// own controls. The work happens in worker.mjs and the words about a run come from view.mjs.
import {
  atom, Badge, Button, Callout, CodeView, Collapsible, EmptyState, Heading, List, ListItem, Markdown, on,
  plugin, RadioGroup, read, Row, Select, set, shell, Skeleton, Stack, Switch, Text, Textarea, update, type PanelContext
} from 'orca'
import type { Agent, Prompt, View, Workspace } from './protocol'

const NAMES = { claude: 'Claude Code', codex: 'Codex' }
const EMPTY_FORM = { task: '', reviewers: '1', goal: 'pr' }

// What's typed belongs to a workspace. Who leads is a habit, so it's remembered everywhere.
const form = atom('form', EMPTY_FORM, { persist: 'workspace' })
const lead = atom<Agent>('lead', 'claude', { persist: 'plugin' })
/** The run the person is done with, so the form shows instead. */
const dismissed = atom('dismissed', '', { persist: 'workspace' })

/** Undefined until the first look. */
const workspace = atom<Workspace | null | undefined>(undefined)
const run = atom<View | null>(null)
const prompts = atom<Prompt[] | null>(null)
const hasCommand = atom(false)
const isStarting = atom(false)
const problem = atom('')

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ---- Keeping up with Orca and the runs -----------------------------------------------------------

let front: string | undefined
let isLooking = false
let lookAgain = false

/** Asks the worker how things are. Calls that come in the meantime become one more look at the end. */
async function look() {
  lookAgain = true
  if (isLooking) return
  isLooking = true
  while (lookAgain) {
    lookAgain = false
    try {
      const seen = await plugin.request('collab.look', { workspaceId: front })
      if (lookAgain) continue
      set(workspace, seen.workspace)
      set(run, seen.run)
      set(hasCommand, seen.hasCommand)
      set(problem, '')
    } catch (error) {
      set(problem, message(error))
    }
  }
  isLooking = false
}

export function setup({ subscriptions }: PanelContext) {
  let place = ''
  const states = new Map<string, string>()
  subscriptions.push(
    // Also comes once right away, and whenever a tab opens or closes.
    on('workspace.changed', ({ context }) => {
      front = context?.workspaceId
      const here = JSON.stringify([front, context?.displayName, context?.branch])
      if (here !== place) {
        place = here
        set(workspace, context ? undefined : null)
        set(run, null)
        set(prompts, null)
      }
      if (context) void look()
    }),
    plugin.on('collab.changed', () => void look()),
    on('agent.status.changed', ({ paneKey, state }) => {
      const isOurs = read(run)?.agents.some(({ sessionId }) => sessionId && paneKey.includes(sessionId))
      if (!isOurs || states.get(paneKey) === state) return
      states.set(paneKey, state)
      void look()
    })
  )
}

// ---- What the buttons do -------------------------------------------------------------------------

const choices = () => {
  const { reviewers, goal } = read(form)
  return { lead: read(lead), reviewers, goal, workspaceId: read(workspace)?.id ?? '' }
}

async function start() {
  const { task } = read(form)
  if (!task.trim() || read(isStarting)) return
  const request = { ...choices(), task }
  const isStillHere = () => read(workspace)?.id === request.workspaceId
  set(isStarting, true)
  try {
    const started = await plugin.request('collab.start', request)
    // The form on screen may belong to another workspace by now.
    if (isStillHere()) {
      set(run, started)
      set(form, EMPTY_FORM)
      set(prompts, null)
      set(problem, '')
    }
  } catch (error) {
    if (isStillHere()) set(problem, message(error))
  }
  set(isStarting, false)
}

async function showPrompts(isOpen: boolean) {
  set(prompts, isOpen ? [] : null)
  if (!isOpen) return
  try {
    set(prompts, await plugin.request('collab.preview', choices()))
  } catch (error) {
    set(prompts, null)
    set(problem, message(error))
  }
}

async function switchCommand(add: boolean) {
  set(hasCommand, add)
  try {
    set(hasCommand, await plugin.request('collab.command', { add }))
  } catch (error) {
    set(hasCommand, !add)
    set(problem, message(error))
  }
}

function choose(change: () => void) {
  change()
  if (read(prompts)) void showPrompts(true)
}

function newTask({ id, retry }: View) {
  // The form is empty after a start. If it isn't, the person has already changed the task.
  if (retry && !read(form).task.trim()) set(form, retry)
  set(dismissed, id)
}

// ---- What it looks like --------------------------------------------------------------------------

function Form({ last }: { last: View | null }) {
  const { task, reviewers, goal } = read(form)
  const other = NAMES[read(lead) === 'claude' ? 'codex' : 'claude']
  return (
    <Stack gap="md">
      {last && !last.isOver ? (
        <Callout tone="warning" title="Another task is still going here">
          <Text>Two at once would change the same files.</Text>
          <Row><Button onPress={() => set(dismissed, '')}>Show it</Button></Row>
        </Callout>
      ) : null}
      <Textarea
        label="What do you want done?"
        placeholder="Add a CSV export to the reports page. Keep the current filters."
        rows={7}
        value={task}
        onChange={(value) => update(form, (now) => ({ ...now, task: value }))}
        onSubmit={start}
      />
      <RadioGroup
        label="Who leads"
        orientation="horizontal"
        value={read(lead)}
        options={[{ value: 'claude', label: NAMES.claude }, { value: 'codex', label: NAMES.codex }]}
        onChange={(value) => choose(() => set(lead, value as Agent))}
      />
      <Stack gap="xs">
        <RadioGroup
          label="Reviewers"
          orientation="horizontal"
          value={reviewers}
          options={[{ value: '1', label: '1' }, { value: '2', label: '2' }]}
          onChange={(value) => choose(() => update(form, (now) => ({ ...now, reviewers: value })))}
        />
        <Text muted size="xs">
          {reviewers === '2' ? `Two ${other} chats, each with its own focus.` : `One ${other} chat.`} Always the opposite of the lead.
        </Text>
      </Stack>
      <Select
        label="Finish with"
        value={goal}
        options={[{ value: 'pr', label: 'A pull request' }, { value: 'plan', label: 'A plan only, no changes' }]}
        onChange={(value) => choose(() => update(form, (now) => ({ ...now, goal: value })))}
      />
      <Row gap="sm">
        <Button variant="solid" tone="accent" icon="play" disabled={!task.trim() || read(isStarting)} onPress={start}>Start</Button>
        <Text muted size="xs">or Ctrl/⌘ Enter</Text>
      </Row>
      <Collapsible title="See the prompts" open={read(prompts) !== null} onChange={showPrompts}>
        <Stack gap="sm">
          {read(prompts)?.length ? null : <Skeleton lines={4} />}
          {read(prompts)?.map(({ name, text }) => (
            <Collapsible key={name} title={name}>
              <CodeView label={`${name} prompt`} code={text} language="markdown" lineNumbers={false} wrap maxHeight="lg" />
            </Collapsible>
          ))}
        </Stack>
      </Collapsible>
      <Collapsible title="Start from a chat instead">
        <Stack gap="sm">
          <Switch label="Slash command" checked={read(hasCommand)} onChange={switchCommand} />
          <Text muted size="xs">
            In a new chat, type /adversarial-collab (Claude Code) or $adversarial-collab (Codex) and what you want done. That chat
            leads, and it can use the images you paste.
          </Text>
        </Stack>
      </Collapsible>
      {last?.isOver ? <Button onPress={() => set(dismissed, '')}>Back to the last task</Button> : null}
    </Stack>
  )
}

function Progress({ of: view }: { of: View }) {
  const { title, notice, agents, rounds, pullRequest, plan, retry } = view
  return (
    <Stack gap="md">
      <Heading level={2}>{title}</Heading>
      {notice ? <Callout tone={notice.tone} title={notice.title}><Text>{notice.text}</Text></Callout> : null}
      {pullRequest ? <Button variant="solid" tone="accent" icon="open-external" onPress={() => shell.openExternal(pullRequest)}>Open the pull request</Button> : null}
      {plan ? <Collapsible title="The approved plan"><Markdown content={plan} /></Collapsible> : null}
      <List label="Agents">
        {agents.map(({ name, role, doing, tone }) => (
          <ListItem key={role}>
            <Row justify="between" wrap>
              <Text>{name} <Text muted size="xs">{role}</Text></Text>
              <Badge tone={tone}>{doing}</Badge>
            </Row>
          </ListItem>
        ))}
      </List>
      {rounds.length ? (
        <List label="Reviews">
          {rounds.map(({ title, detail, tone }) => (
            <ListItem key={title}>
              <Text tone={tone}>{title}</Text>
              <Text muted size="xs">{detail}</Text>
            </ListItem>
          ))}
        </List>
      ) : null}
      {retry
        ? <Button variant="solid" tone="accent" onPress={() => newTask(view)}>Try again</Button>
        : <Button onPress={() => newTask(view)}>New task</Button>}
    </Stack>
  )
}

export default function Panel() {
  const here = read(workspace)
  const view = read(run)
  if (here === null) return <EmptyState icon="folder" title="Open a project first" description="A task runs in the workspace you have open." />
  if (here && !here.isOnThisComputer) {
    return <EmptyState icon="cloud" title="Not here yet" description="This only works with projects on this computer." />
  }
  return (
    <Stack gap="md">
      {here ? <Text muted size="xs">{here.branch ? `${here.name}, branch ${here.branch}` : here.name}</Text> : null}
      {read(problem) ? (
        <Callout tone="danger" title="That didn't work">
          <Text>{read(problem)}</Text>
          <Row><Button onPress={() => look()}>{here ? 'OK' : 'Check again'}</Button></Row>
        </Callout>
      ) : null}
      {here ? view && view.id !== read(dismissed) ? <Progress of={view} /> : <Form last={view} /> : read(problem) ? null : <Skeleton lines={6} />}
    </Stack>
  )
}
