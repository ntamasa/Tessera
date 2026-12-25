import { expect, mock, test } from 'claude-code/testing'

import { DOLLS, dollCells, lookOf, parseLooks } from './dolls'
import { activityOf, fmtCost, fmtLimit, fmtModel, fmtTime, fmtTokens } from './format'

const pane = (bodyColumns: number, bodyRows: number) =>
  ({
    plugin: 'agent-panel',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'agent-panel',
    props: { title: 'Agents', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows }, view: {} },
  }) as const

const T0 = 1_800_000_000_000
const agent = (id: string, type: string, more: object = {}) => ({
  id, type, description: `task ${id}`, status: 'running', kind: 'local_agent', taskStatus: 'running', label: `task ${id}`,
  startTime: T0, cwd: '/', model: 'claude-haiku-5-5', effort: 'high', tokenCount: 172_200, tokenSamples: [], cost: { usd: 0.31 }, hasRow: true, ...more,
})

// Stands for the engine beneath the plugin.
function engine(on: any, world: { agents: object[]; files?: Record<string, string> }) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/home/me' })
  const seen = { opened: 0, status: '' as string | undefined, viewed: [] as string[], blits: [] as string[] }
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'agent-panel' } }))
  on('fs.read', (_: unknown, e: any) => {
    const text = world.files?.[e.path]
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('agent.list', () => ({ value: world.agents }))
  on('session.usage', () => ({
    value: {
      startedAt: T0 - 72 * 60_000, context: { window: 200_000 }, cost: { usd: 4.82 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 34 }, { kind: 'seven_day', percentUsed: 61.2, resetsAt: new Date(2027, 0, 3, 9).toISOString() }],
    },
  }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'Looking', toolUses: [{ tool_use_id: 't', tool: 'Read', input: { file_path: '/a/spec.md' } }] }] }))
  on('ui.panes', () => ({ value: seen.opened ? [{ id: 'agent-panel', title: 'Agents', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  on('ui.open', () => { seen.opened += 1; return { value: { isPlaced: true } } })
  on('ui.status', (_: unknown, e: any) => { seen.status = e.text; return { value: undefined } })
  on('ui.view', (_: unknown, e: any) => { seen.viewed.push(e.agentId); return { value: {} } })
  on('ui.blit', (_: unknown, e: any) => { seen.blits.push(e.key); return { value: {} } })
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'a1' }))
  on('tool.call', () => ({ result: {} }))
  return { clock, seen }
}
const start = ($: any) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const spawn = ($: any) => $.agent.spawn({ prompt: 'x', description: 'task a1', subagentType: 'implementer' })
const words = async (ui: any): Promise<string> => (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('\n')

test('the panel shows limits, session and each agent', async ($, on) => {
  const { clock, seen } = engine(on, { agents: [agent('a1', 'implementer'), agent('a2', 'reviewer-security')] })
  await start($)
  await spawn($)
  await spawn($)
  await clock.advance(1000)
  expect(seen.opened).toBe(1)
  expect(seen.status).toBe('5h 34% · weekly 61%')

  const ui = await $.ui.mount(pane(80, 60))
  const text = await words(ui)
  for (const part of ['5h 34%', 'weekly 61% · reset 01.03', 'Session · $4.82 · 1h 12m · 2 agents running', 'implementer', 'reviewer-security', '172.2k · $0.31', 'Haiku 5.5 · high', 'Working'])
    expect(text).toContain(part)
  expect((await ui.findAll({ type: 'Raster' })).length).toBe(4)

  await clock.advance(1000)
  expect(seen.blits).toContain('doll-a1')
  expect(seen.blits).toContain('spin-a2')
  await ui.unmount()
})

test('an agent’s tool calls become its status', async ($, on) => {
  const { clock } = engine(on, { agents: [agent('a1', 'implementer')] })
  await start($)
  await $.tool.call({ tool: 'Bash', command: 'npm test', agentId: 'a1' } as never)
  await clock.advance(1000)
  const ui = await $.ui.mount(pane(80, 60))
  expect(await words(ui)).toContain('Running tests')
  await ui.unmount()
})

test('an agent unfolds to its steps and opens its transcript', async ($, on) => {
  const { clock, seen } = engine(on, { agents: [agent('a1', 'implementer')] })
  await start($)
  await clock.advance(1000)
  const ui = await $.ui.mount(pane(50, 60))
  await ui.press({ key: 'toggle-a1' })
  expect(await words(ui)).toContain('Reading spec.md')
  await ui.press({ key: 'open-a1' })
  expect(seen.viewed).toEqual(['a1'])
  await ui.press({ key: 'fold-a1' })
  expect(await ui.find({ key: 'open-a1' })).toBeUndefined()
  await ui.unmount()
})

test('agents that would not fit lose their dolls; finished ones fold away', async ($, on) => {
  const world = { agents: Array.from({ length: 7 }, (_, i) => agent(`a${i}`, 'implementer')) }
  const { clock } = engine(on, world)
  await start($)
  await clock.advance(1000)
  const ui = await $.ui.mount(pane(80, 30))
  expect(await ui.find({ key: 'doll-a0' })).toBeUndefined()
  expect(await words(ui)).toContain('172.2k')
  // The engine dropped six of them.
  world.agents = world.agents.slice(0, 1)
  await clock.advance(1000)
  expect((await ui.find({ key: 'done' }))?.props.label).toBe('▸ Done (6)')
  expect(await ui.find({ key: 'doll-a0' })).toBeDefined()
  await ui.press({ key: 'done' })
  expect(await ui.find({ key: 'toggle-a5' })).toBeDefined()
  await ui.unmount()
})

test('the person’s file changes a look', async ($, on) => {
  const files = { '/home/me/.claude/agent-panel.json': '{"implementer":{"color":"#112233"}}' }
  const { clock } = engine(on, { agents: [agent('a1', 'implementer')], files })
  await start($)
  await clock.advance(1000)
  const ui = await $.ui.mount(pane(80, 60))
  expect((await ui.find({ key: 'doll-a1' }))?.props.cells).toBe(dollCells({ doll: 'coder', color: '#112233' }))
  await ui.unmount()
})

test('formats, looks and activities', async () => {
  expect([fmtTokens(950), fmtTokens(172_200), fmtTokens(999_960)]).toEqual(['950', '172.2k', '1.00M'])
  expect([fmtTime(42_000), fmtTime(360_000), fmtTime(4_320_000)]).toEqual(['42s', '6m', '1h 12m'])
  expect([fmtModel('claude-haiku-5-5'), fmtModel('claude-opus-5-20260101'), fmtModel('other')]).toEqual(['Haiku 5.5', 'Opus 5', 'other'])
  expect([fmtCost(0.31), fmtCost(0.002), fmtCost(undefined)]).toEqual(['$0.31', '<$0.01', ''])
  expect(fmtLimit({ kind: 'five_hour', percent: 34, resetsAt: new Date(2026, 11, 25, 18, 5).toISOString() }, true)).toBe('5h 34% · reset 18:05')
  expect(activityOf('Edit', { file_path: 'C:\\app\\src\\auth.ts' }, false)).toBe('Editing auth.ts')
  expect(activityOf('Write', { file_path: '/a/auth.test.ts' }, false)).toBe('Writing tests')
  expect(activityOf('Edit', { file_path: '/a/auth.ts' }, true)).toBe('Fixing tests')
  expect(Object.keys(DOLLS).length).toBe(10)
  expect(lookOf('Plan', {})).toEqual({ doll: 'detective', color: '#ff8a3d' })
  expect(lookOf('constructor', {})).toEqual(lookOf('constructor', {}))
  expect(parseLooks('{"x":{"doll":"nope"}}').problems).toEqual(['x: unknown doll'])
  expect(parseLooks('{').problems).toEqual(['not valid JSON'])
})

test('the panel says when it has the keyboard, and marks the chosen agent', async ($, on) => {
  const { clock } = engine(on, { agents: [agent('a1', 'implementer'), agent('a2', 'Plan')] })
  on('ui.focus', { plugin: '*' }, () => ({}))
  await start($)
  await clock.advance(1000)
  const away = await $.ui.mount(pane(80, 60))
  expect(await words(away)).not.toContain('Esc back')
  expect(await words(away)).toContain('Ctrl+X Tab to focus')
  await away.unmount()
  await $.ui.focus({ component: 'Pane', requestId: 'agent-panel', plugin: 'agent-panel', element: 'toggle-a2', origin: { kind: 'person' } })
  const site = pane(80, 60)
  const ui = await $.ui.mount({ ...site, props: { ...site.props, isFocused: true } })
  expect(await words(ui)).toContain('Esc back')
  expect(await words(ui)).not.toContain('Ctrl+X Tab to focus')
  expect((await ui.findAll({ type: 'Text', text: /▶/ })).length).toBe(1)
  await ui.unmount()
})

test('the large dolls stay available', { options: { dollSize: 'large' } }, async ($, on) => {
  const { clock } = engine(on, { agents: [agent('a1', 'implementer')] })
  await start($)
  await clock.advance(1000)
  const ui = await $.ui.mount(pane(80, 60))
  expect((await ui.find({ key: 'doll-a1' }))?.props).toMatchObject({ columns: 16, rows: 6 })
  await ui.unmount()
})
