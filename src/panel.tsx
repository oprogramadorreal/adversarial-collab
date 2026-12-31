// The panel in Orca's right sidebar: a form, and then how the run is going. Orca draws it with its
// own controls. The work happens in worker.mjs and the words about a run come from view.mjs.
import {
  atom, Badge, Box, Button, Callout, CodeView, Collapsible, EmptyState, Heading, IconButton, List, ListItem, Markdown, on, plugin,
  RadioGroup, read, RelativeTime, Row, Select, set, shell, Skeleton, Spinner, Stack, Switch, Tab, Tabs, Text, Textarea, update, type PanelContext
} from 'orca'
import { AGENTS, canReview, reviewersFor } from './agents.mjs'
import { fieldsOf, fitsInTheForm, LONGEST_TEXT } from './fields.mjs'
import type { Agent, ChosenModels, Model, ModelChoice, ModelLists as Lists, Pause, Prompt, Refined, Refiner, Review, Role, Seat, View, Workspace } from './protocol'

/** The choice in a list that takes the choice back. */
const DEFAULT = 'default'
const EMPTY_FORM = { task: '', reviewers: '1', goal: 'pr' }
const optionsFor = (agents: Agent[]) => agents.map((agent) => ({ value: agent, label: AGENTS[agent] }))

// What's typed belongs to a workspace. Who leads is a habit, so it's remembered everywhere.
const form = atom('form', EMPTY_FORM, { persist: 'workspace' })
/** The fields that somebody is writing in. Empty when the text comes from somewhere else, or the form is drawn again. */
const openFields = atom<string[]>([])
const lead = atom<Agent>('lead', 'claude', { persist: 'plugin' })
const refiner = atom<Agent>('refiner', 'claude', { persist: 'plugin' })
/** The agents that can be chosen. Orca says so together with their models. */
const available = atom<Agent[]>('available', ['claude', 'codex'], { persist: 'plugin' })
/** The chat that's refining a task now, and the task as it got it. */
const refining = atom<(Refiner & { agent: Agent; task: string; state: Refined['state'] }) | null>('refining', null, { persist: 'workspace' })
/** The version of the task that isn't in the form: the one from before it was refined, or the refined one. */
const otherTask = atom<{ text: string; isRefined: boolean; model: string } | null>('otherTask', null, { persist: 'workspace' })
/** The run the person is done with, so the form shows instead. */
const dismissed = atom('dismissed', '', { persist: 'workspace' })

/** Undefined until the first look. */
const workspace = atom<Workspace | null | undefined>(undefined)
const run = atom<View | null>(null)
/** Every paused task here, also those that the panel doesn't show any more. */
const paused = atom<Pause[]>([])
/** Rounds that somebody opened or closed, by `keyOf`. The others are as the run says. */
const toggled = atom<Record<string, boolean>>({})
/** What the reviewers wrote in the rounds that were opened, or why that can't be shown. */
const reviews = atom<Record<string, Review[] | string>>({})
/** Null while nobody is looking at them. */
const prompts = atom<Prompt[] | null>(null)
/** Texts that somebody is editing. They're still here after the sidebar was closed. */
const drafts = atom<Partial<Record<Role, string>>>('drafts', {}, { persist: 'plugin' })
const refused = atom<Partial<Record<Role, string>>>({})
/** Whose text the person has changed and saved. */
const edited = atom<Role[]>([])
/** The original texts, as soon as somebody has seen the prompts. */
const originals = atom<Partial<Record<Role, string>>>({})
/** A change that would replace what the person wrote, while they haven't said yet if they want that. */
const asking = atom<Change | null>(null)
/** They said yes, and the originals are on their way. */
const isReplacing = atom(false)
/** The last lists Orca gave, and for which workspace. New ones take a second or two. */
const models = atom<Partial<Record<Agent, Model[]>> & { of: string }>('models', { of: '' }, { persist: 'plugin' })
const noModels = atom<Partial<Record<Agent, string>>>({})
const isListing = atom(false)
const chosen = atom<ChosenModels>({})
const hasCommand = atom(false)
const isStarting = atom(false)
const isResuming = atom(false)
const isOpeningRefiner = atom(false)
const isChoosingRefiner = atom(false)
const problem = atom('')

/** Not while a run is there instead, or before anybody knows which workspace it is. */
const isFormShown = () => Boolean(read(workspace)?.isOnThisComputer) && (!read(run) || read(run)?.id === read(dismissed))

/** To call after everything that can take the form away. Its fields are new when it comes back, and need their texts again. */
function forgetHiddenFields() {
  if (!isFormShown()) set(openFields, [])
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ---- Keeping up with Orca and the runs -----------------------------------------------------------

/** The workspace in front. Orca doesn't tell a panel the ID of a plain folder, because there's a path in it. */
let front: string | undefined
let looking: Promise<void> | undefined
let lookAgain = false
let isNewPlace = true
/** Goes up whenever somebody goes somewhere else, so an answer about the place before can't show up there. */
let visit = 0
/** Agents that changed during a look. Only its answer tells which ones are ours. */
let changedMeanwhile: string[] = []
/** Only the answer to the newest question counts. */
let promptsAsked = 0
let modelsAsked = 0
let refinerAsked = 0

const isOurs = (paneKey: string) => read(run)?.chats.some((id) => paneKey.includes(id)) ?? false

/** Asks the worker how things are. Calls that come in the meantime become one more look at the end. */
function look() {
  lookAgain = true
  return (looking ??= lookUntilDone())
}

async function lookUntilDone() {
  while (lookAgain) {
    lookAgain = false
    changedMeanwhile = []
    const mine = visit
    try {
      // Orca refuses a request with something undefined in it. Without an ID, the worker finds it itself.
      const seen = await plugin.request('collab.look', front ? { workspaceId: front } : {})
      if (lookAgain || mine !== visit) continue
      const before = JSON.stringify(team())
      set(workspace, seen.workspace)
      set(run, seen.run)
      set(paused, seen.paused)
      forgetHiddenFields()
      lookAgain = changedMeanwhile.some(isOurs)
      if (seen.run) fetchOpenRounds(seen.run)
      set(hasCommand, seen.hasCommand)
      set(chosen, seen.chosen)
      set(edited, seen.edited)
      // A choice that couldn't be saved is back to what it was, or another window made one.
      if (JSON.stringify(team()) !== before) refreshPrompts()
      set(problem, '')
      if (!seen.workspace?.isOnThisComputer) continue
      void listModels(seen.workspace.id)
      void followRefiner()
      // Back to where somebody stopped editing.
      if (isNewPlace && Object.keys(read(drafts)).length) void showPrompts(true)
      isNewPlace = false
    } catch (error) {
      if (mine === visit) set(problem, message(error))
    }
  }
  looking = undefined
}

let listedFor = ''
let listAgainAt = 0

/** Once for each place somebody goes to. After a problem, a later look tries again. */
async function listModels(workspaceId: string) {
  if (listedFor === workspaceId && Date.now() < listAgainAt) return
  const mine = ++modelsAsked
  set(isListing, true)
  listedFor = workspaceId
  listAgainAt = Infinity
  if (read(models).of !== workspaceId) {
    // Another project can have another default.
    const withoutDefault = (agent: Agent) => [agent, offeredBy(agent).map((model) => ({ ...model, isDefault: false }))]
    set(models, { of: workspaceId, ...Object.fromEntries(ALL.map(withoutDefault)) })
  }
  const lists: Lists = await plugin.request('collab.models', { workspaceId }).catch((error) => {
    // Nobody knows who's there now, so it stays as it was.
    return Object.fromEntries(read(available).map((agent) => [agent, { models: [], problem: message(error) }]))
  })
  if (mine !== modelsAsked) return
  set(isListing, false)
  const answers = ALL.flatMap((agent) => (lists[agent] ? [{ agent, ...lists[agent] }] : []))
  update(models, (now) => ({ ...now, ...Object.fromEntries(answers.filter(({ models }) => models.length).map(({ agent, models }) => [agent, models])) }))
  set(noModels, Object.fromEntries(answers.map(({ agent, problem }) => [agent, problem])))
  if (answers.some(({ problem }) => problem)) listAgainAt = Date.now() + 30_000
  const found = answers.map(({ agent }) => agent)
  if (JSON.stringify(found) === JSON.stringify(read(available))) return
  // Somebody is gone, or back. An open question can be about them.
  set(available, found)
  set(asking, null)
  refreshPrompts()
}

type Round = View['rounds'][number]
/** With the run in it, so what comes late never shows up in another one. */
const keyOf = (runId: string, number: number) => `${runId} ${number}`
const isOpen = ({ id }: View, round: Round) => read(toggled)[keyOf(id, round.number)] ?? round.isOpen

/** Only when somebody looks, because a review can be long. */
async function fetchReviews(runId: string, number: number) {
  const key = keyOf(runId, number)
  const found = await plugin.request('collab.reviews', { runId, number }).catch(message)
  // A problem never takes away what's already there.
  update(reviews, (now) => (typeof found === 'string' && Array.isArray(now[key]) ? now : { ...now, [key]: found }))
}

/** A round can be open from the start. After a problem, this is also the next try. */
function fetchOpenRounds(view: View) {
  for (const round of view.rounds) {
    if (isOpen(view, round) && !Array.isArray(read(reviews)[keyOf(view.id, round.number)])) void fetchReviews(view.id, round.number)
  }
}

let nextFollow: ReturnType<typeof setTimeout> | undefined
let failedFollows = 0
let followProblem = ''

function stopFollowing() {
  clearTimeout(nextFollow)
  return ++refinerAsked
}

/**
 * Asks how far the refiner is, and again every few seconds until it's done. Orca also says when a chat stops,
 * but that can be before the panel knows which chat it is, or before its answer can be read.
 */
async function followRefiner() {
  const mine = stopFollowing()
  const chat = read(refining)
  if (!chat) return
  const { sessionId, mark, model } = chat
  let trouble = ''
  const seen = await plugin.request('collab.refined', { sessionId, mark }).catch((error) => {
    trouble = message(error)
    return null
  })
  // Asked again since then, or nobody waits for it any more, or another workspace is in front.
  if (mine !== refinerAsked || read(refining)?.sessionId !== sessionId) return
  if (seen) {
    failedFollows = 0
    // Only its own message goes away. There can be another one by now.
    if (read(problem) === followProblem) set(problem, '')
  } else if (++failedFollows % 5 === 0) {
    // Once or twice is nothing. It goes on asking either way.
    followProblem = `Orca can't say how far the refiner is. ${trouble}`
    set(problem, followProblem)
  }
  if (seen?.state === 'failed') {
    set(refining, null)
    set(problem, seen.text)
  } else if (seen?.state === 'done') {
    set(refining, null)
    // What was written in the meantime stays, and the refined one is a press away.
    const isUntouched = read(form).task === chat.task
    set(otherTask, { text: isUntouched ? chat.task : seen.text, isRefined: !isUntouched, model })
    if (isUntouched) replaceTask(seen.text)
  } else {
    if (seen) set(refining, { ...chat, state: seen.state })
    nextFollow = setTimeout(followRefiner, 3000)
  }
}

export function setup({ subscriptions }: PanelContext) {
  let place = ''
  let terminals: string[] = []
  const states = new Map<string, string>()
  subscriptions.push(
    { dispose: stopFollowing },
    // Also comes once right away, and whenever a tab opens or closes.
    on('workspace.changed', ({ context }) => {
      front = context?.workspaceId
      const here = JSON.stringify([front, context?.displayName, context?.branch])
      // Without an ID, another folder can look just the same. But two folders never have a terminal in common.
      const before = terminals
      terminals = context?.terminals.map(({ id }) => id) ?? []
      const isSame = here === place && (!context || front || terminals.some((id) => before.includes(id)))
      if (!isSame) {
        place = here
        isNewPlace = true
        visit++
        // What the agents do from here on isn't heard until somebody comes back.
        states.clear()
        set(workspace, context ? undefined : null)
        set(run, null)
        forgetHiddenFields()
        set(prompts, null)
        set(asking, null)
        set(noModels, {})
        listedFor = ''
        promptsAsked++
        modelsAsked++
      }
      if (context) void look()
    }),
    plugin.on('collab.changed', () => void look()),
    on('agent.status.changed', ({ paneKey, state }) => {
      if (states.get(paneKey) === state) return
      states.set(paneKey, state)
      if (isOurs(paneKey)) void look()
      else if (looking) changedMeanwhile.push(paneKey)
    })
  )
}

// ---- What the buttons do -------------------------------------------------------------------------

const ALL = Object.keys(AGENTS) as Agent[]
/** One reviewer alone is A. `B` is there all the same, for when somebody wants two. */
type Team = { lead: Agent; reviewers: string; A: Agent; B: Agent }
type Change = Partial<Team>

/** An agent that was chosen, or the first one while that one isn't there. */
const ifAvailable = (agent: Agent) => (read(available).includes(agent) ? agent : read(available)[0])

/** Who does what, with the choices in the form. It's always a team that can start. */
function team(): Team {
  const leader = ifAvailable(read(lead))
  const [A, B] = reviewersFor(leader, read(chosen).reviewers, read(available)) as Agent[]
  return { lead: leader, reviewers: read(form).reviewers, A, B }
}

/** Who sits where. */
function seatsInForm(): { seat: Seat; agent: Agent }[] {
  const { lead, reviewers, A, B } = team()
  const seats = [{ seat: 'lead' as Seat, agent: lead }, { seat: 'A' as Seat, agent: A }]
  return reviewers === '2' ? [...seats, { seat: 'B', agent: B }] : seats
}

const choices = () => {
  const [{ agent }, ...reviewers] = seatsInForm()
  return { lead: agent, reviewers: reviewers.map(({ agent }) => agent), goal: read(form).goal, workspaceId: read(workspace)?.id ?? '' }
}

/**
 * The texts that somebody wrote and that no longer fit after this change: with the original text, that agent
 * would get another prompt. The reviewers' text says who leads and how many they are, but not who they are.
 */
function editsFor(change: Change) {
  const roles: Role[] = change.lead || change.reviewers ? ['lead', 'reviewer'] : ['lead']
  return roles.filter((role) => {
    const draft = read(drafts)[role]
    // Whoever pressed Edit and wrote nothing has nothing to lose.
    return read(edited).includes(role) || (draft !== undefined && draft !== read(originals)[role])
  })
}

/** The change that waits for an answer, as long as there's still something to lose and somebody can see it. */
function question() {
  const change = read(asking)
  const isShown = change && !(change.B && read(form).reviewers !== '2')
  return isShown && editsFor(change).length ? change : null
}

/** Every change of who does what. One that would replace what somebody wrote waits for their answer. */
function changeTeam(change: Change) {
  const now = team()
  const isNew = (Object.keys(change) as (keyof Team)[]).some((key) => change[key] !== now[key])
  if (isNew && !editsFor(change).length) return applyChange(change)
  set(asking, isNew ? change : null)
}

function applyChange(change: Change) {
  const now = team()
  set(asking, null)
  update(form, (form) => ({ ...form, reviewers: change.reviewers ?? form.reviewers }))
  // Whoever leads from now on can't review any more, so those two trade places.
  const agentFor = (seat: 'A' | 'B') => change[seat] ?? (now[seat] === change.lead ? now.lead : now[seat])
  seat(change.lead ?? now.lead, { A: agentFor('A'), B: agentFor('B') })
  refreshPrompts()
}

function seat(leader: Agent, reviewers: { A: Agent; B: Agent }) {
  set(lead, leader)
  if (JSON.stringify(read(chosen).reviewers) !== JSON.stringify(reviewers)) {
    void keepChoice({ ...read(chosen), reviewers }, () => plugin.request('collab.chooseReviewers', reviewers))
  }
}

/** The answer was yes. The texts come first, so when that doesn't work nothing has changed. */
async function replaceEdits(change: Change) {
  const mine = visit
  const roles = editsFor(change)
  const before = read(drafts)
  set(isReplacing, true)
  const failed = await plugin.request('collab.resetPrompts', { roles }).then(() => '', message)
  set(isReplacing, false)
  if (failed) return set(problem, failed)
  // A look that's on its way still has them.
  lookAgain = true
  update(edited, (now) => now.filter((role) => !roles.includes(role)))
  // The yes was about what was there then. What somebody has written since is new.
  for (const role of roles) if (read(drafts)[role] === before[role]) setDraft(role, undefined)
  if (mine === visit) applyChange(change)
}

/** Nothing starts before it's clear which texts and which agents it starts with. */
const isUndecided = () => read(isReplacing) || question() !== null

/** Nothing starts while the task is being refined: whoever asked for that wants to start the refined one. */
const isBusy = () => read(isStarting) || read(isOpeningRefiner) || read(refining) !== null

async function refine() {
  const { task } = read(form)
  if (!task.trim() || isBusy() || isTooLong(task)) return
  const agent = ifAvailable(read(refiner))
  const workspaceId = read(workspace)?.id ?? ''
  set(isOpeningRefiner, true)
  try {
    const chat = await plugin.request('collab.refine', { workspaceId, task, lead: team().lead, agent }, { timeoutMs: 120_000 })
    // The first tab in a plain folder makes it look like another place, until the next look.
    await look()
    if (read(workspace)?.id === workspaceId) {
      set(refining, { ...chat, agent, task, state: 'working' })
      void followRefiner()
    }
  } catch (error) {
    if (read(workspace)?.id === workspaceId) set(problem, message(error))
  }
  set(isOpeningRefiner, false)
}

/** Neither of the two is lost, also when it was changed since. */
function swapTasks() {
  const other = read(otherTask)
  if (!other) return
  const { task } = read(form)
  replaceTask(other.text)
  set(otherTask, task.trim() ? { ...other, text: task, isRefined: !other.isRefined } : null)
}

/**
 * The task as the form shows it: in one field, or in several when it's too long for one. They stay as they
 * are while somebody writes. Orca can send what was typed before it shows a change, so cutting a field again
 * then could double the text.
 */
function taskFields() {
  const { task } = read(form)
  const fields = read(openFields)
  return fields.length && fields.join('') === task ? fields : fieldsOf(task)
}

function replaceTask(task: string) {
  set(openFields, [])
  update(form, (now) => ({ ...now, task }))
}

function isTooLong(task: string) {
  if (fitsInTheForm(task)) return false
  set(problem, 'This is too long to send. Put some of it in a file, and write here where that is.')
  return true
}

function write(index: number, text: string) {
  const fields = taskFields().map((field, at) => (at === index ? text : field))
  const task = fields.join('')
  set(openFields, fields)
  // From an empty field on, it's another task.
  if (!read(form).task.trim()) set(otherTask, null)
  update(form, (now) => ({ ...now, task }))
}

const offeredBy = (agent: Agent) => read(models)[agent] ?? []

/** The model that this agent would start with, if Orca says which one that is. */
function modelOf(seat: Seat, agent: Agent) {
  const model = read(chosen)[seat]?.[agent]?.model
  return offeredBy(agent).find(({ id, isDefault }) => (model ? id === model : isDefault))
}

/** Whether this agent would start with Ultracode, and if not, what's in the way. What was chosen is still there when that's gone. */
function ultracodeOf(seat: Seat, agent: Agent) {
  const model = modelOf(seat, agent)
  const obstacle = read(noModels)[agent] ? 'Off until Orca can list the models.'
    : !model ? (read(isListing) ? 'Orca is still listing the models.' : 'Choose a model that has it.')
    : model.ultracode ? '' : `Not available with ${model.label}.`
  return { isOn: !obstacle && Boolean(read(chosen)[seat]?.[agent]?.ultracode), obstacle }
}

async function start() {
  const { task } = read(form)
  if (!task.trim() || isBusy() || isUndecided() || isTooLong(task)) return
  const ultracode = seatsInForm().filter(({ seat, agent }) => agent === 'claude' && ultracodeOf(seat, agent).isOn).map(({ seat }) => seat)
  const request = { ...choices(), task, ultracode }
  const isStillHere = () => read(workspace)?.id === request.workspaceId
  set(isStarting, true)
  try {
    // Giving up early would be worse than waiting: the chats could still open.
    const started = await plugin.request('collab.start', request, { timeoutMs: 120_000 })
    // The form on screen may belong to another workspace by now.
    if (isStillHere()) {
      set(run, started)
      forgetHiddenFields()
      // What was written since then is for the next task.
      if (read(form).task === task) set(form, EMPTY_FORM)
      set(otherTask, null)
      // Also the ones that are still on their way, and a question about this team.
      void showPrompts(false)
      set(asking, null)
      set(problem, '')
    }
  } catch (error) {
    if (isStillHere()) {
      set(problem, message(error))
      // One of the agents can be gone since the panel last asked.
      listedFor = ''
      void listModels(request.workspaceId)
    }
  }
  set(isStarting, false)
}

/** After everything that changes what the agents would get. */
function refreshPrompts() {
  if (read(prompts)) void showPrompts(true)
}

async function showPrompts(isOpen: boolean) {
  const mine = ++promptsAsked
  // The old ones stay until the new ones are here, so what's open stays open.
  set(prompts, isOpen ? (read(prompts) ?? []) : null)
  if (!isOpen) return
  try {
    const found = await plugin.request('collab.prompts', choices())
    // Closed in the meantime, or asked again with other choices.
    if (mine !== promptsAsked) return
    set(prompts, found)
    set(originals, Object.fromEntries(found.map(({ role, original }) => [role, original])))
    set(edited, found.filter(({ isOwn }) => isOwn).map(({ role }) => role))
  } catch (error) {
    if (mine !== promptsAsked) return
    set(prompts, null)
    set(problem, message(error))
  }
}

/** Takes the message away first, so it's clear that something happens even if the same one comes back. */
function checkAgain() {
  set(problem, '')
  void look()
}

/** Whoever goes on writing doesn't want it replaced, so an open question about that is over. */
function edit(role: Role, text: string | undefined) {
  set(asking, null)
  setDraft(role, text)
}

function setDraft(role: Role, text: string | undefined) {
  update(drafts, ({ [role]: _, ...others }) => (text === undefined ? others : { ...others, [role]: text }))
  update(refused, (now) => ({ ...now, [role]: '' }))
}

async function savePrompt(role: Role) {
  const text = read(drafts)[role] ?? ''
  try {
    await plugin.request('collab.changePrompt', { role, text })
  } catch (error) {
    return update(refused, (now) => ({ ...now, [role]: message(error) }))
  }
  // A look that's on its way doesn't know that yet. If it's the original again, the prompts say so.
  lookAgain = true
  update(edited, (now) => [...now.filter((other) => other !== role), role])
  await showPrompts(true)
  // Somebody may have gone on typing.
  if (read(drafts)[role] === text) setDraft(role, undefined)
}

/** What isn't in `change` stays as it is. */
async function chooseModel(seat: Seat, agent: Agent, change: Partial<ModelChoice>) {
  const { model, effort, ultracode } = { model: '', effort: '', ...read(chosen)[seat]?.[agent], ...change }
  const choice: ModelChoice = { model, effort, ...(ultracode ? { ultracode } : {}) }
  const now = read(chosen)
  await keepChoice({ ...now, [seat]: { ...now[seat], [agent]: choice } }, () => plugin.request('collab.choose', { seat, agent, ...choice }))
}

/** Shows a choice at once, and saves it for every new task. */
async function keepChoice(next: ChosenModels, save: () => Promise<null>) {
  set(chosen, next)
  // A look that's on its way still has the old choice, so it has to look again.
  lookAgain = true
  try {
    await save()
  } catch (error) {
    // Back to what's really saved.
    await look()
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

function toggleRound({ id }: View, { number }: Round, open: boolean) {
  update(toggled, (now) => ({ ...now, [keyOf(id, number)]: open }))
  if (open) void fetchReviews(id, number)
}

/** The only way to end a pause. `stops` are the ones the person saw, so one that came later still counts. */
async function letGoOn(runId: string, stops: string[]) {
  if (read(isResuming)) return
  set(isResuming, true)
  const failed = await plugin.request('collab.resume', { runId, stops }).then(() => '', message)
  await look()
  set(isResuming, false)
  // After the look, which takes older problems away.
  if (failed) set(problem, failed)
}

function newTask({ id, retry }: View) {
  // The form is empty after a start. If it isn't, the person has already changed the task.
  if (retry && !read(form).task.trim()) {
    const { task, goal, lead, reviewers: [A, B = team().B] } = retry
    set(form, { task, goal, reviewers: String(retry.reviewers.length) })
    seat(lead, { A, B })
    // It was about the team from before.
    set(asking, null)
    refreshPrompts()
  }
  set(dismissed, id)
}

function showRun() {
  set(dismissed, '')
  forgetHiddenFields()
}

// ---- What it looks like --------------------------------------------------------------------------

function ModelLists({ seat, agent, who }: { seat: Seat; agent: Agent; who: string }) {
  const { model = '', effort = '' } = read(chosen)[seat]?.[agent] ?? {}
  // Reviewer B is right below A, so with the same agent once is enough.
  const trouble = seat === 'B' && team().A === agent ? '' : read(noModels)[agent]
  const offered = offeredBy(agent)
  const usual = offered.find(({ isDefault }) => isDefault)
  // An effort needs a model, so choosing only an effort also chooses the model that's the default now.
  const current = modelOf(seat, agent)
  const efforts = current?.efforts ?? []
  /** What was chosen stays in its list, also when it's no longer offered. */
  const withChosen = (options: { value: string; label: string }[], value: string) =>
    value && !options.some((option) => option.value === value) ? [...options, { value, label: value }] : options
  return (
    <Stack gap="xs">
      <Box direction="row" gap="xs">
        <Box width="62%" minWidth={0}>
          <Select
            label={`Model for ${who}`}
            labelHidden
            value={model || DEFAULT}
            options={withChosen([
              { value: DEFAULT, label: usual ? `${usual.label}, default` : 'Default model' },
              ...offered.map(({ id, label }) => ({ value: id, label }))
            ], model)}
            onChange={(value) => {
              const next = offered.find(({ id }) => id === value)
              const isLevel = next?.efforts.some((level) => level.value === effort)
              void chooseModel(seat, agent, { model: next?.id ?? '', effort: isLevel ? effort : '' })
            }}
          />
        </Box>
        <Box width="38%" minWidth={0}>
          <Select
            label={`Effort for ${who}`}
            labelHidden
            // "Default effort" would be cut off here at the width that Orca's sidebar normally has.
            placeholder="Effort"
            value={effort}
            disabled={!efforts.length}
            options={withChosen([{ value: DEFAULT, label: 'Default effort' }, ...efforts], effort)}
            onChange={(value) => void chooseModel(seat, agent, { model: current?.id ?? '', effort: value === DEFAULT ? '' : value })}
          />
        </Box>
      </Box>
      {trouble ? <Text tone="warning" size="xs">{`Orca couldn't list the models of ${AGENTS[agent]}. Until it can, you can only start with its default one. ${trouble}`}</Text> : null}
    </Stack>
  )
}

/** Apart from the effort, because it goes with any of them. */
function UltracodeSwitch({ seat, agent }: { seat: Seat; agent: Agent }) {
  const { isOn, obstacle } = ultracodeOf(seat, agent)
  return (
    <Stack gap="xs">
      <Switch label="Ultracode" checked={isOn} disabled={Boolean(obstacle)} onChange={(ultracode) => void chooseModel(seat, agent, { ultracode })} />
      {obstacle ? <Text muted size="xs">{obstacle}</Text> : null}
    </Stack>
  )
}

/** Right below the choice it's about. */
function Question({ about }: { about: keyof Team }) {
  const change = question()
  if (!change || !(about in change)) return null
  const roles = editsFor(change)
  const isPair = (change.reviewers ?? read(form).reviewers) === '2'
  const whose = roles.map((role) => `the ${role === 'lead' ? 'lead' : isPair ? 'reviewers' : 'reviewer'}`).join(' and ')
  const [text, it, original] = roles.length > 1 ? ['texts', 'them', 'originals'] : ['text', 'it', 'original']
  const what = change.lead ? `${AGENTS[change.lead]} as the lead`
    : change.reviewers ? (isPair ? 'two reviewers' : 'one reviewer')
    : `${AGENTS[(change.A ?? change.B) as Agent]} as ${isPair ? `reviewer ${about}` : 'the reviewer'}`
  return (
    <Callout tone="warning" title={`Replace the ${text} you edited?`}>
      <Text>{`You edited the ${text} for ${whose}. With ${what}, the ${original} would replace ${it}, and your edits would be gone for every new task. If you keep ${it}, check that ${it === 'it' ? 'it still fits' : 'they still fit'}.`}</Text>
      <Row gap="sm" wrap>
        <Button disabled={read(isReplacing)} onPress={() => replaceEdits(change)}>{`Use ${original}`}</Button>
        <Button disabled={read(isReplacing)} onPress={() => applyChange(change)}>Keep mine</Button>
        <Button variant="ghost" disabled={read(isReplacing)} onPress={() => set(asking, null)}>Cancel</Button>
      </Row>
    </Callout>
  )
}

/** Who sits there, and what it starts with. It only offers who can sit there, so with one there's nothing to choose. */
function SeatRow({ seat, agent, agents, name, who, label, note }: { seat: 'lead' | 'A' | 'B'; agent: Agent; agents: Agent[]; name: string; who: string; label: string; note?: string }) {
  const isChoice = agents.length > 1
  return (
    <Stack gap="xs">
      <Text size="sm"><Text size="sm" weight="medium">{name}</Text> <Text muted size="xs">{[isChoice ? '' : AGENTS[agent], note].filter(Boolean).join(', ')}</Text></Text>
      {isChoice ? (
        <RadioGroup label={label} labelHidden orientation="horizontal" value={agent} options={optionsFor(agents)} onChange={(value) => changeTeam({ [seat]: value as Agent })} />
      ) : null}
      <Question about={seat} />
      <ModelLists seat={seat} agent={agent} who={who} />
      {agent === 'claude' ? <UltracodeSwitch seat={seat} agent={agent} /> : null}
    </Stack>
  )
}

/** A long task gets more room, up to a point. About 45 characters fit in a line at the sidebar's normal width. */
const rowsFor = (task: string) =>
  Math.min(15, Math.max(7, task.split('\n').reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 45)), 0)))

/** Below the task, and only one row until somebody wants more. */
function RefineRow() {
  const chat = read(refining)
  const agent = ifAvailable(read(refiner))
  const other = read(otherTask)
  if (chat || read(isOpeningRefiner)) {
    const name = AGENTS[chat?.agent ?? agent]
    return (
      <Row gap="sm" wrap>
        {chat?.state === 'needs-user' ? <Text tone="danger" size="sm">{`${name} needs you in its tab`}</Text>
          : chat?.state === 'stopped' ? <Text tone="warning" size="sm">{`${name} stopped without a refined prompt. Look at its tab.`}</Text>
          : <Spinner label={`${name} is refining it…`} />}
        {chat ? <Button size="sm" tooltip="It goes on in its tab" onPress={() => set(refining, null)}>Stop waiting</Button> : null}
      </Row>
    )
  }
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap>
        <Button
          size="sm"
          icon="lightbulb"
          tooltip={`${AGENTS[agent]} rewrites it for the model that leads. You can undo it.`}
          disabled={!read(form).task.trim() || read(isStarting)}
          onPress={refine}
        >
          Refine prompt
        </Button>
        <IconButton size="sm" variant="ghost" icon="settings" label="Choose who refines it" onPress={() => update(isChoosingRefiner, (isOpen) => !isOpen)} />
        {other ? <Button size="sm" onPress={swapTasks}>{other.isRefined ? 'Use refined' : 'Undo'}</Button> : null}
      </Row>
      {other ? <Text muted size="xs">{other.isRefined ? 'This is your own text.' : `Refined for ${other.model}.`}</Text> : null}
      {read(isChoosingRefiner) ? (
        <Stack gap="xs">
          <RadioGroup label="Who refines it" orientation="horizontal" value={agent} options={optionsFor(read(available))} onChange={(value) => set(refiner, value as Agent)} />
          <ModelLists seat="refiner" agent={agent} who="the refiner" />
        </Stack>
      ) : null}
    </Stack>
  )
}

function PromptEditor({ role, original }: { role: Role; original: string }) {
  const draft = read(drafts)[role] ?? ''
  const refusal = read(refused)[role]
  return (
    <Stack gap="sm">
      <Text muted size="xs">
        {"Every new task will use this text. Each {{word}} is filled in when a task starts. What's between {{#if …}} and {{/if}} is only there when it applies."}
      </Text>
      <Textarea
        label={`Text for the ${role}`}
        labelHidden
        rows={20}
        invalid={Boolean(refusal)}
        value={draft}
        onChange={(value) => edit(role, value)}
        onSubmit={() => savePrompt(role)}
      />
      {refusal ? <Text tone="danger" size="sm">{refusal}</Text> : null}
      <Row gap="sm" wrap>
        <Button variant="solid" tone="accent" onPress={() => savePrompt(role)}>Save</Button>
        <Button onPress={() => edit(role, undefined)}>Cancel</Button>
        {draft.trim() === original ? null : <Button variant="ghost" onPress={() => edit(role, original)}>Original text</Button>}
      </Row>
    </Stack>
  )
}

function PromptSection({ prompt }: { prompt: Prompt }) {
  const { role, text, original, isOwn, results, problem } = prompt
  const isEditing = read(drafts)[role] !== undefined
  const name = role === 'lead' ? 'Lead' : read(form).reviewers === '2' ? 'Reviewers' : 'Reviewer'
  const view = (result: Prompt['results'][number]) => (
    <CodeView label={`${result.name} prompt`} code={result.text} language="markdown" lineNumbers={false} wrap maxHeight="lg" />
  )
  return (
    <Collapsible title={isOwn ? `${name} (edited)` : name} defaultOpen={isEditing}>
      {isEditing ? <PromptEditor role={role} original={original} /> : (
        <Stack gap="sm">
          {problem ? <Text tone="danger" size="sm">{problem}</Text> : null}
          {results.length > 1 ? (
            <Tabs label="Reviewers">
              {results.map((result) => <Tab key={result.name} value={result.name} label={result.name}>{view(result)}</Tab>)}
            </Tabs>
          ) : results.map(view)}
          <Row><Button icon="edit" onPress={() => edit(role, text)}>Edit</Button></Row>
        </Stack>
      )}
    </Collapsible>
  )
}

function Form({ last }: { last: View | null }) {
  const { task, reviewers, goal } = read(form)
  const fields = taskFields()
  const { lead: leader, A, B } = team()
  const others = canReview(leader, read(available)) as Agent[]
  const isPair = reviewers === '2'
  // A folder without a branch can have several repositories inside. A long name is only at the top of the
  // panel, because Orca never breaks a word in what a choice means.
  const branch = read(workspace)?.branch
  const place = !branch ? "each repository's current branch" : branch.length > 25 ? 'this branch' : branch
  return (
    <Stack gap="md">
      {last && (!last.isOver || last.mayStillWork) ? (
        <Callout tone="warning" title={last.mayStillWork ? 'Another task may still be going here' : 'Another task is still going here'}>
          <Text>Two at once would change the same files.</Text>
          <Row><Button onPress={showRun}>Show it</Button></Row>
        </Callout>
      ) : null}
      <Stack key="task" gap="xs">
        {fields.map((field, index) => (
          <Textarea
            key={index}
            label={index ? `Part ${index + 1} of ${fields.length}` : 'What do you want done?'}
            placeholder={index ? undefined : 'Add a CSV export to the reports page. Keep the current filters.'}
            rows={rowsFor(field)}
            // One that grew too long keeps what's in it as long as Orca gets no other text for it. That takes the
            // same field, so everything around it has a key: a message above it must not make it a new one.
            value={field.length > LONGEST_TEXT ? undefined : field}
            onChange={(text) => write(index, text)}
            onSubmit={start}
          />
        ))}
        {fields.length > 1 ? <Text muted size="xs">{`This is long, so it's in ${fields.length} fields. The agents get it as one text.`}</Text> : null}
        <RefineRow />
      </Stack>
      <RadioGroup
        label="Finish with"
        value={goal}
        options={[
          { value: 'pr', label: 'A pull request', description: "Or a local branch, if there's no remote." },
          {
            value: 'current-branch',
            label: 'Commits on this branch',
            description: `Pushed to ${place} before the review is over, if there's a remote. An open pull request is updated too.`
          },
          { value: 'plan', label: 'A plan only', description: 'Nothing in your project changes.' }
        ]}
        onChange={(value) => {
          update(form, (now) => ({ ...now, goal: value }))
          refreshPrompts()
        }}
      />
      <SeatRow seat="lead" agent={leader} agents={read(available)} name="Lead" who="the lead" label="Who leads" />
      <Stack gap="xs">
        <RadioGroup
          label="Reviewers"
          orientation="horizontal"
          value={reviewers}
          options={[{ value: '1', label: '1' }, { value: '2', label: '2' }]}
          onChange={(value) => changeTeam({ reviewers: value })}
        />
        <Question about="reviewers" />
      </Stack>
      <SeatRow
        seat="A" agent={A} agents={others} name={isPair ? 'Reviewer A' : 'Reviewer'} who={isPair ? 'reviewer A' : 'the reviewer'}
        label={isPair ? 'Who is reviewer A' : 'Who reviews'} note={others.length > 1 ? 'never the same agent as the lead' : 'always the opposite of the lead'}
      />
      {isPair ? <SeatRow seat="B" agent={B} agents={others} name="Reviewer B" who="reviewer B" label="Who is reviewer B" note="with a different focus than A" /> : null}
      <Row gap="sm">
        <Button variant="solid" tone="accent" icon="play" disabled={!task.trim() || isBusy() || isUndecided()} onPress={start}>{read(isStarting) ? 'Starting…' : 'Start'}</Button>
        <Text muted size="xs">or Ctrl/⌘ Enter</Text>
      </Row>
      <Text muted size="xs">
        {`Opens ${isPair ? 'three' : 'two'} chat tabs here: the lead in front, and the ${isPair ? 'reviewers' : 'reviewer'} behind it.`}
      </Text>
      <Collapsible title="See and edit the prompts" open={read(prompts) !== null} onChange={showPrompts}>
        <Stack gap="sm">
          {read(prompts)?.length ? null : <Skeleton lines={4} />}
          {read(prompts)?.map((prompt) => <PromptSection key={prompt.role} prompt={prompt} />)}
        </Stack>
      </Collapsible>
      <Collapsible title="Start from a chat instead">
        <Stack gap="sm">
          <Switch label="Slash command" checked={read(hasCommand)} onChange={switchCommand} />
          <Text muted size="xs">
            {`In a new chat, type /adversarial-collab (Claude Code${read(available).includes('antigravity') ? ' and Antigravity' : ''}) or $adversarial-collab (Codex) and what you want done. That chat leads, and it can use the images you paste.`}
          </Text>
        </Stack>
      </Collapsible>
      {last?.isOver && !last.mayStillWork ? <Button onPress={showRun}>Back to the last task</Button> : null}
    </Stack>
  )
}

function Agents({ of: { isOver, agents, finished } }: { of: View }) {
  if (!agents.length && !finished) return null
  return (
    <Stack gap="xs">
      <Heading level={3}>Agents</Heading>
      {agents.length ? (
        <List label="Agents">
          {agents.map(({ name, role, setup, doing, tone }) => (
            <ListItem key={role}>
              <Row justify="between" wrap>
                <Text>{name} <Text muted size="xs">{role}</Text></Text>
                <Badge tone={tone}>{doing}</Badge>
              </Row>
              {setup ? <Text muted size="xs">{setup}</Text> : null}
            </ListItem>
          ))}
        </List>
      ) : null}
      {finished ? <Text muted size="xs">{`Finished: ${finished}`}</Text> : null}
      {isOver ? null : <Text muted size="xs">Each one works in its own chat tab, so you can follow along.</Text>}
    </Stack>
  )
}

function RoundReviews({ of: view, round }: { of: View; round: Round }) {
  const { title, summary, detail, startedAt } = round
  const found = read(reviews)[keyOf(view.id, round.number)]
  return (
    <Collapsible title={title} description={summary} open={isOpen(view, round)} onChange={(open) => toggleRound(view, round, open)}>
      <Text muted size="xs">{detail}{startedAt ? <> Started <RelativeTime muted at={startedAt} /></> : null}</Text>
      {typeof found === 'string' ? <Text tone="danger" size="sm">{found}</Text> : null}
      {found ? null : <Skeleton lines={4} />}
      {Array.isArray(found) ? found.map(({ name, verdict, tone, text }) => (
        <Stack key={name} gap="xs">
          <Row gap="sm"><Text weight="medium">{name}</Text><Badge tone={tone}>{verdict}</Badge></Row>
          <Markdown content={text} />
        </Stack>
      )) : null}
    </Collapsible>
  )
}

/** First how things are and what to do, then the details. The reviews are only there after the end, and then they say more than the agents. */
function Progress({ of: view }: { of: View }) {
  const { id, title, startedAt, isApproved, notices, stops, rounds, pullRequests, plan, retry, mayStillWork } = view
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Heading level={2}>{title}</Heading>
        <Text muted size="xs">Started <RelativeTime muted at={startedAt} /></Text>
      </Stack>
      {notices.map(({ tone, title, text }) => (
        // Orca's own icon for a success is a light bulb.
        <Callout key={title} tone={tone} title={title} icon={tone === 'success' ? 'check' : undefined}><Text>{text}</Text></Callout>
      ))}
      {stops.length ? <Button variant="solid" tone="accent" disabled={read(isResuming)} onPress={() => letGoOn(id, stops)}>Let it go on</Button> : null}
      {pullRequests.map(({ url, label }) => (
        // Until it's approved, it's something to look at and not the next step.
        <Button key={url} variant={isApproved ? 'solid' : 'outline'} tone={isApproved ? 'accent' : 'neutral'} icon="open-external" onPress={() => shell.openExternal(url)}>{label}</Button>
      ))}
      {plan ? <Collapsible title="The approved plan"><Markdown content={plan} /></Collapsible> : null}
      {rounds.length ? (
        <Stack gap="xs">
          <Heading level={3}>Reviews</Heading>
          {rounds.map((round) => <RoundReviews key={round.number} of={view} round={round} />)}
        </Stack>
      ) : null}
      <Agents of={view} />
      {retry && !mayStillWork
        ? <Button variant="solid" tone="accent" onPress={() => newTask(view)}>Try again</Button>
        : <Button onPress={() => newTask(view)}>New task</Button>}
    </Stack>
  )
}

/** A new task takes the panel, but the ones before it can still wait for the person. */
function OtherPauses({ shown }: { shown?: string }) {
  const others = read(paused).filter(({ id }) => id !== shown)
  if (!others.length) return null
  return (
    <Stack gap="xs">
      <Heading level={3}>Paused tasks</Heading>
      <List label="Paused tasks">
        {others.map(({ id, title, who, stops }) => (
          <ListItem key={id}>
            <Text>{title}</Text>
            <Text muted size="xs">{`${who}. Task ${id}`}</Text>
            <Row><Button disabled={read(isResuming)} onPress={() => letGoOn(id, stops)}>Let it go on</Button></Row>
          </ListItem>
        ))}
      </List>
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
          <Row><Button onPress={checkAgain}>{here ? 'OK' : 'Check again'}</Button></Row>
        </Callout>
      ) : null}
      {isFormShown() ? <Form key="form" last={view} /> : here && view ? <Progress of={view} /> : read(problem) ? null : <Skeleton lines={6} />}
      {here ? <OtherPauses shown={isFormShown() ? undefined : view?.id} /> : null}
    </Stack>
  )
}
