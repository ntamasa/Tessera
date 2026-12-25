import type { Limit, Run } from '../types'

export const fmtTokens = (n: number): string => (n < 1000 ? String(n) : n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`)
export const fmtCost = (usd: number | undefined): string => (usd === undefined ? '' : usd > 0 && usd < 0.005 ? '<$0.01' : `$${usd.toFixed(2)}`)

export function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`
}

// claude-haiku-5-5-20260101 -> Haiku 5.5
export function fmtModel(id: string): string {
  const m = /claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(id)
  if (!m?.[1]) return id
  return `${m[1][0]?.toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
}

const two = (n: number): string => String(n).padStart(2, '0')

export function fmtLimit(limit: Limit, withReset: boolean): string {
  const isWeekly = limit.kind === 'seven_day'
  const name = isWeekly ? 'weekly' : limit.kind === 'five_hour' ? '5h' : limit.kind.replaceAll('_', ' ')
  const at = limit.resetsAt ? new Date(limit.resetsAt) : undefined
  const hasReset = withReset && at !== undefined && !Number.isNaN(at.getTime())
  const when = !hasReset ? '' : limit.kind === 'five_hour' ? `${two(at.getHours())}:${two(at.getMinutes())}` : `${two(at.getMonth() + 1)}.${two(at.getDate())}`
  return `${name} ${Math.round(limit.percent)}%${when && ` · reset ${when}`}`
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const base = (path: unknown): string => String(path ?? '').split(/[\\/]/).at(-1) || 'file'
const TEST_FILE = /(^|[\\/])(tests?|__tests__|spec)[\\/]|[._-](test|spec)\.\w+$|(^|[\\/])test_[^\\/]+$/i
const TEST_RUN = /\b(vitest|jest|pytest|playwright test|phpunit|rspec|(npm|pnpm|yarn|bun|cargo|go|dotnet|mvn|gradle|deno)( run)? test)\b/i

export const isTestRun = (tool: string, input: Record<string, unknown>): boolean =>
  (tool === 'Bash' || tool === 'PowerShell') && TEST_RUN.test(String(input.command ?? ''))

// What a tool call looks like from outside: a guess in a few words, at no token cost.
export function activityOf(tool: string, input: Record<string, unknown>, isFixing: boolean): string {
  switch (tool) {
    case 'Edit':
    case 'Write':
    case 'NotebookEdit': {
      if (isFixing) return 'Fixing tests'
      const path = input.file_path ?? input.notebook_path
      if (TEST_FILE.test(String(path ?? ''))) return 'Writing tests'
      return `${tool === 'Write' ? 'Writing' : 'Editing'} ${base(path)}`
    }
    case 'Read':
      return `Reading ${base(input.file_path)}`
    case 'Grep':
    case 'Glob':
      return `Searching ${oneLine(String(input.pattern ?? 'files'))}`
    case 'Bash':
    case 'PowerShell': {
      if (isTestRun(tool, input)) return 'Running tests'
      const command = String(input.command ?? '')
      if (/\bgit commit\b/.test(command)) return 'Committing changes'
      if (/\bgit push\b/.test(command)) return 'Pushing changes'
      return oneLine(String(input.description ?? '')) || `Running ${oneLine(command)}`
    }
    case 'WebSearch':
      return 'Searching the web'
    case 'WebFetch':
      return 'Reading a web page'
    case 'Agent':
      return `Starting ${String(input.subagent_type ?? 'an agent')}`
    case 'Skill':
      return `Using ${String(input.skill ?? 'a skill')}`
    default:
      return `Using ${tool.split('__').at(-1)}`
  }
}

export const isActive = (r: Run): boolean => r.status === 'running' || r.status === 'pending' || r.status === 'waiting'
export const isOver = (r: Run): boolean => r.status === 'completed' || r.status === 'failed' || r.status === 'killed'
export const STATUS_WORD: Record<Run['status'], string> = {
  pending: 'Starting', running: 'Working', waiting: 'Waiting', idle: 'Idle', completed: 'Done', failed: 'Failed', killed: 'Stopped',
}

export type Row = { role: string; text: string; toolUses: readonly { tool: string; input: Record<string, unknown>; isError?: true }[] }

// The agent's last steps: what it said and what it called, newest last.
export function stepsOf(rows: readonly Row[], most: number): string[] {
  const steps: string[] = []
  for (const row of rows) {
    if (row.role !== 'assistant') continue
    const said = oneLine(row.text)
    if (said) steps.push(`“${said.slice(0, 200)}”`)
    for (const use of row.toolUses) steps.push(`${use.isError ? '✗' : '›'} ${activityOf(use.tool, use.input ?? {}, false).slice(0, 200)}`)
  }
  return steps.slice(-most)
}
