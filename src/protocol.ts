// What the panel can ask worker.mjs, and what it hears back.
export type Agent = 'claude' | 'codex'
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type Choices = { lead: Agent; reviewers: string; goal: string }
export type Workspace = { id: string; name: string; branch: string | null; isOnThisComputer: boolean }
export type Prompt = { name: string; text: string }

/** A run, in the words of view.mjs. */
export type View = {
  id: string
  title: string
  isOver: boolean
  notice: { tone: Tone; title: string; text: string } | null
  agents: { name: string; role: string; sessionId: string | null; doing: string; tone: Tone }[]
  rounds: { title: string; detail: string; tone: Tone }[]
  pullRequest: string | null
  plan: string | null
  retry: { task: string; reviewers: string; goal: string } | null
}

declare module 'orca' {
  interface PluginRequests {
    /** The workspace and its newest run. Without an ID, it's the workspace in front. */
    'collab.look': { input: { workspaceId?: string }; output: { workspace: Workspace | null; run: View | null; hasCommand: boolean } }
    /** Answers as soon as the run exists. The chats open after that. */
    'collab.start': { input: Choices & { workspaceId: string; task: string }; output: View }
    'collab.preview': { input: Choices & { workspaceId: string }; output: Prompt[] }
    /** Adds the slash command to both agents, or removes it. Answers whether it's there now. */
    'collab.command': { input: { add: boolean }; output: boolean }
  }
  interface PluginPanelEvents {
    /** Some run was saved, by this plugin or by an agent's command. */
    'collab.changed': null
  }
}
