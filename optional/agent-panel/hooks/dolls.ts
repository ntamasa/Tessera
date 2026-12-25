import type { Look } from '../types'

export type Size = 'small' | 'large'
// Terminal cells of half blocks, so twice as many pixel rows.
export const COLS: Record<Size, number> = { small: 12, large: 16 }
export const ROWS: Record<Size, number> = { small: 4, large: 6 }

type Op = readonly [x: number, y: number, w: number, h: number, color: string]

const PALETTE: Record<string, number> = {
  H: 0x8a5a2b, h: 0x5a3818, l: 0xd9a55a, T: 0xa8895a, t: 0x6f5735, U: 0x6a4bd8, u: 0x4a32a0, y: 0xffd84a, o: 0xff8a1f,
  g: 0xb9c0c9, D: 0x4d5470, w: 0xf6f4ee, c: 0x9fe3ff, r: 0xe23b3b, R: 0xa32424, b: 0x2f6fe0, G: 0x58e07a, p: 0xff5fb0, K: 0x16130f,
}

// B is the agent's color, S its shade. The four legs are ops 5 to 8.
const LARGE_BODY: readonly Op[] = [
  [2, 5, 10, 5, 'B'], [1, 7, 1, 1, 'B'], [12, 7, 1, 1, 'B'], [2, 9, 10, 1, 'S'],
  [3, 10, 1, 2, 'B'], [5, 10, 1, 2, 'B'], [8, 10, 1, 2, 'B'], [10, 10, 1, 2, 'B'],
  [4, 6, 1, 2, 'K'], [9, 6, 1, 2, 'K'],
]
const SMALL_BODY: readonly Op[] = [
  [1, 3, 8, 4, 'B'], [0, 5, 1, 1, 'B'], [9, 5, 1, 1, 'B'], [1, 6, 8, 1, 'S'],
  [1, 7, 1, 1, 'B'], [3, 7, 1, 1, 'B'], [6, 7, 1, 1, 'B'], [8, 7, 1, 1, 'B'],
  [3, 4, 1, 2, 'K'], [6, 4, 1, 2, 'K'],
]
const FIRST_LEG = 4

export const DOLLS: Record<string, readonly Op[]> = {
  cowboy: [[4, 1, 2, 1, 'H'], [8, 1, 2, 1, 'H'], [4, 2, 6, 1, 'H'], [4, 3, 6, 1, 'h'], [1, 4, 12, 1, 'H'], [0, 3, 1, 1, 'H'], [13, 3, 1, 1, 'H'], [13, 0, 2, 1, 'l'], [12, 1, 1, 1, 'l'], [15, 1, 1, 1, 'l'], [13, 2, 2, 1, 'l'], [15, 3, 1, 2, 'l'], [14, 5, 1, 2, 'l'], [13, 7, 1, 1, 'l']],
  coder: [[3, 2, 8, 1, 'D'], [2, 3, 2, 1, 'D'], [10, 3, 2, 1, 'D'], [1, 4, 1, 1, 'D'], [12, 4, 1, 1, 'D'], [1, 5, 1, 3, 'r'], [12, 5, 1, 3, 'r'], [3, 6, 3, 2, 'w'], [8, 6, 3, 2, 'w'], [6, 6, 2, 1, 'K'], [4, 6, 1, 2, 'K'], [9, 6, 1, 2, 'K'], [13, 5, 3, 3, 'D'], [13, 6, 2, 1, 'G'], [14, 7, 2, 1, 'c'], [12, 8, 4, 1, 'g']],
  writer: [[4, 2, 6, 1, 'T'], [3, 3, 8, 1, 'T'], [2, 4, 11, 1, 't'], [15, 0, 1, 2, 'w'], [14, 1, 1, 3, 'w'], [15, 2, 1, 1, 'c'], [13, 3, 1, 2, 'w'], [14, 4, 1, 1, 'c'], [13, 5, 1, 2, 'l'], [12, 7, 1, 1, 'K'], [0, 8, 3, 4, 'w'], [0, 9, 2, 1, 'g'], [0, 11, 2, 1, 'g']],
  wizard: [[8, 0, 2, 1, 'U'], [6, 1, 3, 1, 'U'], [5, 2, 5, 1, 'U'], [4, 3, 6, 1, 'U'], [1, 4, 12, 1, 'u'], [7, 2, 1, 1, 'y'], [5, 3, 1, 1, 'y'], [4, 8, 6, 1, 'w'], [5, 9, 4, 1, 'w'], [6, 10, 2, 1, 'w'], [14, 4, 1, 6, 'H'], [14, 1, 1, 3, 'y'], [13, 2, 3, 1, 'y']],
  detective: [[5, 1, 4, 1, 'T'], [3, 2, 8, 1, 'T'], [2, 3, 10, 1, 'T'], [4, 2, 1, 1, 't'], [8, 2, 1, 1, 't'], [6, 3, 1, 1, 't'], [10, 3, 1, 1, 't'], [1, 4, 11, 1, 't'], [13, 3, 2, 1, 'y'], [12, 4, 1, 2, 'y'], [15, 4, 1, 2, 'y'], [13, 6, 2, 1, 'y'], [13, 4, 2, 2, 'c'], [13, 7, 1, 2, 'h']],
  knight: [[6, 0, 4, 1, 'r'], [5, 1, 3, 1, 'r'], [3, 2, 8, 1, 'g'], [2, 3, 10, 2, 'g'], [2, 5, 1, 4, 'g'], [11, 5, 1, 4, 'g'], [6, 5, 2, 3, 'g'], [12, 6, 4, 3, 'b'], [13, 9, 2, 1, 'b'], [13, 7, 2, 1, 'y'], [12, 5, 4, 1, 'w']],
  scientist: [[1, 2, 2, 2, 'w'], [11, 2, 2, 2, 'w'], [2, 4, 3, 1, 'w'], [9, 4, 3, 1, 'w'], [6, 3, 2, 2, 'w'], [2, 6, 10, 1, 'D'], [3, 6, 3, 2, 'c'], [8, 6, 3, 2, 'c'], [4, 6, 1, 2, 'K'], [9, 6, 1, 2, 'K'], [2, 9, 10, 1, 'w'], [14, 4, 1, 2, 'w'], [13, 6, 3, 1, 'w'], [13, 7, 3, 2, 'G'], [15, 2, 1, 1, 'G'], [14, 0, 1, 1, 'G']],
  painter: [[7, 1, 1, 1, 'R'], [4, 2, 7, 1, 'r'], [2, 3, 10, 1, 'r'], [3, 4, 8, 1, 'R'], [14, 1, 1, 2, 'p'], [14, 3, 1, 1, 'g'], [14, 4, 1, 5, 'H'], [0, 8, 3, 3, 'l'], [0, 8, 1, 1, 'b'], [2, 9, 1, 1, 'y'], [0, 10, 1, 1, 'G']],
  builder: [[5, 1, 4, 1, 'y'], [3, 2, 8, 2, 'y'], [6, 0, 2, 4, 'o'], [1, 4, 12, 1, 'y'], [3, 8, 2, 2, 'o'], [9, 8, 2, 2, 'o'], [13, 2, 1, 2, 'g'], [15, 2, 1, 2, 'g'], [13, 4, 3, 1, 'g'], [14, 5, 1, 4, 'g']],
  pirate: [[4, 1, 6, 1, 'D'], [2, 2, 10, 1, 'D'], [1, 3, 12, 1, 'D'], [6, 1, 2, 1, 'w'], [5, 2, 1, 1, 'w'], [8, 2, 1, 1, 'w'], [1, 4, 12, 1, 'y'], [2, 5, 6, 1, 'K'], [8, 6, 3, 2, 'K'], [8, 5, 2, 1, 'K'], [14, 1, 1, 6, 'g'], [15, 1, 1, 3, 'g'], [13, 7, 3, 1, 'y'], [14, 8, 1, 1, 'H']],
}

const SMALL: Record<string, readonly Op[]> = {
  cowboy: [[2, 0, 2, 1, 'H'], [6, 0, 2, 1, 'H'], [2, 1, 6, 1, 'h'], [0, 2, 10, 1, 'H'], [10, 0, 1, 1, 'l'], [9, 1, 1, 1, 'l'], [11, 1, 1, 1, 'l'], [10, 2, 1, 1, 'l'], [11, 3, 1, 1, 'l'], [10, 4, 1, 1, 'l']],
  coder: [[2, 1, 6, 1, 'D'], [1, 2, 1, 1, 'D'], [8, 2, 1, 1, 'D'], [0, 3, 1, 2, 'r'], [9, 3, 1, 2, 'r'], [2, 4, 3, 2, 'w'], [5, 4, 3, 2, 'w'], [3, 4, 1, 2, 'K'], [6, 4, 1, 2, 'K'], [10, 4, 2, 2, 'D'], [10, 4, 1, 1, 'G'], [9, 6, 3, 1, 'g']],
  writer: [[2, 1, 6, 1, 'T'], [1, 2, 9, 1, 't'], [11, 0, 1, 2, 'w'], [10, 1, 1, 2, 'w'], [10, 3, 1, 1, 'c'], [10, 4, 1, 1, 'l'], [0, 5, 2, 3, 'w'], [0, 6, 1, 1, 'g']],
  wizard: [[5, 0, 2, 1, 'U'], [3, 1, 4, 1, 'U'], [4, 1, 1, 1, 'y'], [0, 2, 10, 1, 'u'], [3, 6, 4, 1, 'w'], [4, 7, 2, 1, 'w'], [11, 2, 1, 5, 'H'], [11, 0, 1, 2, 'y'], [10, 1, 1, 1, 'y']],
  detective: [[3, 0, 4, 1, 'T'], [2, 1, 6, 1, 'T'], [3, 1, 1, 1, 't'], [6, 1, 1, 1, 't'], [0, 2, 9, 1, 't'], [10, 2, 1, 1, 'y'], [9, 3, 1, 1, 'y'], [11, 3, 1, 1, 'y'], [10, 4, 1, 1, 'y'], [10, 3, 1, 1, 'c'], [10, 5, 1, 2, 'h']],
  knight: [[4, 0, 3, 1, 'r'], [2, 1, 6, 1, 'g'], [1, 2, 8, 1, 'g'], [1, 3, 1, 3, 'g'], [8, 3, 1, 3, 'g'], [4, 3, 2, 3, 'g'], [9, 4, 3, 2, 'b'], [10, 6, 1, 1, 'b'], [10, 4, 1, 1, 'y']],
  scientist: [[0, 1, 2, 2, 'w'], [8, 1, 2, 2, 'w'], [4, 1, 2, 2, 'w'], [2, 4, 3, 2, 'c'], [5, 4, 3, 2, 'c'], [3, 4, 1, 2, 'K'], [6, 4, 1, 2, 'K'], [1, 6, 8, 1, 'w'], [10, 3, 1, 2, 'w'], [10, 5, 1, 1, 'G'], [9, 6, 3, 1, 'G'], [11, 1, 1, 1, 'G']],
  painter: [[5, 0, 1, 1, 'R'], [2, 1, 7, 1, 'r'], [1, 2, 8, 1, 'R'], [11, 0, 1, 2, 'p'], [11, 2, 1, 1, 'g'], [11, 3, 1, 4, 'H'], [0, 5, 1, 1, 'b'], [0, 6, 1, 1, 'y'], [0, 7, 1, 1, 'G']],
  builder: [[3, 0, 4, 1, 'y'], [2, 1, 6, 1, 'y'], [4, 0, 2, 2, 'o'], [0, 2, 10, 1, 'y'], [2, 6, 1, 1, 'o'], [7, 6, 1, 1, 'o'], [9, 3, 1, 1, 'g'], [11, 3, 1, 1, 'g'], [9, 4, 3, 1, 'g'], [10, 5, 1, 2, 'g']],
  pirate: [[2, 0, 6, 1, 'D'], [1, 1, 8, 1, 'D'], [4, 1, 2, 1, 'w'], [0, 2, 10, 1, 'y'], [7, 3, 2, 1, 'K'], [5, 4, 3, 2, 'K'], [11, 0, 1, 5, 'g'], [10, 5, 2, 1, 'y']],
}

export const DEFAULT_LOOKS: Record<string, Look> = {
  implementer: { doll: 'coder', color: '#5fd068' },
  'ticket-writer': { doll: 'writer', color: '#e8e8e4' },
  'spec-writer': { doll: 'wizard', color: '#b48cff' },
  'reviewer-code': { doll: 'detective', color: '#ff5555' },
  'reviewer-security': { doll: 'knight', color: '#f2d34b' },
  'reviewer-tests': { doll: 'scientist', color: '#5fd068' },
  'reviewer-ui-ux': { doll: 'painter', color: '#7c8cff' },
  'reviewer-spec': { doll: 'pirate', color: '#c08a5a' },
  installer: { doll: 'builder', color: '#ff8a3d' },
  Explore: { doll: 'cowboy', color: '#3fd0e0' },
  Plan: { doll: 'detective', color: '#ff8a3d' },
}

const FALLBACK_COLORS = ['#ff7ac6', '#4da3ff', '#2fc4a0', '#f2d34b', '#ff8a3d', '#b48cff', '#3fd0e0', '#ff5555']
const HEX = /^#[0-9a-f]{6}$/i

const own = <T>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined)

// An unknown type always gets the same doll and color, picked from its name.
export function lookOf(type: string, custom: Record<string, Look>): Look {
  const short = type.split(':').at(-1) ?? type
  const known = own(custom, type) ?? own(custom, short) ?? own(DEFAULT_LOOKS, short)
  if (known) return known
  let hash = 0
  for (const ch of type) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  const dolls = Object.keys(DOLLS)
  return {
    doll: dolls[hash % dolls.length] ?? 'coder',
    color: FALLBACK_COLORS[(hash >>> 8) % FALLBACK_COLORS.length] ?? '#ff8a3d',
  }
}

// The person's file: { "<agent type>": { "doll": "...", "color": "#rrggbb" } }, either field alone too.
export function parseLooks(text: string): { looks: Record<string, Look>; problems: string[] } {
  const looks: Record<string, Look> = {}
  const problems: string[] = []
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { looks, problems: ['not valid JSON'] }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { looks, problems: ['not a JSON object'] }
  for (const [type, value] of Object.entries(data)) {
    const { doll, color } = (value ?? {}) as { doll?: unknown; color?: unknown }
    const base = lookOf(type, {})
    if (doll !== undefined && !(typeof doll === 'string' && Object.hasOwn(DOLLS, doll))) problems.push(`${type}: unknown doll`)
    if (color !== undefined && !(typeof color === 'string' && HEX.test(color))) problems.push(`${type}: color is not #rrggbb`)
    looks[type] = {
      doll: typeof doll === 'string' && Object.hasOwn(DOLLS, doll) ? doll : base.doll,
      color: typeof color === 'string' && HEX.test(color) ? color : base.color,
    }
  }
  return { looks, problems }
}

const DEFAULT = 0x01000000
const shade = (c: number): number =>
  (Math.round(((c >> 16) & 255) * 0.78) << 16) | (Math.round(((c >> 8) & 255) * 0.78) << 8) | Math.round((c & 255) * 0.78)

export const pack = (cells: readonly number[]): string => (new Uint8Array(Uint32Array.from(cells).buffer) as Uint8Array & { toBase64(): string }).toBase64()

// `step` 0 stands; 1 and 2 lift one pair of legs, so alternating them walks.
export function dollCells(look: Look, step: 0 | 1 | 2 = 0, size: Size = 'small'): string {
  const cols = COLS[size]
  const rows = ROWS[size]
  const px = new Array<number>(cols * rows * 2).fill(DEFAULT)
  const base = Number.parseInt(look.color.slice(1), 16)
  const paint = ([x, y, w, h, color]: Op): void => {
    const c = color === 'B' ? base : color === 'S' ? shade(base) : (PALETTE[color] ?? base)
    for (let j = y; j < Math.min(rows * 2, y + h); j++) for (let i = x; i < Math.min(cols, x + w); i++) px[j * cols + i] = c
  }
  ;(size === 'small' ? SMALL_BODY : LARGE_BODY).forEach((op, i) => {
    const leg = i - FIRST_LEG
    const isLifted = step !== 0 && leg >= 0 && leg < 4 && leg % 2 === step - 1
    paint(isLifted ? [op[0], op[1], op[2], op[3] - 1, op[4]] : op)
  })
  for (const op of own(size === 'small' ? SMALL : DOLLS, look.doll) ?? []) paint(op)

  const cells: number[] = []
  for (let row = 0; row < rows; row++) {
    for (let x = 0; x < cols; x++) {
      const top = px[row * 2 * cols + x] ?? DEFAULT
      const bottom = px[(row * 2 + 1) * cols + x] ?? DEFAULT
      if (top === DEFAULT && bottom === DEFAULT) cells.push(0x20, DEFAULT, DEFAULT)
      else if (top === DEFAULT) cells.push(0x2584, bottom, DEFAULT)
      else cells.push(0x2580, top, bottom)
    }
  }
  return pack(cells)
}

const SPIN = [0x280b, 0x2819, 0x2839, 0x2838, 0x283c, 0x2834, 0x2826, 0x2827, 0x2807, 0x280f]
export const spinCells = (look: Look, frame: number): string =>
  pack([SPIN[frame % SPIN.length] ?? 0x280b, Number.parseInt(look.color.slice(1), 16), DEFAULT])
