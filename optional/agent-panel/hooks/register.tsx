import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { Look, Run, Stats, View } from '../types'
import { COLS, ROWS, dollCells, lookOf, parseLooks, spinCells } from './dolls'
import type { Size } from './dolls'
import { STATUS_WORD, activityOf, fmtCost, fmtLimit, fmtModel, fmtTime, fmtTokens, isActive, isOver, isTestRun, stepsOf } from './format'

const PANE = 'agent-panel'
const TITLE = 'Agents'
const TICK_MS = 1000
const FRAME_MS = 200
const STEPS = 8
const KEEP = 100

const runs = atom({ plugin: 'agent-panel', key: 'runs' } as const, [], { shape: 'runs-1' })
const stats = atom({ plugin: 'agent-panel', key: 'stats' } as const, { startedAt: 0, limits: [] }, { shape: 'stats-1' })
const activity = atom({ plugin: 'agent-panel', key: 'activity' } as const, {}, { shape: 'activity-1' })
const steps = atom({ plugin: 'agent-panel', key: 'steps' } as const, {}, { shape: 'steps-1' })
const looks = atom({ plugin: 'agent-panel', key: 'looks' } as const, {}, { shape: 'looks-1' })
const view = atom({ plugin: 'agent-panel', key: 'view' } as const, { expanded: [], isDoneOpen: false }, { shape: 'view-1' })
const now = atom({ plugin: 'agent-panel', key: 'now' } as const, 0)
const autoOpened = atom({ plugin: 'agent-panel', key: 'autoOpened' } as const, false)
// The key of the element holding the pane's focus ring.
const focused = atom({ plugin: 'agent-panel', key: 'focused' } as const, '')

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function toRun(a: AgentInfo, prev: Run | undefined, at: number): Run {
  const run: Run = {
    id: a.id,
    type: a.type,
    description: a.description,
    status: a.status,
    summary: a.label && a.label !== a.description ? (a.label.split('\n')[0] ?? '').trim() : '',
    model: a.model ?? '',
    effort: String(a.lastRequest?.effort ?? a.effort ?? ''),
    tokens: a.tokenCount || prev?.tokens || 0,
    cost: a.cost?.usd ?? prev?.cost,
    startedAt: a.startTime,
  }
  if (isOver(run)) run.endedAt = prev?.endedAt ?? at
  return run
}

// The engine drops a finished agent's record after a while; the panel keeps its row.
function merge(prev: readonly Run[], list: readonly AgentInfo[], at: number): Run[] {
  const live = new Map(list.map(a => [a.id, a]))
  const kept = prev.map((r): Run => {
    const a = live.get(r.id)
    if (a) return toRun(a, r, at)
    return isOver(r) ? r : { ...r, status: 'completed', endedAt: at }
  })
  const known = new Set(prev.map(r => r.id))
  return [...kept, ...list.filter(a => !known.has(a.id)).map(a => toRun(a, undefined, at))].slice(-KEEP)
}

async function loadLooks($: EngineInterface): Promise<void> {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home ? `${home}/.claude` : undefined)
  if (!dir) return
  let text: string
  try {
    text = await $.fs.read(`${dir}/agent-panel.json`)
  } catch {
    // No file: the built-in looks stand.
    await update($, looks, prev => (same(prev, {}) ? prev : {}))
    return
  }
  const parsed = parseLooks(text)
  if (parsed.problems.length > 0) $.ui.toast(`agent-panel.json: ${parsed.problems.slice(0, 3).join('; ')}`)
  const before = await read($, looks)
  if (!same(before, parsed.looks)) await update($, looks, () => parsed.looks)
}

async function loadSteps($: EngineInterface, id: string): Promise<void> {
  const rows = await $.session.messages({ agentId: id, last: 24 })
  if (!Array.isArray(rows)) return
  const lines = stepsOf(rows, STEPS)
  const before = await read($, steps)
  if (!same(before[id], lines)) await update($, steps, all => ({ ...all, [id]: lines }))
}

async function open($: EngineInterface): Promise<void> {
  await loadLooks($)
  await $.ui.open({ id: PANE, title: TITLE })
}

// Redrawn every tick or reload, so losing these costs nothing.
let moving: { id: string; look: Look }[] = []
let isShown = false
let isBusy = false
let frame = 0
let size: Size = 'small'
let status = ''
const failedTests = new Set<string>()

async function refresh($: EngineInterface): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    const at = await $.clock.now()
    const list = await $.agent.list()
    const before = await read($, runs)
    const after = merge(before, list, at)
    if (!same(before, after)) await update($, runs, () => after)

    const usage = await $.session.usage()
    const fresh: Stats = {
      startedAt: usage.startedAt,
      cost: usage.cost?.usd,
      limits: usage.rateLimits.map(l => ({ kind: l.kind, percent: l.percentUsed, resetsAt: l.resetsAt })),
    }
    if (!same(await read($, stats), fresh)) await update($, stats, () => fresh)

    const line = fresh.limits.map(l => fmtLimit(l, false)).join(' · ')
    if (line !== status) {
      status = line
      $.ui.status(line || undefined)
    }

    isShown = (await $.ui.panes()).some(p => p.id === PANE && p.isShown && p.isPlaced)
    const custom = await read($, looks)
    moving = after.filter(r => r.status === 'running').map(r => ({ id: r.id, look: lookOf(r.type, custom) }))
    if (!isShown) return

    // Seconds only matter while an agent runs; otherwise the clock moves once a minute.
    const last = await read($, now)
    if (after.some(isActive) || at - last >= 60_000) await update($, now, () => at)
    const { expanded } = await read($, view)
    for (const r of after) if (expanded.includes(r.id) && isActive(r)) await loadSteps($, r.id)
  } finally {
    isBusy = false
  }
}

function animate($: EngineInterface): void {
  if (!isShown || moving.length === 0) return
  frame += 1
  for (const { id, look } of moving) {
    // A drawing without that Raster (compact rows, scrolled away) answers { deny }, which is fine.
    void $.ui.blit({ requestId: PANE, key: `spin-${id}`, cells: spinCells(look, frame) })
    if (frame % 2 === 0) void $.ui.blit({ requestId: PANE, key: `doll-${id}`, cells: dollCells(look, frame % 4 === 0 ? 1 : 2, size) })
  }
}

export const register: Register = (on, options) => {
  size = options.dollSize === 'large' ? 'large' : 'small'
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'agent-panel',
      description: 'Show or hide the panel of subagents: dolls, status, context, cost and usage limits',
    })
    await loadLooks($)
    $.clock.every(TICK_MS, () => void refresh($))
    if (options.animate !== false) $.clock.every(FRAME_MS, () => animate($))
    return started
  })

  on('command.run', { command: 'agent-panel' }, async $ => {
    if ((await $.ui.panes()).some(p => p.id === PANE && p.isPlaced)) {
      await $.ui.close({ id: PANE })
      return { text: 'Agent panel closed.' }
    }
    await open($)
    await refresh($)
    return { text: 'Agent panel opened.' }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.deny === undefined && options.autoOpen !== false && !(await read($, autoOpened))) {
      await update($, autoOpened, () => true)
      void open($)
    }
    return started
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (!id) return next(e)
    const input = e as unknown as Record<string, unknown>
    const text = activityOf(e.tool, input, failedTests.has(id))
    await update($, activity, all => (all[id] === text ? all : { ...all, [id]: text }))
    const ran = await next(e)
    if (isTestRun(e.tool, input)) {
      if (ran.isError) failedTests.add(id)
      else failedTests.delete(id)
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const moved = await next(e)
    if (moved.deny === undefined) await update($, focused, () => e.element ?? '')
    return moved
  }).catch(($, e, next) => next(e))

  // The arrows walk the agents; PageUp and PageDown still scroll.
  on('ui.key', { component: 'Pane', requestId: PANE }, ($, e, next) => {
    if (e.action === 'pane:scrollDown' && e.key === 'down') return next({ ...e, action: 'abovePrompt:next' })
    if (e.action === 'pane:scrollUp' && e.key === 'up') return next({ ...e, action: 'abovePrompt:previous' })
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, runs)
    const s = await read($, stats)
    const doing = await read($, activity)
    const lines = await read($, steps)
    const custom = await read($, looks)
    const v = await read($, view)
    const ring = await read($, focused)
    const isInside = e.props.isFocused
    const at = Math.max(await read($, now), s.startedAt, ...list.map(r => r.startedAt))

    const current = list.filter(r => !isOver(r))
    const done = list.filter(isOver).reverse()
    const running = current.filter(isActive).length
    const first = current[0]?.id
    const width = e.props.bodyColumns
    const height = e.props.scroll.bodyRows
    const isWide = width >= 62
    const isCompact =
      options.density === 'compact' || width < 40 || (options.density !== 'full' && current.length * (ROWS[size] + 1) + 5 > height)

    const toggle = async (id: string): Promise<void> => {
      const { expanded } = await read($, view)
      const isOpening = !expanded.includes(id)
      await update($, view, (p: View) => ({ ...p, expanded: isOpening ? [...p.expanded, id] : p.expanded.filter(x => x !== id) }))
      if (isOpening) await loadSteps($, id)
    }
    const visit = async (id: string): Promise<void> => {
      const { deny } = await $.ui.view({ agentId: id })
      if (deny) $.ui.toast(`Cannot open this agent: ${deny}`)
    }

    const nameOf = (r: Run, look: Look) => (
      <Box flexDirection="row">
        {isInside && ring.endsWith(`-${r.id}`) && (
          <Box flexShrink={0}>
            <Text color={look.color} weight="bold">
              {'▶ '}
            </Text>
          </Box>
        )}
        <Box flexShrink={0}>
          <Button key={`toggle-${r.id}`} plain {...(r.id === first ? { autoFocus: true as const } : {})} onPress={() => toggle(r.id)}>
            <Text color={look.color} weight="bold">
              {r.type}
            </Text>
          </Button>
        </Box>
        {r.description !== '' && (
          <Text dimColor wrap="truncate-end">
            {` · ${r.description}`}
          </Text>
        )}
      </Box>
    )
    const factsOf = (r: Run) => [fmtTokens(r.tokens), fmtCost(r.cost)].filter(Boolean).join(' · ')
    const modelOf = (r: Run) => [r.model && fmtModel(r.model), r.effort].filter(Boolean).join(' · ')
    const doingOf = (r: Run) => r.summary || doing[r.id] || (isActive(r) ? 'Getting started' : '')
    const timeOf = (r: Run) => fmtTime((r.endedAt ?? at) - r.startedAt)

    const mark = (r: Run, look: Look) =>
      e.surface === 'terminal' && r.status === 'running' ? (
        (() => {
          const { Raster } = $.ui.resolve(e)
          return <Raster key={`spin-${r.id}`} columns={1} rows={1} cells={spinCells(look, 0)} />
        })()
      ) : (
        <Text color={r.status === 'completed' ? 'success' : isOver(r) ? 'error' : look.color}>
          {r.status === 'completed' ? '✓' : isOver(r) ? '✗' : '◌'}
        </Text>
      )
    const stateOf = (r: Run, look: Look) => (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          {mark(r, look)}
          <Text wrap="truncate-end">
            {STATUS_WORD[r.status]} · {timeOf(r)}
          </Text>
        </Box>
        <Text dimColor wrap="truncate-end">
          {doingOf(r)}
        </Text>
      </Box>
    )
    const detailOf = (r: Run) =>
      v.expanded.includes(r.id) && (
        <Box flexDirection="column" paddingLeft={2} marginTop={1}>
          {(lines[r.id] ?? []).length === 0 && <Text dimColor>No steps yet.</Text>}
          {(lines[r.id] ?? []).map(line => (
            <Text dimColor wrap="truncate-end">
              {line}
            </Text>
          ))}
          <Box flexDirection="column">
            <Button key={`open-${r.id}`} label="Open" variant="primary" onPress={() => visit(r.id)} />
            <Button key={`fold-${r.id}`} label="Close" onPress={() => toggle(r.id)} />
          </Box>
        </Box>
      )

    const small = (r: Run) => {
      const look = lookOf(r.type, custom)
      return (
        <Box flexDirection="column">
          {nameOf(r, look)}
          <Box flexDirection="row" gap={1} paddingLeft={2}>
            {mark(r, look)}
            <Text dimColor wrap="truncate-end">
              {[isOver(r) ? STATUS_WORD[r.status] : doingOf(r), factsOf(r), timeOf(r)].filter(Boolean).join(' · ')}
            </Text>
          </Box>
          {detailOf(r)}
        </Box>
      )
    }

    const full = (r: Run) => {
      const look = lookOf(r.type, custom)
      const doll =
        e.surface === 'terminal' &&
        (() => {
          const { Raster } = $.ui.resolve(e)
          return (
            <Box width={COLS[size]} flexShrink={0}>
              <Raster key={`doll-${r.id}`} columns={COLS[size]} rows={ROWS[size]} cells={dollCells(look, 0, size)} />
            </Box>
          )
        })()
      const info = (
        <Box flexDirection="column">
          {nameOf(r, look)}
          <Text dimColor wrap="truncate-end">
            {modelOf(r)}
          </Text>
          <Text wrap="truncate-end">{factsOf(r)}</Text>
          {!isWide && stateOf(r, look)}
        </Box>
      )
      const room = width - COLS[size] - 2
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" gap={2} alignItems="center">
            {doll}
            <Box width={isWide ? Math.floor(room * 0.52) : room} flexShrink={0}>
              {info}
            </Box>
            {isWide && (
              <Box flexDirection="row" flexGrow={1} flexShrink={1} gap={1}>
                <Box flexDirection="column" flexShrink={0}>
                  <Text dimColor>│</Text>
                  <Text dimColor>│</Text>
                </Box>
                {stateOf(r, look)}
              </Box>
            )}
          </Box>
          {detailOf(r)}
        </Box>
      )
    }

    const session = ['Session', fmtCost(s.cost), s.startedAt > 0 && fmtTime(at - s.startedAt), `${running} agent${running === 1 ? '' : 's'} running`]
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {isInside ? (
            <Text inverse weight="bold" wrap="truncate-end">
              {' AGENTS  ↑↓ select · Enter open/fold · Esc back '}
            </Text>
          ) : (
            <Text dimColor wrap="truncate-end">
              Ctrl+X Tab to focus
            </Text>
          )}
          {s.limits.length > 0 && (
            <Box flexDirection="row" flexWrap="wrap" columnGap={4}>
              {s.limits.map(l => (
                <Text color={l.percent >= 90 ? 'error' : l.percent >= 75 ? 'warning' : undefined}>{fmtLimit(l, true)}</Text>
              ))}
            </Box>
          )}
          <Text dimColor>{session.filter(Boolean).join(' · ')}</Text>
        </Box>
        {list.length === 0 && <Text dimColor>No agents yet. They appear here as they start.</Text>}
        {current.map(r => (isCompact ? small(r) : full(r)))}
        {done.length > 0 && (
          <Box flexDirection="column">
            <Button
              key="done"
              label={`${v.isDoneOpen ? '▾' : '▸'} Done (${done.length})`}
              plain
              dimColor
              onPress={() => update($, view, (p: View) => ({ ...p, isDoneOpen: !p.isDoneOpen }))}
            />
            {v.isDoneOpen && done.map(small)}
          </Box>
        )}
      </Box>
    )
  })
}
