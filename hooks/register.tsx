import { atom, read, update } from 'claude-code'
import type { Register, SessionRateLimit, SessionContextUsage } from 'claude-code'

import type { Credit, Usage, Window } from '../types'

// Order adopted from cocombee/codex-usage-bar:
//   Weekly → 5-hour → Token speed → Context
// One open row, no container around any figure: the four readings sit side by
// side with a thin divider between them. A remaining-quota track, yellow at ≤20%
// left, red at ≤10% (the figure takes the same colour), missing values shown as
// "—" (never a fabricated zero), and staged shortening of labels as the row
// narrows so it always stays one row — on the terminal one line, not three.
// Colors are the chat box's own theme keys (promptBorder, inactive, subtle),
// so the bar follows the person's theme and light/dark mode like the prompt.

const usage = atom({ plugin: 'usage-bar', key: 'usage' } as const, null)
const speed = atom({ plugin: 'usage-bar', key: 'speed' } as const, null)
const tick = atom({ plugin: 'usage-bar', key: 'tick' } as const, 0)
// true on Max, false on other plans, null until the profile has been read.
// Max 5x ($100) counts as false: it has a 5-hour window, so it keeps Pro's row.
const plan = atom({ plugin: 'usage-bar', key: 'plan' } as const, null)
// Max 5x only: Weekly's countdown keeps its minutes under a day ("1h 29m", not "1h").
const weeklyMinutes = atom({ plugin: 'usage-bar', key: 'weeklyMinutes' } as const, false)

// ---- pure presentation rules (same policy as the original metrics.mjs) ----

export const clampPercent = (n: number) => Math.max(0, Math.min(100, n))
// What is left, from what is used rounded to a whole point the way the Claude
// app's own usage panel rounds it (Math.round): 1.5% used is "2% used" there and
// 98% left here, never 99%.
export const remainingPercent = (n: number | null | undefined) =>
  Number.isFinite(n) ? 100 - Math.round(clampPercent(n as number)) : null
export const percentText = (n: number | null | undefined) =>
  Number.isFinite(n) ? `${Math.round(n as number)}%` : '—'

// `withMinutes: false` stops the full form at hours ("15h", "2d 2h"): a week-long
// window counted to the minute only adds noise, so Weekly leaves them out.
export function resetText(resetsAtMs: number | null, now: number, compact = false, withMinutes = true) {
  if (resetsAtMs == null || !Number.isFinite(resetsAtMs)) return '—'
  const seconds = Math.ceil((resetsAtMs - now) / 1000)
  if (seconds <= 0) return 'Updating'
  const minutes = Math.ceil(seconds / 60)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (compact) return days ? `${days}d` : hours ? `${hours}h` : `${minutes}m`
  return days ? `${days}d ${hours}h` : hours ? (withMinutes ? `${hours}h ${mins}m` : `${hours}h`) : `${minutes}m`
}

// Credit's amount: what is left, rounded down so it never shows more than is
// there. With four digits or fewer counting the cents (under 100) it keeps them
// ($0.70, $37.60); from 100 it is whole units with thousands commas ($100,
// $1,250). $0 with none.
export function creditText(c: Credit) {
  const symbol = c.currency === 'USD' ? '$' : `${c.currency} `
  const left = Math.max(0, c.left)
  if (left > 0 && left < 100) return `${symbol}${(Math.floor(left * 100 + 1e-6) / 100).toFixed(2)}`
  return `${symbol}${String(Math.floor(left)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}
// What is left as a share of the limits, for the track; null with no limit.
export const creditRemaining = (c: Credit | null) =>
  c && c.limit != null && c.limit > 0 ? clampPercent((c.left / c.limit) * 100) : null

export type Tone = 'normal' | 'warning' | 'low'
export function quotaTone(remaining: number | null): Tone {
  return remaining == null ? 'normal' : remaining <= 10 ? 'low' : remaining <= 20 ? 'warning' : 'normal'
}
// Context counts up, so its warning mirrors the quotas': 80% used is 20% left.
export function contextTone(used: number | null): Tone {
  return quotaTone(used == null ? null : 100 - Math.round(clampPercent(used)))
}

function pickWindow(limits: readonly SessionRateLimit[], kind: string): Window | null {
  const w = limits.find(l => l.kind === kind)
  return w && Number.isFinite(w.percentUsed) ? { percentUsed: w.percentUsed, resetsAt: w.resetsAt } : null
}

// A reading's credit entry: the usage panel's extra usage (kind `credit`, with
// its amounts), else a gateway's `spend_limit` from the headers (a percentage).
// The credit entry's kind. Renamed with its shape, so an entry older chats save
// in an earlier shape neither shows nor overwrites this one.
const CREDIT = 'credit_all'
type CreditLimit = SessionRateLimit & { left?: number; limit?: number | null; currency?: string }
const finite = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : null)
function pickCredit(limits: readonly SessionRateLimit[]): Credit | null {
  const c = limits.find(l => l.kind === CREDIT) as CreditLimit | undefined
  // An entry saved by an earlier version, in another shape, waits for a new read.
  if (!c || finite(c.left) == null) return null
  return { left: c.left as number, limit: finite(c.limit), currency: c.currency ?? 'USD' }
}

// Context fill as /context counts it: the tokens over the compaction window
// (`limit`, a custom autoCompactWindow such as 300k) when one is known, not over
// the model's whole window. The engine's own `percent` is over the model's
// window, so a 1M model compacting at 300k read 17% when it was 57% full.
export function contextPercent(context: SessionContextUsage | undefined, limit?: number | null): number | null {
  const tokens = context?.tokens
  if (Number.isFinite(tokens) && limit != null && limit > 0) return Math.round(((tokens as number) / limit) * 100)
  return Number.isFinite(context?.percent) ? (context!.percent as number) : null
}

export function toUsage(limits: readonly SessionRateLimit[], context: SessionContextUsage, limit?: number | null): Usage {
  return {
    fiveHour: pickWindow(limits, 'five_hour'),
    weekly: pickWindow(limits, 'seven_day'),
    credit: pickCredit(limits),
    context: contextPercent(context, limit),
  }
}

// Remaining %, or null once the window's reset time has passed (stale reading).
function windowState(w: Window | null, now: number) {
  const resetsAt = w?.resetsAt ? Date.parse(w.resetsAt) : null
  const expired = resetsAt != null && Number.isFinite(resetsAt) && resetsAt <= now
  const remaining = !w || expired ? null : remainingPercent(w.percentUsed)
  return { remaining, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null }
}

// Track: 3px, fully rounded; the text colour (yellow or red by tone) over the
// text colour at 10%.
export const TRACK_HEIGHT = 3
// The least cells a track takes for a size to count as fitting; it then grows
// into whatever the row has spare.
const TRACK_BASE = 2
// Drawings cannot name theme keys, so the tones are spelled out for them.
const TONE_HEX: Record<Tone, string | null> = { normal: null, warning: '#e3b341', low: '#e54d4d' }

// A desktop cell in points, and the share of a cell one character of the
// desktop's proportional text takes ("Ctx" measures 18pt, "8%" 16pt).
const CELL = 7.75
export const DESKTOP_TEXT = 0.85

// Cells either side of a divider: one terminal character, two desktop cells.
export const DIVIDER_GAP = { terminal: 1, desktop: 2 } as const
// Desktop divider: a 1px hairline in the text colour at 18%. The terminal draws
// │ in the prompt border's colour.
export const DIVIDER_HEIGHT = 12
export const DIVIDER_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="${DIVIDER_HEIGHT}" viewBox="0 0 1 ${DIVIDER_HEIGHT}">` +
  `<style>.d{fill:#0b0b0b;opacity:.18}@media(prefers-color-scheme:dark){.d{fill:#eeeeee}}</style>` +
  `<rect class="d" width="1" height="${DIVIDER_HEIGHT}"/></svg>`

// Desktop edge spacers, so the first and last reading sit one divider gap from
// the band's edge. The band leaves 7pt itself; margins come only in whole cells,
// hence a blank drawing for the rest (with a clear rect: an empty one is dropped).
const BAND_SIDE = 7
export const SIDE_INSET = DIVIDER_GAP.desktop * CELL - BAND_SIDE
export const SIDE_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SIDE_INSET}" height="${TRACK_HEIGHT}" viewBox="0 0 ${SIDE_INSET} ${TRACK_HEIGHT}">` +
  `<rect width="${SIDE_INSET}" height="${TRACK_HEIGHT}" fill="#000" fill-opacity="0"/></svg>`
export const SIDE_CELLS = Math.ceil((2 * SIDE_INSET) / CELL)

export const FIGURE_SPACE = '\u2007'
// Desktop bolt, drawn rather than typed: the ⚡ emoji's side bearings set its ink
// 1.5pt further in than any other reading's text. Sized to the emoji (8 × 11pt).
export const BOLT_WIDTH = 8
export const BOLT_HEIGHT = 11
export const BOLT_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" width="${BOLT_WIDTH}" height="${BOLT_HEIGHT}" viewBox="0 0 8 11">` +
  `<path fill="#e9a23b" d="M5.2 0 0 6.3h3.3L2.7 11 8 4.6H4.6z"/></svg>`

// Sized by percentages, not a viewBox, so it stretches while its ends stay round.
export function trackSvg(remaining: number | null, tone: Tone) {
  const r = TRACK_HEIGHT / 2
  const pct = remaining == null ? 0 : Math.round(clampPercent(remaining) * 10) / 10
  const fill = TONE_HEX[tone] ? `fill:${TONE_HEX[tone]}` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="${TRACK_HEIGHT}">` +
    `<style>.b{fill:#0b0b0b;opacity:.1}.f{fill:#0b0b0b;${fill}}@media(prefers-color-scheme:dark){.b{fill:#eeeeee}.f{fill:#eeeeee;${fill}}}</style>` +
    `<clipPath id="c"><rect width="100%" height="${TRACK_HEIGHT}" rx="${r}"/></clipPath>` +
    `<g clip-path="url(#c)"><rect class="b" width="100%" height="${TRACK_HEIGHT}"/>` +
    (pct > 0 ? `<rect class="f" width="${pct}%" height="${TRACK_HEIGHT}"/>` : '') + `</g></svg>`
}

// Ring, drawn in place of a track from size M down on the desktop: 13px across,
// a 2px line filled clockwise from the top with what is left, toned as the track.
export const RING_SIZE = 13
export const RING_STROKE = 2
const RING_CELLS = RING_SIZE / CELL
export function ringSvg(remaining: number | null, tone: Tone) {
  const c = RING_SIZE / 2
  const r = (RING_SIZE - RING_STROKE) / 2
  const length = Math.round(2 * Math.PI * r * 100) / 100
  const arc = Math.round(((remaining == null ? 0 : clampPercent(remaining)) / 100) * length * 100) / 100
  const stroke = TONE_HEX[tone] ? `stroke:${TONE_HEX[tone]}` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}">` +
    `<style>.b{stroke:#0b0b0b;opacity:.1}.f{stroke:#0b0b0b;${stroke}}@media(prefers-color-scheme:dark){.b{stroke:#eeeeee}.f{stroke:#eeeeee;${stroke}}}</style>` +
    `<circle class="b" cx="${c}" cy="${c}" r="${r}" fill="none" stroke-width="${RING_STROKE}"/>` +
    (arc > 0 ? `<circle class="f" cx="${c}" cy="${c}" r="${r}" fill="none" stroke-width="${RING_STROKE}" stroke-linecap="round" stroke-dasharray="${arc} ${length}" transform="rotate(-90 ${c} ${c})"/>` : '') +
    `</svg>`
}

// ---- sizes ----

type Size = {
  name: string
  from: number // breakpoint in bar columns; 0 = wherever it fits
  labels: 'full' | 'short' | null
  meter: 'bar' | 'ring'
  countdown: 'full' | 'short' | null
  speed: 'token/s' | 'tok/s' | 't/s' | null
  context: 'Context' | 'Ctx' | null
}

// Widest first. A size is used from its breakpoint until a wider one takes over,
// and only where its content fits; otherwise the next one down is tried. The
// breakpoints were designed as desktop band widths and converted with
// floor((pt - 14) / CELL) - SIDE_CELLS: 642pt, 543pt, 459pt and 410pt. Wk / 5h
// outlast Context, as an unlabelled figure is the harder thing to read.
const SIZES: readonly Size[] = [
  { name: 'XXL', from: 78, labels: 'full', meter: 'bar', countdown: 'full', speed: 'token/s', context: 'Context' },
  { name: 'XL', from: 65, labels: 'short', meter: 'bar', countdown: 'full', speed: 'tok/s', context: 'Ctx' },
  { name: 'L', from: 54, labels: 'short', meter: 'bar', countdown: 'short', speed: 'tok/s', context: 'Ctx' },
  { name: 'M', from: 48, labels: 'short', meter: 'ring', countdown: null, speed: 't/s', context: 'Ctx' },
  { name: 'S', from: 0, labels: 'short', meter: 'ring', countdown: null, speed: null, context: 'Ctx' },
  { name: 'XS', from: 0, labels: 'short', meter: 'ring', countdown: null, speed: null, context: null },
  { name: 'XXS', from: 0, labels: null, meter: 'ring', countdown: null, speed: null, context: null },
]
export const LEVELS = SIZES.length

export type Layout = {
  name: string
  minColumns: number
  quotaLabels: boolean
  shortLabels: boolean
  ring: boolean // desktop only; the terminal draws tracks at every size
  reset: boolean
  compactReset: boolean
  speed: boolean
  speedUnit: string
  context: boolean
  contextLabel: string
}

export function layoutFor(level: number): Layout {
  const s = SIZES[Math.max(0, Math.min(LEVELS - 1, level))]!
  return {
    name: s.name,
    minColumns: s.from,
    quotaLabels: s.labels !== null,
    shortLabels: s.labels === 'short',
    ring: s.meter === 'ring',
    reset: s.countdown !== null,
    compactReset: s.countdown === 'short',
    speed: s.speed !== null,
    speedUnit: s.speed ?? '',
    context: s.context !== null,
    contextLabel: s.context ?? '',
  }
}

// `secondLabel` / `lastLabel`: [full, short] for slot 2 and the last slot when they
// are not 5-hour and Context (on Max: Context in slot 2, Credit last).
type Texts = { weekly: string[]; five: string[]; speed: string; context: string; secondLabel?: [string, string]; lastLabel?: [string, string] }

// The row's width at a layout, in cells, with tracks at their base: what the
// drawing below lays out. Readings carry no chrome; a divider is counted as a
// whole cell (the desktop's 1px hairline included) plus DIVIDER_GAP each side.
export function rowWidth(L: Layout, t: Texts, isTerminal: boolean) {
  const divider = 1 + 2 * DIVIDER_GAP[isTerminal ? 'terminal' : 'desktop']
  const gap = 1 // never 0: a terminal would run the texts together
  const k = isTerminal ? 1 : DESKTOP_TEXT
  const textWidth = (parts: string[]) => {
    const shown = parts.filter(Boolean)
    return Math.ceil(k * shown.reduce((sum, x) => sum + x.length, 0)) + gap * Math.max(0, shown.length - 1)
  }
  // label · meter · figure · countdown, a gap between each
  const quota = (label: string, value: string, reset: string) => {
    const meter = L.ring && !isTerminal ? RING_CELLS : TRACK_BASE
    return textWidth([label, value, L.reset ? reset : '']) + meter + gap
  }
  const vw = Math.max((t.weekly[0] ?? '—').length, (t.five[0] ?? '—').length)
  const rw = Math.max((t.weekly[1] ?? '').length, (t.five[1] ?? '').length)
  const wk = quota(!L.quotaLabels ? '' : L.shortLabels ? 'Wk' : 'Weekly', (t.weekly[0] ?? '—').padStart(vw), (t.weekly[1] ?? '').padEnd(rw))
  const [secondFull, secondShort] = t.secondLabel ?? ['5-hour', '5h']
  const fh = quota(!L.quotaLabels ? '' : L.shortLabels ? secondShort : secondFull, (t.five[0] ?? '—').padStart(vw), (t.five[1] ?? '').padEnd(rw))
  const sp = L.speed ? textWidth(['⚡', t.speed, L.speedUnit]) : 0
  const lastLabel = t.lastLabel ? (L.contextLabel === 'Context' ? t.lastLabel[0] : t.lastLabel[1]) : L.contextLabel
  const cx = L.context ? textWidth([lastLabel, t.context]) : 0
  const readings = 2 + (L.speed ? 1 : 0) + (L.context ? 1 : 0)
  return wk + fh + sp + cx + divider * (readings - 1)
}

// The widest size whose breakpoint the row has reached and whose content fits.
export function fitLevel(columns: number, isTerminal: boolean, t: Texts) {
  for (let level = 0; level < LEVELS; level++) {
    const L = layoutFor(level)
    if (columns < L.minColumns) continue
    const texts = {
      weekly: [t.weekly[0] ?? '—', L.compactReset ? t.weekly[2] ?? '' : t.weekly[1] ?? ''],
      five: [t.five[0] ?? '—', L.compactReset ? t.five[2] ?? '' : t.five[1] ?? ''],
      speed: t.speed, context: t.context, secondLabel: t.secondLabel, lastLabel: t.lastLabel,
    }
    if (rowWidth(L, texts, isTerminal) <= columns) return level
  }
  return LEVELS - 1
}

// The last 5-hour and weekly reading any session saw, with when it was taken,
// kept in the plugin's own store: one JSON file every chat shares (see
// session.start below). The older key held the limits alone, with no time.
const LATEST_LIMITS = 'latestRateLimits'
const LAST_LIMITS = 'lastRateLimits'
// `live`: read from the usage panel's endpoint, not from a reply's headers.
type Reading = { at: number; limits: readonly SessionRateLimit[]; live?: boolean }
// How often a chat looks for a newer reading from another chat.
export const SYNC_EVERY = 5_000

// A crash while the store file is being written can leave it as a run of null
// bytes (seen on Windows after an unclean reboot). The engine then refuses every
// $.store call on it, get and set alike, so the saved reading never came back and
// every new chat sat at "—" until its first reply. Its error names the file; a
// store that is not JSON holds nothing worth keeping, so it is reset to an empty one.
const MALFORMED_STORE = /store file (.+?) is malformed \(/
export async function repairStore($: any, err: unknown) {
  const path = MALFORMED_STORE.exec(String((err as any)?.message ?? err))?.[1]
  if (!path) return false
  try { await $.fs.write(path, '{}\n'); return true } catch { return false }
}

async function savedReading($: any): Promise<Reading> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const v: any = await $.store.get(LATEST_LIMITS)
      if (v && Array.isArray(v.limits) && Number.isFinite(v.at)) return { at: v.at, limits: v.limits, live: v.live === true }
      const old = await $.store.get(LAST_LIMITS)
      return { at: 0, limits: Array.isArray(old) ? (old as SessionRateLimit[]) : [] }
    } catch (err) {
      if (attempt > 0 || !(await repairStore($, err))) break
    }
  }
  return { at: 0, limits: [] }
}

// A reading not kept is only a slower start next time; a store found broken is
// repaired and the reading written once more.
async function saveReading($: any, reading: Reading) {
  try { await $.store.set(LATEST_LIMITS, reading) } catch (err) {
    if (await repairStore($, err)) { try { await $.store.set(LATEST_LIMITS, reading) } catch { /* see above */ } }
  }
}
const sameLimits = (a: readonly SessionRateLimit[], b: readonly SessionRateLimit[]) =>
  JSON.stringify(a.map(l => [l.kind, l.percentUsed, l.resetsAt])) === JSON.stringify(b.map(l => [l.kind, l.percentUsed, l.resetsAt]))

// What a chat shows, held in a box its hooks share.
// `limit` is the compaction window Context is measured against (compactWindow).
type Shown = { current: Reading; drawn?: readonly SessionRateLimit[]; limit?: number | null
  // The saved plan this chat last applied, and when the account last changed plan.
  planAt?: number; planChangedAt?: number }

// Draws `limits`, keeping Context as it is; a no-op when that is what is on
// screen already.
async function draw($: any, box: Shown, limits: readonly SessionRateLimit[], context?: SessionContextUsage) {
  if (context === undefined && box.drawn && sameLimits(limits, box.drawn)) return
  box.drawn = limits
  await update($, usage, (u: any) => {
    const next = toUsage(limits, context ?? ({ window: 0 } as SessionContextUsage), box.limit)
    return context === undefined ? { ...next, context: u?.context ?? null } : next
  })
}

// Two readings of one window: the same kind with reset times within a quarter
// hour (a reply's headers give the time to the minute, the usage panel's to
// the millisecond).
const sameWindow = (a: SessionRateLimit, b: SessionRateLimit) => {
  const ta = Date.parse(a.resetsAt ?? ''), tb = Date.parse(b.resetsAt ?? '')
  return a.kind === b.kind && Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(ta - tb) < 15 * 60_000
}

// A reply's headers carry usage as it stood when the request was let in, in
// whole points, so they run up to a point under the app's own panel. Within one
// window usage only grows: a header reading never pulls a figure back below the
// higher one already held. A new window (a later reset time) is taken as it is.
// Credit comes only from the panel as this version reads it, so a reading
// without one (a reply's headers, or a chat still on an older version) keeps the
// one held.
export function keepCredit(held: readonly SessionRateLimit[], incoming: readonly SessionRateLimit[]) {
  const credit = held.find(h => h.kind === CREDIT)
  return credit && !incoming.some(l => l.kind === CREDIT) ? [...incoming, credit] : incoming
}
export function foldLimits(held: readonly SessionRateLimit[], incoming: readonly SessionRateLimit[]) {
  return keepCredit(held, incoming.map(l => {
    const prev = held.find(h => sameWindow(h, l))
    return prev && prev.percentUsed > l.percentUsed ? { ...l, percentUsed: prev.percentUsed } : l
  }))
}

// What a reply's headers are folded into. Usage never falls within a window on
// one plan, but a new plan has new limits: 80% of Max 5x is far less of 20x. A
// figure read before the plan changed is no floor for one read after it.
const foldInto = (box: Shown, incoming: readonly SessionRateLimit[]) =>
  box.current.at < (box.planChangedAt ?? 0) ? keepCredit(box.current.limits, incoming) : foldLimits(box.current.limits, incoming)

// Shows `limits` (keeping Context as it is) and, for a reading of this chat's
// own, saves it for the others. A live reading (the usage panel's own figure)
// replaces what is held; any other is folded into it.
async function adopt($: any, box: Shown, limits: readonly SessionRateLimit[], at: number, save: boolean, live = false) {
  if (!limits.length) return
  limits = live ? keepCredit(box.current.limits, limits) : foldInto(box, limits)
  box.current = { at, limits, live }
  await draw($, box, limits)
  if (save) await saveReading($, { at, limits, live })
}

// The window /context measures against: the model's limit, or a smaller
// compaction window set by settings (modelSettings.<model>.autoCompactWindow),
// CLAUDE_CODE_AUTO_COMPACT_WINDOW, the account or an experiment. Only the
// breakdown carries it; a `summary` one is estimated locally and sends nothing.
// Read again at each measurement, so a /model or settings change follows.
async function compactWindow($: any, box: Shown) {
  try {
    const b = (await $.session.usage({ breakdown: 'summary' })).context?.breakdown
    if (Number.isFinite(b?.rawMaxTokens) && b.rawMaxTokens > 0) box.limit = b.rawMaxTokens
  } catch { /* keep the window last read; none yet means the model's own */ }
}

// A reading of this chat's own: shown, and shared with the other chats.
async function ownReading($: any, box: Shown) {
  try {
    const u = await $.session.usage()
    if (u.rateLimits.length) await adopt($, box, u.rateLimits, await $.clock.now(), true)
  } catch { /* the next reading lands it */ }
}

// ---- the live reading: the figure the Claude app's usage panel shows ----
// The account's usage, read from the same endpoint the app's panel and /usage
// read, with the session's own credential (the engine holds it; the mod sees
// only a handle). Unlike the headers it counts every chat and claude.ai, the
// reply just finished included, and is read on a clock, not only per reply.
export const LIVE_URL = 'https://api.anthropic.com/api/oauth/usage'
export const LIVE_EVERY = 60_000
// After a refused or failed read, the next waits this long.
export const LIVE_BACKOFF = 5 * 60_000
// When any chat last read it, shared so several open chats read it once a minute
// between them; the others take the reading from the store on their sync tick.
// Versioned: chats on a version before credit read the panel without it, and
// must not hold back a chat that reads it whole.
const LIVE_AT = 'liveReadAtV3'
const LIVE_ANSWER = 'liveAnswer'

// Credit, from every source the usage panel lists, added up:
// - dollar windows (promo credit, `wattle_ember`; Claude Code and Cowork credit,
//   `cinder_cove`; any other with `*_dollars`), until they end;
// - bought credit: the newer `spend` object (amounts as { amount_minor, currency,
//   exponent }), else the older `extra_usage` (minor units, `decimal_places`).
// None at all is a balance of $0, never a blank.
function money(m: any): { major: number; currency?: string } | null {
  if (finite(m) != null) return { major: m / 100 }
  return m && finite(m.amount_minor) != null
    ? { major: m.amount_minor / 10 ** (finite(m.exponent) ?? 2), currency: typeof m.currency === 'string' ? m.currency : undefined }
    : null
}
export type Part = { left: number; limit: number | null; currency: string }
function dollarWindows(body: any, now: number): Part[] {
  const parts: Part[] = []
  for (const w of Object.values(body ?? {}) as any[]) {
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue
    const limit = finite(w.limit_dollars), used = finite(w.used_dollars), remaining = finite(w.remaining_dollars)
    if (remaining == null && limit == null) continue
    const ends = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN
    if (Number.isFinite(ends) && ends <= now) continue
    parts.push({ left: remaining ?? Math.max(0, (limit as number) - (used ?? 0)), limit, currency: 'USD' })
  }
  return parts
}
function boughtCredit(body: any): Part | null {
  const sp = body?.spend
  if (sp && typeof sp === 'object') {
    const used = money(sp.used), limit = money(sp.limit) ?? money(sp.cap), balance = money(sp.balance)
    const currency = (balance?.currency ?? limit?.currency ?? used?.currency ?? 'USD').toUpperCase()
    if (balance) return { left: balance.major, limit: limit?.major ?? null, currency }
    if (limit) return { left: Math.max(0, limit.major - (used?.major ?? 0)), limit: limit.major, currency }
    return null
  }
  const x = body?.extra_usage
  if (x?.is_enabled === true && finite(x.monthly_limit) != null) {
    const unit = 10 ** (finite(x.decimal_places) ?? 2)
    const limit = (x.monthly_limit as number) / unit
    return { left: Math.max(0, limit - (finite(x.used_credits) ?? 0) / unit), limit, currency: typeof x.currency === 'string' ? x.currency.toUpperCase() : 'USD' }
  }
  return null
}
export function parseCredit(body: any, now = Date.now(), extra: readonly Part[] = []): CreditLimit | null {
  if (!body || typeof body !== 'object') return null
  const parts = [...dollarWindows(body, now), boughtCredit(body), ...extra].filter((p): p is Part => p != null)
  const currency = parts[0]?.currency ?? 'USD'
  const same = parts.filter(p => p.currency === currency)
  return {
    kind: CREDIT,
    percentUsed: null as unknown as number,
    left: Math.round(same.reduce((sum, p) => sum + p.left, 0) * 100) / 100,
    limit: same.length && same.every(p => p.limit != null) ? same.reduce((sum, p) => sum + (p.limit as number), 0) : null,
    currency,
  }
}

export function parseLive(text: string, now = Date.now(), extra: readonly Part[] = []): SessionRateLimit[] {
  const body = JSON.parse(text)
  const out: SessionRateLimit[] = []
  for (const [key, kind] of [['five_hour', 'five_hour'], ['seven_day', 'seven_day']] as const) {
    const w = body?.[key]
    // `utilization` is 0–100, or null for a window with no reading: never 0%.
    const used = w?.utilization
    if (typeof used === 'number' && Number.isFinite(used)) {
      const resetsAt = typeof w.resets_at === 'string' && Number.isFinite(Date.parse(w.resets_at)) ? new Date(w.resets_at).toISOString() : undefined
      out.push({ kind, percentUsed: Math.round(used * 10) / 10, ...(resetsAt ? { resetsAt } : {}) })
    }
  }
  const credit = parseCredit(body, now, extra)
  if (credit) out.push(credit)
  return out
}

type Live = { busy: boolean; waitUntil: number }

// Whether two panel readings in a row look like two plans: the 5-hour window came
// or went, or a figure fell within its window, which use alone never does. Only a
// hint to read the plan at once; an early reset costs one extra read.
export function plansDiffer(before: readonly SessionRateLimit[], after: readonly SessionRateLimit[]) {
  if (!before.length || !after.length) return false
  const hasFive = (l: readonly SessionRateLimit[]) => l.some(x => x.kind === 'five_hour')
  return hasFive(before) !== hasFive(after)
    || after.some(a => a.kind !== CREDIT && before.some(b => sameWindow(a, b) && b.percentUsed - a.percentUsed >= 1))
}

// Reads it unless any chat did within `gap`. True when it hints at a new plan.
async function liveReading($: any, box: Shown, live: Live, gap = LIVE_EVERY - 5_000): Promise<boolean> {
  if (live.busy) return false
  const now = await $.clock.now()
  if (now < live.waitUntil) return false
  live.busy = true
  try {
    let last = 0
    try { last = Number(await $.store.get(LIVE_AT)) || 0 } catch { /* read anyway */ }
    if (now - last < gap) return false
    const auth = await $.session.authorize()
    if (!auth?.handle) { live.waitUntil = now + LIVE_BACKOFF; return false }
    try { await $.store.set(LIVE_AT, now) } catch { /* only costs a second read */ }
    const res = await $.http.fetch(LIVE_URL, {
      auth: auth.handle,
      headers: { 'anthropic-beta': 'oauth-2025-04-20', 'content-type': 'application/json' },
    })
    const prepaid = res.ok ? await prepaidReading($, auth.handle, now) : null
    const limits = res.ok ? parseLive(res.text, now, prepaid ? [prepaid] : []) : []
    let before: readonly SessionRateLimit[] = []
    try { before = ((await $.store.get(LIVE_ANSWER)) as any)?.parsed ?? [] } catch { /* nothing to compare with */ }
    // The panel's last answer, as read: its status and the parts the bar uses,
    // kept beside the readings so a figure that looks wrong can be traced.
    try {
      const body = res.ok ? JSON.parse(res.text) : null
      await $.store.set(LIVE_ANSWER, { at: now, status: res.status, parsed: limits,
        body: body && Object.fromEntries(Object.entries(body).filter(([k, v]) => v != null && k !== 'seven_day_breakdown')) })
    } catch { /* only the trace is lost */ }
    if (!limits.length) { live.waitUntil = now + LIVE_BACKOFF; return false }
    await adopt($, box, limits, await $.clock.now(), true, true)
    return plansDiffer(before, limits)
  } catch (err) {
    live.waitUntil = now + LIVE_BACKOFF // the headers' reading stands meanwhile
    try { await $.store.set(LIVE_ANSWER, { at: now, error: String((err as any)?.message ?? err).slice(0, 200) }) } catch { /* see above */ }
    return false
  } finally {
    live.busy = false
  }
}

// ---- the plan: Max uses extra-usage credit where other plans have a 5-hour window ----
// Read from the account profile the app itself reads, with the same handle, and
// shared through the store. People change plan while chats are open, so it is
// read again every few minutes (by one chat for all), and at once when the usage
// figures look like another plan's; every chat takes it up on its sync tick.
export const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'
export const PLAN_EVERY = 5 * 60_000
const PLAN = 'plan'
// When any chat last asked for it, so several open chats don't ask together.
const PLAN_ASKED = 'planAskedAt'
// `tier` is the plan as the server names it; `changedAt`, when a read first found
// it different from the one before.
type Plan = { max: boolean; org: string | null; at: number; max5x?: boolean; tier?: string; changedAt?: number }

// Max 5x ($100): its rate-limit tier is default_claude_max_5x. Unlike the bigger
// Max it reports a 5-hour window, so it keeps Pro's row: Weekly → 5-hour →
// Token speed → Context, with no Credit.
export const isMax5x = (tier: unknown) => typeof tier === 'string' && /max_5x/.test(tier)

// Whether the plan is Max, and the organization the prepaid balance is kept under.
export function parseProfile(text: string): { max: boolean; org: string | null; max5x?: boolean } | null {
  const body = JSON.parse(text)
  const type = body?.organization?.organization_type
  const org = typeof body?.organization?.uuid === 'string' ? body.organization.uuid : null
  if (body?.account?.has_claude_max === true || type === 'claude_max') {
    return isMax5x(body?.organization?.rate_limit_tier) ? { max: true, org, max5x: true } : { max: true, org }
  }
  if (typeof body?.account?.has_claude_max === 'boolean' || typeof type === 'string') return { max: false, org }
  return null
}

// Prepaid credit, bought ahead: kept apart from the usage reply, under the
// organization. Read at most every few minutes, shared through the store; none
// (or a plan without it) is remembered as none for as long.
export const PREPAID_EVERY = 5 * 60_000
const PREPAID = 'prepaid'
export const prepaidUrl = (org: string) => `https://api.anthropic.com/api/oauth/organizations/${org}/prepaid/credits`
async function prepaidReading($: any, handle: string, now: number): Promise<Part | null> {
  try {
    const held: any = await $.store.get(PREPAID)
    if (held && now - held.at < PREPAID_EVERY) return held.part ?? null
  } catch { /* read it anew */ }
  let part: Part | null = null
  try {
    const org = ((await $.store.get(PLAN)) as any)?.org
    if (typeof org !== 'string') return null
    const res = await $.http.fetch(prepaidUrl(org), { auth: handle, headers: { 'content-type': 'application/json' } })
    const body = res.ok ? JSON.parse(res.text) : null
    // `amount` in cents; it counts as its own limit, so an untouched balance
    // draws a full track.
    if (typeof body?.amount === 'number' && Number.isFinite(body.amount)) {
      const left = body.amount / 100
      part = { left, limit: left, currency: typeof body.currency === 'string' ? body.currency.toUpperCase() : 'USD' }
    }
  } catch { /* none this time */ }
  try { await $.store.set(PREPAID, { at: now, part }) } catch { /* read again next time */ }
  return part
}

const planTier = (text: string) => {
  const o = JSON.parse(text)?.organization
  return `${o?.organization_type ?? ''}/${o?.rate_limit_tier ?? ''}`
}

async function savedPlan($: any): Promise<Plan | null> {
  try {
    const held: any = await $.store.get(PLAN)
    return held && typeof held.max === 'boolean' && 'org' in held && Number.isFinite(held.at) ? held : null
  } catch { return null }
}

// Draws the row of `p`; a no-op when this chat shows it already.
async function applyPlan($: any, box: Shown, p: Plan | null) {
  if (!p || p.at === box.planAt) return
  box.planAt = p.at
  box.planChangedAt = p.changedAt
  await update($, weeklyMinutes, () => p.max5x === true)
  await update($, plan, () => p.max && p.max5x !== true)
}

// Reads the plan when the saved one is due, or at once with `force`. True when it
// is not the plan saved before. Until a read succeeds the saved one stands.
async function planReading($: any, box: Shown, asking: Live, force = false): Promise<boolean> {
  if (asking.busy) return false
  asking.busy = true
  try {
    const now = await $.clock.now()
    const held = await savedPlan($)
    await applyPlan($, box, held)
    if (now < asking.waitUntil || (!force && held && now - held.at < PLAN_EVERY)) return false
    let asked = 0
    try { asked = Number(await $.store.get(PLAN_ASKED)) || 0 } catch { /* ask anyway */ }
    if (!force && now - asked < 10_000) return false
    asking.waitUntil = now + LIVE_BACKOFF // lifted below when the read succeeds
    const auth = await $.session.authorize()
    if (!auth?.handle) return false
    try { await $.store.set(PLAN_ASKED, now) } catch { /* only costs a second read */ }
    const res = await $.http.fetch(PROFILE_URL, { auth: auth.handle, headers: { 'content-type': 'application/json' } })
    const profile = res.ok ? parseProfile(res.text) : null
    if (profile == null) return false
    asking.waitUntil = 0
    const tier = planTier(res.text)
    // A plan saved by an earlier version has no tier: go by the row it draws.
    const changed = held != null && (held.max !== profile.max || (held.max5x === true) !== (profile.max5x === true)
      || (held.tier != null && held.tier !== tier))
    const next: Plan = { ...profile, tier, at: now, ...(changed ? { changedAt: now } : held?.changedAt ? { changedAt: held.changedAt } : {}) }
    await applyPlan($, box, next)
    try { await $.store.set(PLAN, next) } catch { /* read again next time */ }
    return changed
  } catch {
    return false // unknown: the bar goes by whether a 5-hour window is reported
  } finally {
    asking.busy = false
  }
}

// The plan, then the usage figures: a new plan's are read at once, not at the
// next minute; and figures that look like a new plan's have the plan read again.
// The plan goes first as it names the organization the prepaid balance is under.
async function refresh($: any, box: Shown, live: Live, asking: Live) {
  const changed = await planReading($, box, asking)
  const hint = await liveReading($, box, live, changed ? 0 : undefined)
  if (hint && !changed) await planReading($, box, asking, true)
}

export const register: Register = on => {
  // ---- wiring: Claude's own usage figures ----
  let samples: { output: number; seconds: number }[] = []
  let activeTurn: string | null = null
  // The model's context window in tokens, from the last usage reading; the
  // per-response context fill below is measured against it.
  let contextWindow: number | null = null
  // The limits this chat shows and when they were read, by this chat or another.
  // Every chat writes its newest reading to the shared store and every chat looks
  // there on its clock tick, so a reading one chat gets (a reply, or the limits
  // Anthropic reset early) reaches the others within the tick, not at their own
  // next reply.
  const box: Shown = { current: { at: 0, limits: [] } }
  const live: Live = { busy: false, waitUntil: 0 }
  const asking: Live = { busy: false, waitUntil: 0 }

  // The 5-hour and weekly limits arrive with the API's reply to a request, so a
  // new chat has none until its first message and the bar sat at "—" till then.
  // They are the account's, not the chat's, so the last reading any session saw
  // still holds in a new one until its own reset time — past which windowState
  // shows "—" rather than a stale figure. It is kept in the plugin's own store.
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const u = await $.session.usage()
    if (Number.isFinite(u.context?.window)) contextWindow = u.context.window
    await compactWindow($, box)
    // This chat's own reading wins; until it has one, the newest one saved.
    const saved = await savedReading($)
    const own = u.rateLimits.length ? { at: await $.clock.now(), limits: foldLimits(saved.limits, u.rateLimits) } : saved
    box.current = own
    await draw($, box, own.limits, u.context)
    if (u.rateLimits.length) await saveReading($, own)
    // Pick up a newer reading another chat saved, within a few seconds: a read
    // of one small file, and a redraw only when the figures moved.
    $.clock.every(SYNC_EVERY, () => void (async () => {
      await applyPlan($, box, await savedPlan($))
      const latest = await savedReading($)
      if (latest.at > box.current.at) await adopt($, box, latest.limits, latest.at, false, latest.live)
    })())
    // The usage panel's own figure, now and then once a minute among all chats.
    void refresh($, box, live, asking)
    $.clock.every(15_000, () => void refresh($, box, live, asking))
    // Keep reset countdowns moving between API responses.
    $.clock.every(30_000, () => void update($, tick, t => t + 1))
    return result
  })

  // Fires whenever the 5-hour/weekly windows or context fill move.
  on('session.measure', async ($, e, next) => {
    if (Number.isFinite(e.context?.window)) contextWindow = e.context.window
    await compactWindow($, box)
    if (e.rateLimits.length) {
      const at = await $.clock.now()
      const limits = foldInto(box, e.rateLimits)
      box.current = { at, limits }
      await draw($, box, limits, e.context)
      await saveReading($, box.current)
    } else {
      // A measurement with no limits in it says only that context moved, as a new
      // chat's does before its first reply: it is not a reading of none. Taking
      // it as one wiped the saved limits the moment the chat opened, leaving dark
      // tracks and dashes. The last known limits stand; their reset times still
      // turn a stale one into "—".
      const saved = await savedReading($)
      const latest = saved.at >= box.current.at ? saved : box.current
      box.current = latest
      await draw($, box, latest.limits, e.context)
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // Older builds raise turn.start for subagents too, with their agentId.
    if ((e as { agentId?: string }).agentId === undefined) {
      activeTurn = e.turnId
      samples = []
      await update($, speed, () => null)
    }
    return next(e)
  })

  // Token speed: output tokens / model-response seconds over up to 10 responses
  // in the running turn. Each step's timing covers the model's wait and
  // generation only, so tool execution is excluded by construction.
  //
  // Context: session.measure comes only when a turn ends (or a quota moves), so
  // through a long turn Context sat at the figure the turn began with: 10% while
  // the chat was really at 20%. Each response of the main chat reports what it
  // was answered over, so its fill is read here, as soon as it is known.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const started = await $.clock.now()
    // The request's fill is known once its response starts streaming, well
    // before the response ends: reading it at the first piece, not only at the
    // end, keeps Context from trailing the app's own figure through a long reply.
    const stream = next(e)
    let first = true
    let step = await stream.next()
    while (!step.done) {
      yield step.value
      if (first) {
        first = false
        try {
          const live = (await $.session.usage()).context
          if (Number.isFinite(live?.window)) contextWindow = live.window
          const fill = contextPercent(live, box.limit)
          if (fill != null) {
            await update($, usage, u => ({ fiveHour: u?.fiveHour ?? null, weekly: u?.weekly ?? null, credit: u?.credit ?? null, context: fill }))
          }
        } catch { /* the end-of-response reading below still lands */ }
        // The limits this request was answered under, as early as they are known.
        await ownReading($, box)
      }
      step = await stream.next()
    }
    const result = step.value
    const seconds = ((await $.clock.now()) - started) / 1000
    const input = result.usage
      ? (result.usage.input_tokens ?? 0) + (result.usage.cache_creation_input_tokens ?? 0) + (result.usage.cache_read_input_tokens ?? 0)
      : 0
    const against = box.limit ?? contextWindow
    if (input > 0 && against != null && against > 0) {
      const percent = Math.round((input / against) * 100)
      await update($, usage, u => ({ fiveHour: u?.fiveHour ?? null, weekly: u?.weekly ?? null, credit: u?.credit ?? null, context: percent }))
    }
    await ownReading($, box)
    if (e.turnId !== activeTurn) return result
    const output = result.usage?.output_tokens ?? 0
    if (e.turnId === activeTurn && output > 0 && seconds >= 0.25) {
      samples = [...samples, { output, seconds }].slice(-10)
      const total = samples.reduce((s, x) => s + x.output, 0)
      const secs = samples.reduce((s, x) => s + x.seconds, 0)
      const rate = secs > 0 ? Math.round(total / secs) : null
      await update($, speed, () => (rate != null && rate > 0 && rate < 1e6 ? rate : null))
    }
    return result
  })

  // Clears to "—" when the turn finishes, as the original did.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // What the turn just used, as the panel counts it.
    if ((e as { agentId?: string }).agentId === undefined) {
      void liveReading($, box, live, 10_000).then(hint => { if (hint) return planReading($, box, asking, true) })
    }
    if (e.turnId === activeTurn) {
      activeTurn = null
      samples = []
      await update($, speed, () => null)
    }
    return result
  })

  // ---- drawing ----
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey holds the band: it is drawn as the engine draws it, with the bar
    // kept above it rather than giving way, so the figures never vanish while a
    // question waits.
    const survey = e.props.hasSurvey ? await next(e) : null
    const { Box, Text, Svg } = $.ui.resolve(e) as ReturnType<typeof $.ui.resolve> & { Svg?: any }

    await read($, tick)
    // Until this chat's hooks have drawn a reading, the saved one is drawn straight
    // from the store: the figures are already there, and waiting for the hooks left
    // a new chat's quota readings at "—" for the first sync tick (5s).
    const held = await read($, usage)
    const saved = held?.fiveHour || held?.weekly || held?.credit ? null : (await savedReading($)).limits
    const u = saved?.length ? { ...toUsage(saved, { window: 0 } as SessionContextUsage), context: held?.context ?? null } : held
    const tps = await read($, speed)
    const now = await $.clock.now()
    const isTerminal = e.surface === 'terminal'
    const desktop = !isTerminal && !!Svg
    const columns = e.props.bodyColumns - (desktop ? SIDE_CELLS : 0)

    const weekly = windowState(u?.weekly ?? null, now)
    const five = windowState(u?.fiveHour ?? null, now)
    // Plans without a 5-hour window (Max on credits) show their credit instead.
    // Context then takes 5-hour's slot, with its meter and its sizes, and Credit
    // takes Context's place at the end: label and amount, as wide as they are.
    const credit = u?.credit ?? null
    const isMax = await read($, plan)
    const useCredit = isMax ?? (five.remaining == null && credit != null)
    const creditLeft = creditRemaining(credit)
    const context = u?.context ?? null
    const speedValue = tps == null ? '—' : `~${tps}`
    const creditValue = credit ? creditText(credit) : '—'
    // Max 5x: under a day, Weekly's countdown keeps its minutes, as 5-hour's does.
    const weeklyMins = (await read($, weeklyMinutes)) === true && weekly.resetsAt != null && weekly.resetsAt - now < 86_400_000
    const weeklyTexts = [percentText(weekly.remaining), resetText(weekly.resetsAt, now, false, weeklyMins), resetText(weekly.resetsAt, now, true)]

    // Context in slot 2 is measured as 5-hour's own texts, so the sizes step at
    // the same widths as they do with 5-hour there; only the last slot's length
    // (Credit's amount) moves them.
    const level = fitLevel(columns, isTerminal, useCredit
      ? { weekly: weeklyTexts, five: ['99%', '4h 28m', '4h'], speed: speedValue, context: creditValue, lastLabel: ['Credit', 'Cr'] }
      : { weekly: weeklyTexts, five: [percentText(five.remaining), resetText(five.resetsAt, now), resetText(five.resetsAt, now, true)], speed: speedValue, context: percentText(context) })
    const L = layoutFor(level)

    const quotaParts = (label: string, short: string, w: ReturnType<typeof windowState>, withMinutes: boolean) => ({
      label: L.quotaLabels ? (L.shortLabels ? short : label) : '',
      value: percentText(w.remaining),
      reset: L.reset ? resetText(w.resetsAt, now, L.compactReset, withMinutes) : null,
    })
    const wk = quotaParts('Weekly', 'Wk', weekly, weeklyMins)
    // Slot 2: 5-hour, or Context on Max (its meter fills with what is used).
    const fh = useCredit
      ? { label: L.quotaLabels ? (L.shortLabels ? 'Ctx' : 'Context') : '', value: percentText(context), reset: null as string | null }
      : quotaParts('5-hour', '5h', five, true)
    const secondFill = useCredit ? (context == null ? null : clampPercent(context)) : five.remaining
    const secondTone = useCredit ? contextTone(context) : quotaTone(five.remaining)
    const secondAlt = useCredit ? (context == null ? 'unavailable' : `${Math.round(context)}% used`) : undefined
    // Pad Weekly's and slot 2's texts to equal widths with figure spaces, so the
    // terminal's two tracks come out the same length.
    const valueWidth = Math.max(wk.value.length, fh.value.length)
    wk.value = wk.value.padStart(valueWidth, FIGURE_SPACE)
    fh.value = fh.value.padStart(valueWidth, FIGURE_SPACE)
    if (wk.reset != null && fh.reset != null) {
      const resetWidth = Math.max(wk.reset.length, fh.reset.length)
      wk.reset = wk.reset.padEnd(resetWidth, FIGURE_SPACE)
      fh.reset = fh.reset.padEnd(resetWidth, FIGURE_SPACE)
    }

    // Terminal tracks take all the spare cells between them, half each, so they
    // stay the same length. An odd cell goes to Weekly; one is held back for the
    // ⚡, which the terminal draws two cells wide.
    const natural = rowWidth(L, useCredit
      ? { weekly: [percentText(weekly.remaining), wk.reset ?? ''], five: [fh.value, ''], speed: speedValue, context: creditValue, secondLabel: ['Context', 'Ctx'], lastLabel: ['Credit', 'Cr'] }
      : { weekly: [percentText(weekly.remaining), wk.reset ?? ''], five: [percentText(five.remaining), fh.reset ?? ''], speed: speedValue, context: percentText(context) },
    isTerminal)
    const spare = Math.max(0, columns - natural - (L.speed ? 1 : 0))
    const trackWidth = TRACK_BASE + Math.floor(spare / 2)
    const oddCell = spare % 2

    const toneColor = (t: Tone) => (t === 'low' ? 'error' : t === 'warning' ? 'warning' : 'text')

    // A meter. Desktop: a ring, or a 3px track that takes its half of the row's
    // spare width. Terminal: a heavy line for the fill over a light one.
    const meter = (key: string, fill: number | null, tone: Tone, alt = fill == null ? 'unavailable' : `${Math.round(fill)}% left`, extra = 0) => {
      if (desktop && L.ring) {
        return (
          <Box key={key} flexShrink={0} alignSelf="center">
            <Svg source={ringSvg(fill, tone)} alt={alt} width={RING_SIZE} height={RING_SIZE} />
          </Box>
        )
      }
      if (desktop) {
        return (
          <Box key={key} flexDirection="column" justifyContent="center" alignSelf="center" flexGrow={1} flexShrink={1} minWidth={TRACK_BASE}>
            <Svg source={trackSvg(fill, tone)} alt={alt} height={TRACK_HEIGHT} />
          </Box>
        )
      }
      const width = trackWidth + extra
      const filled = fill == null ? 0 : Math.round((fill / 100) * width)
      return (
        <Text key={key}>
          <Text color={toneColor(tone)}>{'━'.repeat(filled)}</Text>
          <Text color="subtle">{'─'.repeat(width - filled)}</Text>
        </Text>
      )
    }

    // A reading: its parts one cell apart, with no border, padding or fill.
    const reading = (key: string, grow: boolean, children: any[]) => (
      <Box key={key} flexDirection="row" columnGap={1} alignItems="center" flexGrow={grow ? 1 : 0} flexShrink={grow ? 1 : 0} minWidth={0} overflow="hidden">
        {children}
      </Box>
    )
    const gap = DIVIDER_GAP[isTerminal ? 'terminal' : 'desktop']
    // Where readings are laid out flat (desktop tracks) the row's gap is a part's
    // one cell, and the divider makes up the rest of DIVIDER_GAP with its margin.
    const flat = desktop && !L.ring
    const divider = (key: string) => (
      <Box key={key} flexShrink={0} alignSelf="center" {...(flat ? { marginX: gap - 1 } : {})}>
        {desktop
          ? <Svg source={DIVIDER_SVG} alt="divider" width={1} height={DIVIDER_HEIGHT} />
          : <Text color="promptBorder">│</Text>}
      </Box>
    )
    const sideSpacer = (key: string) => (desktop
      ? <Box key={key} flexShrink={0}><Svg source={SIDE_SVG} alt="spacing" width={SIDE_INSET} height={TRACK_HEIGHT} /></Box>
      : null)

    // The desktop's text is proportional, so the figure-space padding comes off
    // there. Each text part holds its width: a bare Text shrinks before a track
    // does and wraps ("15h 0m" broke onto two lines).
    const shown = (t: string) => (isTerminal ? t : t.split(FIGURE_SPACE).join(''))
    const part = (key: string, child: any) => <Box key={key} flexShrink={0}>{child}</Box>
    const figure = (key: string, text: string, tone: Tone) =>
      part(key, <Text color={tone === 'normal' ? undefined : toneColor(tone)}>{shown(text)}</Text>)
    // A quota's parts: label · meter · figure · countdown.
    const quotaParts2 = (key: string, p: typeof wk, fill: number | null, tone: Tone, alt?: string, extra = 0) => [
      ...(p.label ? [part(`${key}-label`, <Text color="inactive">{shown(p.label)}</Text>)] : []),
      meter(`${key}-meter`, fill, tone, alt, extra),
      figure(`${key}-figure`, p.value, tone),
      ...(p.reset == null ? [] : [part(`${key}-reset`, <Text color="inactive">{shown(p.reset)}</Text>)]),
    ]
    const secondKey = useCredit ? 'context' : 'five-hour'
    const quotas = [
      { key: 'weekly', parts: quotaParts2('weekly', wk, weekly.remaining, quotaTone(weekly.remaining), undefined, oddCell) },
      { key: secondKey, parts: quotaParts2(secondKey, fh, secondFill, secondTone, secondAlt) },
    ]

    const rest = [
      L.speed
        ? reading('speed', false, [
            desktop
              ? <Svg key="bolt" source={BOLT_SVG} alt="token speed" width={BOLT_WIDTH} height={BOLT_HEIGHT} />
              : <Text key="bolt" color="inactive">⚡</Text>,
            <Text key="value">{speedValue}</Text>,
            <Text key="unit" color="inactive">{L.speedUnit}</Text>,
          ])
        : null,
      // The last slot: Context, or Credit on Max. Credit's figure takes the tone
      // of what is left of its limits.
      L.context
        ? useCredit
          ? reading('credit', false, [
              <Text key="label" color="inactive">{L.contextLabel === 'Context' ? 'Credit' : 'Cr'}</Text>,
              figure('figure', creditValue, quotaTone(creditLeft)),
            ])
          : reading('context', false, [
              <Text key="label" color="inactive">{L.contextLabel}</Text>,
              figure('figure', percentText(context), contextTone(context)),
            ])
        : null,
    ].filter(Boolean)

    // Readings with a divider between each two, DIVIDER_GAP either side of it;
    // the desktop's side spacers give the ends the same space. With desktop
    // tracks, Weekly's and slot 2's parts sit straight in the row, so their two
    // tracks are the only parts that grow and always share the spare width
    // equally: as the other readings' texts get longer or shorter, both tracks
    // change together and the divider between them moves. Rings don't stretch,
    // so where they are drawn the spare room is spread evenly instead.
    // Spacing is in plain cells: older Claude Code builds refuse named steps.
    const items = flat
      ? [quotas[0]!.parts, quotas[1]!.parts, ...rest.map(r => [r])]
      : [...quotas.map(q => [reading(q.key, !(desktop && L.ring), q.parts)]), ...rest.map(r => [r])]
    const bar = (
      <Box flexDirection="row" flexWrap="nowrap" overflow="hidden">
        {sideSpacer('left')}
        <Box flexDirection="row" columnGap={flat ? 1 : gap} alignItems="center" justifyContent={desktop && L.ring ? 'space-evenly' : 'flex-start'} flexWrap="nowrap" flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
          {items.flatMap((r, i) => (i === 0 ? r : [divider(`divider-${i}`), ...r]))}
        </Box>
        {sideSpacer('right')}
      </Box>
    )
    return survey ? <Box flexDirection="column">{bar}{survey}</Box> : bar
  })
}
