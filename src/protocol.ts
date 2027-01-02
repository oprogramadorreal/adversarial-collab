// What the panel can ask worker.mjs, and what it hears back.
export type Agent = 'claude' | 'codex' | 'antigravity'
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** `reviewers` has the agent of each one, so one or two of them. None is the lead's. */
export type Choices = { lead: Agent; reviewers: Agent[]; goal: string }
export type Workspace = { id: string; name: string; branch: string | null; isOnThisComputer: boolean }

/** Who can have a model of their own. One reviewer alone is A. */
export type Seat = 'lead' | 'A' | 'B' | 'refiner'
export type Model = { id: string; label: string; isDefault: boolean; efforts: { value: string; label: string }[]; ultracode: boolean }
/** Empty means that it's up to Orca. Ultracode is only there when it's on, also while the model doesn't have it. */
export type ModelChoice = { model: string; effort: string; ultracode?: boolean }
/** Also who reviews. Before anybody chooses, that's up to `reviewersFor`. */
export type ChosenModels = Partial<Record<Seat, Partial<Record<Agent, ModelChoice>>>> & { reviewers?: { A: Agent; B: Agent } }
/** Only of agents that can be chosen here. */
export type ModelLists = Partial<Record<Agent, { models: Model[]; problem: string }>>

/** What the user chose for the start of a task in the queue. `from` is the branch: the default one, or the one of the task before. */
export type QueueChoices = { when: 'finished' | 'merged'; from: 'default' | 'previous'; merge: boolean; deleteBranch: boolean }
/** Settings that belong to one task. `texts` has the prompts that are edited for it, with null for the original. One that isn't there is as in every new task. */
export type OwnSettings = { chosen: ChosenModels; texts: Partial<Record<Role, string | null>> }
/** The task that another one waits for. `branch` is null until it's known. */
/** `version` is another one when somebody changed what that task should do. */
export type Before = { id: string; version: string; title: string; goal: string; branch: string | null }
/** `after` and `version` are the task that the user saw as the one before. */
export type QueueRequest = Choices & QueueChoices & OwnSettings & { workspaceId: string; runId?: string; after: string; version: string; task: string; ultracode: Seat[]; wants?: Refined['wants'] }
/** Here, they're the task that the start was chosen for. `after` is empty when it has to be chosen again. */
export type QueuedForm = Choices & QueueChoices & OwnSettings & { after: string; version: string; task: string; wants?: Refined['wants'] }
/** A line in the list of tasks. `note` says why a task in the queue is waiting. */
export type TaskLine = { id: string; title: string; text: string; tone: Tone; isQueued: boolean; note: string | null; chats: string[] }

/** The chat that refines a task, the tag around its answer, and what to call the model that the prompt is for. */
export type Refiner = { sessionId: string; mark: string; model: string }
/** `text` is the refined prompt when it's done, and what went wrong when it failed. `wants` is the goal that it asks for, when that's clear and isn't a pull request. */
export type Refined = { state: 'working' | 'needs-user' | 'stopped' | 'done' | 'failed'; text: string; wants?: 'current-branch' | 'plan' }

export type Role = 'lead' | 'reviewer'
/** `text` is what a person can edit, and `results` what each agent would get with the choices in the form. */
export type Prompt = {
  role: Role
  text: string
  original: string
  isOwn: boolean
  results: { name: string; text: string }[]
  problem: string
}

/** A run, in the words of view.mjs. */
export type View = {
  id: string
  title: string
  /** For a task in the queue, when it was added. */
  startedAt: number
  /** How it is, in one or two words. */
  state: { text: string; tone: Tone }
  isOver: boolean
  /** By every reviewer, and nothing has changed since. */
  isApproved: boolean
  /** It counts as over, but nobody knows if the lead got its task. */
  mayStillWork: boolean
  /** Who needs the person, and then how the run ended. */
  notices: { tone: Tone; title: string; text: string }[]
  /** The messages that somebody stopped a reviewer on. Until the person lets it go on, the lead can't write to it. */
  stops: string[]
  /** Orca's IDs of all its chats. Any of them can need the person, also after the end. */
  chats: string[]
  /** When the run is over, only those that still do something. The others are in `finished`, in words. */
  agents: { name: string; role: string; setup: string | null; doing: string; tone: Tone }[]
  finished: string
  /** Only when the run is over, the newest first. `isOpen` is how it starts. */
  rounds: { number: number; title: string; summary: string; detail: string; startedAt: number | null; isOpen: boolean }[]
  pullRequests: { url: string; label: string }[]
  /** The other task's branch that this one is on top of, and the pull request it depends on. One for each repository. */
  builtOn: { text: string; url: string | null }[]
  /** While it waits in the queue: for what, why, and what was chosen for it. */
  queued: { before: Before | null; waiting: string; choices: { label: string; value: string }[] } | null
  /** Then trying again means going back into the queue. */
  isFromQueue: boolean
  plan: string | null
  retry: (Choices & { task: string }) | null
}

/** A task that waits until the person lets a stopped reviewer go on. */
export type Pause = { id: string; title: string; who: string; stops: string[] }

/** What a reviewer wrote in a round, as Markdown. */
export type Review = { name: string; verdict: string; tone: Tone; text: string }

declare module 'orca' {
  interface PluginRequests {
    /**
     * The workspace, one run in it, every one that's paused, and whose text the person has changed. Without an ID,
     * it's the workspace in front, and its newest run. `tasks` are those to choose from, `last` is the one that a
     * new task in the queue would wait for, and `main` is the default branch, if that's known.
     */
    'collab.look': {
      input: { workspaceId?: string; runId?: string }
      output: { workspace: Workspace | null; run: View | null; paused: Pause[]; tasks: TaskLine[]; last: Before | null; main: string | null; hasCommand: boolean; chosen: ChosenModels; edited: Role[] }
    }
    /** Answers as soon as the run exists. The chats open after that. `ultracode` has those that show it as on, and `insteadOf` is one that couldn't start. */
    'collab.start': { input: Choices & { workspaceId: string; task: string; ultracode: Seat[]; insteadOf?: string }; output: View }
    /** Adds a task to the queue, or changes the one with this `runId`. */
    'collab.queue': { input: QueueRequest; output: { id: string } }
    /** Everything about a task in the queue, to change it. */
    'collab.queued': { input: { runId: string }; output: QueuedForm }
    'collab.cancel': { input: { runId: string }; output: null }
    /** Puts a task that couldn't start back in the queue. `isSure` says that the person looked, and its lead isn't working. */
    'collab.again': { input: { runId: string; isSure: boolean }; output: { id: string } }
    /** Lets reviewers go on after these stops, and tells the lead. Only the panel can do this, because an agent can run every command. */
    'collab.resume': { input: { runId: string; stops: string[] }; output: null }
    /** What the reviewers wrote in a round that's over. */
    'collab.reviews': { input: { runId: string; number: number }; output: Review[] }
    /** Opens a chat that rewrites the task for the lead. Answers when the chat is open. */
    'collab.refine': { input: { workspaceId: string; task: string; lead: Agent; agent: Agent } & Partial<OwnSettings>; output: Refiner }
    /** How far that chat is, right now. */
    'collab.refined': { input: { sessionId: string; mark: string }; output: Refined }
    /** Who can be chosen, with their models. Takes a second or two, because Orca asks all of them. */
    'collab.models': { input: { workspaceId: string }; output: ModelLists }
    /** Remembers a model for every new task. */
    'collab.choose': { input: ModelChoice & { seat: Seat; agent: Agent }; output: null }
    /** Remembers who reviews in every new task. */
    'collab.chooseReviewers': { input: { A: Agent; B: Agent }; output: null }
    /** `queue` is there for a task that starts later, with its own settings. */
    'collab.prompts': { input: Choices & { workspaceId: string; queue?: QueueChoices & OwnSettings & { after: string; version: string } }; output: Prompt[] }
    /** Refuses a text that wouldn't work. Otherwise it's how the text is kept, or null when it's the original. */
    'collab.checkPrompt': { input: { role: Role; text: string }; output: string | null }
    /** Every new task uses this text from now on. Refuses one that wouldn't work. */
    'collab.changePrompt': { input: { role: Role; text: string }; output: null }
    /** Makes these texts the original ones again, all of them or none. */
    'collab.resetPrompts': { input: { roles: Role[] }; output: null }
    /** Adds the slash command to the agents, or removes it. Answers whether it's there now. */
    'collab.command': { input: { add: boolean }; output: boolean }
  }
  interface PluginPanelEvents {
    /** Some run was saved, by this plugin or by an agent's command. */
    'collab.changed': null
  }
}
