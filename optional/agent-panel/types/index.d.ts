export type RunStatus = 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'

export type Run = {
  id: string
  type: string
  description: string
  status: RunStatus
  /** The engine's own progress summary, '' when it has none yet. */
  summary: string
  model: string
  effort: string
  tokens: number
  cost?: number
  startedAt: number
  endedAt?: number
}

export type Limit = { kind: string; percent: number; resetsAt?: string }
export type Stats = { startedAt: number; cost?: number; limits: Limit[] }
export type Look = { doll: string; color: string }
export type View = { expanded: string[]; isDoneOpen: boolean }

declare module 'claude-code' {
  interface PluginState {
    'agent-panel': {
      runs: Shaped<Run[]>
      stats: Shaped<Stats>
      activity: Shaped<Record<string, string>>
      steps: Shaped<Record<string, string[]>>
      looks: Shaped<Record<string, Look>>
      view: Shaped<View>
      now: number
      autoOpened: boolean
      focused: string
    }
  }
}
