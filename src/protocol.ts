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

/** The chat that refines a task, the tag around its answer, and what to call the model that the prompt is for. */
export type Refiner = { sessionId: string; mark: string; model: string }
/** `text` is the refined prompt when it's done, and what went wrong when it failed. */
export type Refined = { state: 'working' | 'needs-user' | 'stopped' | 'done' | 'failed'; text: string }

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
  startedAt: number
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
  plan: string | null
  retry: (Choices & { task: string }) | null
}

/** A task that waits until the person lets a stopped reviewer go on. */
export type Pause = { id: string; title: string; who: string; stops: string[] }

/** What a reviewer wrote in a round, as Markdown. */
export type Review = { name: string; verdict: string; tone: Tone; text: string }

declare module 'orca' {
  interface PluginRequests {
    /** The workspace, its newest run, every run in it that's paused, and whose text the person has changed. Without an ID, it's the workspace in front. */
    'collab.look': {
      input: { workspaceId?: string }
      output: { workspace: Workspace | null; run: View | null; paused: Pause[]; hasCommand: boolean; chosen: ChosenModels; edited: Role[] }
    }
    /** Answers as soon as the run exists. The chats open after that. `ultracode` has those that show it as on. */
    'collab.start': { input: Choices & { workspaceId: string; task: string; ultracode: Seat[] }; output: View }
    /** Lets reviewers go on after these stops, and tells the lead. Only the panel can do this, because an agent can run every command. */
    'collab.resume': { input: { runId: string; stops: string[] }; output: null }
    /** What the reviewers wrote in a round that's over. */
    'collab.reviews': { input: { runId: string; number: number }; output: Review[] }
    /** Opens a chat that rewrites the task for the lead. Answers when the chat is open. */
    'collab.refine': { input: { workspaceId: string; task: string; lead: Agent; agent: Agent }; output: Refiner }
    /** How far that chat is, right now. */
    'collab.refined': { input: { sessionId: string; mark: string }; output: Refined }
    /** Who can be chosen, with their models. Takes a second or two, because Orca asks all of them. */
    'collab.models': { input: { workspaceId: string }; output: ModelLists }
    /** Remembers a model for every new task. */
    'collab.choose': { input: ModelChoice & { seat: Seat; agent: Agent }; output: null }
    /** Remembers who reviews in every new task. */
    'collab.chooseReviewers': { input: { A: Agent; B: Agent }; output: null }
    'collab.prompts': { input: Choices & { workspaceId: string }; output: Prompt[] }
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
