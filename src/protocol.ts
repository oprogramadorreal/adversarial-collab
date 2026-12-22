// What the panel can ask worker.mjs, and what it hears back.
export type Agent = 'claude' | 'codex'
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type Choices = { lead: Agent; reviewers: string; goal: string }
export type Workspace = { id: string; name: string; branch: string | null; isOnThisComputer: boolean }

/** Who can have a model of their own. One reviewer alone is A. */
export type Seat = 'lead' | 'A' | 'B'
export type Model = { id: string; label: string; isDefault: boolean; efforts: { value: string; label: string }[] }
/** Empty means that it's up to Orca. */
export type ModelChoice = { model: string; effort: string }
export type ChosenModels = Partial<Record<Seat, Partial<Record<Agent, ModelChoice>>>>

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
  isOver: boolean
  notice: { tone: Tone; title: string; text: string } | null
  agents: { name: string; role: string; setup: string | null; sessionId: string | null; doing: string; tone: Tone }[]
  rounds: { title: string; detail: string; tone: Tone }[]
  pullRequests: { url: string; label: string }[]
  plan: string | null
  retry: { task: string; reviewers: string; goal: string } | null
}

declare module 'orca' {
  interface PluginRequests {
    /** The workspace and its newest run. Without an ID, it's the workspace in front. */
    'collab.look': {
      input: { workspaceId?: string }
      output: { workspace: Workspace | null; run: View | null; hasCommand: boolean; chosen: ChosenModels }
    }
    /** Answers as soon as the run exists. The chats open after that. */
    'collab.start': { input: Choices & { workspaceId: string; task: string }; output: View }
    /** Takes a second or two, because Orca asks both agents. */
    'collab.models': { input: { workspaceId: string }; output: Record<Agent, { models: Model[]; problem: string }> }
    /** Remembers a model for every new task. */
    'collab.choose': { input: ModelChoice & { seat: Seat; agent: Agent }; output: null }
    'collab.prompts': { input: Choices & { workspaceId: string }; output: Prompt[] }
    /** Every new task uses this text from now on. Refuses one that wouldn't work. */
    'collab.changePrompt': { input: { role: Role; text: string }; output: null }
    /** Adds the slash command to both agents, or removes it. Answers whether it's there now. */
    'collab.command': { input: { add: boolean }; output: boolean }
  }
  interface PluginPanelEvents {
    /** Some run was saved, by this plugin or by an agent's command. */
    'collab.changed': null
  }
}
