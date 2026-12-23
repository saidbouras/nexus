// The classifier chain's circuit breaker, one per step (jev, haiku, local).
// Pure: no `$`, no I/O, the clock handed in. A step whose service is down
// would otherwise make every routed prompt and every subagent spawn pay its
// full timeout again; once `threshold` availability failures in a row trip
// it, the chain skips the step at no cost until `openUntil`, then lets one
// request through as a probe (half-open). A success closes it; a failed probe
// opens it again for twice as long, up to `maxOpenMs`. backends.ts keeps the
// state (Breakers) and consent.ts asks it before each step.

import type { StepName } from './classify'
import type { ClassifierBreaker, ClassifierFailure } from '../../types'

/** How a configured step failed; `error` is a request the engine refused to send (a blocked model). */
export type FailureKind = ClassifierFailure

/**
 * `failures` in a row while closed (the trip counts too); `trips` in a row
 * since the step last answered (each doubles the open window); `openUntil`,
 * 0 while closed, past it half-open; `probing`, the half-open probe is in
 * flight (never persisted); `last`, the failure that counted last.
 */
export type Breaker = ClassifierBreaker

/** Where the breakers are kept between sessions, in the plugin's `$.store`. */
export const BREAKERS_KEY = 'router.breakers'

export type BreakerConfig ={ threshold: number; openMs: number; authOpenMs: number; maxOpenMs: number }

export const CLOSED: Breaker = Object.freeze({ failures: 0, trips: 0, openUntil: 0, probing: false }) as Breaker

export const BREAKER_DEFAULTS: BreakerConfig = Object.freeze({ threshold: 2, openMs: 60_000, authOpenMs: 600_000, maxOpenMs: 900_000 })

// Only these say the service is unavailable. A `bad-answer` (unreadable JSON,
// no route label) means it is up; an `error` is the engine's own refusal.
const TRIPS: ReadonlySet<FailureKind> = new Set<FailureKind>(['timeout', 'network', 'http', 'token', 'auth'])

export function isAvailabilityFailure(kind: FailureKind): boolean {
  return TRIPS.has(kind)
}

export type BreakerStatus = 'closed' | 'open' | 'half-open'

export function status(b: Breaker, now: number): BreakerStatus {
  if (b.openUntil === 0) return 'closed'
  return now < b.openUntil ? 'open' : 'half-open'
}

/**
 * May this request call the step? Closed: yes. Open: no. Half-open: one
 * request at a time, the probe (`probing` set in `next`); requests made
 * meanwhile (subagents spawned together) skip the step.
 */
export function admit(b: Breaker, now: number): { ok: boolean; next: Breaker } {
  const s = status(b, now)
  if (s === 'closed') return { ok: true, next: b }
  if (s === 'open' || b.probing) return { ok: false, next: b }
  return { ok: true, next: { ...b, probing: true } }
}

/** An admitted call that never ran (the step turned out not configured): the probe slot is freed. */
export function release(b: Breaker): Breaker {
  return b.probing ? { ...b, probing: false } : b
}

/**
 * The breaker after one call's outcome. A success closes it (counts reset).
 * A failure that is not about availability changes nothing but the probe
 * slot. Closed, the `threshold`-th failure in a row trips it. Half-open, a
 * failure is the probe's and trips it again. Open, a failure is a straggler
 * admitted before the trip: already counted, nothing changes. Each trip in a
 * row doubles the window (`authOpenMs` for auth and token failures, which
 * want a human, else `openMs`), capped at `maxOpenMs`.
 */
export function settle(b: Breaker, outcome: 'ok' | FailureKind, now: number, cfg: BreakerConfig = BREAKER_DEFAULTS): Breaker {
  if (outcome === 'ok') return CLOSED
  if (!TRIPS.has(outcome)) return release(b)
  const s = status(b, now)
  if (s === 'open') return b
  const failures = b.failures + 1
  if (s === 'closed' && failures < cfg.threshold) return { ...b, failures, probing: false, last: outcome }
  const trips = b.trips + 1
  const base = outcome === 'auth' || outcome === 'token' ? cfg.authOpenMs : cfg.openMs
  return { failures, trips, openUntil: now + openWindow(base, trips, cfg.maxOpenMs), probing: false, last: outcome }
}

/** `base` doubled for each trip after the first, capped (overflow-safe for any trip count). */
export function openWindow(base: number, trips: number, maxOpenMs: number): number {
  const doublings = Math.max(0, trips - 1)
  return doublings >= 31 ? maxOpenMs : Math.min(base * 2 ** doublings, maxOpenMs)
}

/** What a call's outcome did to the breaker: tripped (closed or probing, now open), closed again, or nothing worth saying. */
export function transition(before: Breaker, after: Breaker): 'tripped' | 'closed' | undefined {
  if (after.openUntil !== 0 && after.openUntil !== before.openUntil) return 'tripped'
  if (after.openUntil === 0 && before.openUntil !== 0) return 'closed'
  return undefined
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * One breaker as stored (`router.breakers` in `$.store`), CLOSED when
 * unreadable. A probe in flight belonged to a process that is gone, so
 * `probing` is dropped; an `openUntil` further out than `maxOpenMs` from
 * `now` (another clock, a hand edit) is pulled in, so nothing stays stuck
 * open. One in the past simply reads as half-open.
 */
export function parseBreaker(raw: unknown, now: number, cfg: BreakerConfig = BREAKER_DEFAULTS): Breaker {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return CLOSED
  const o = raw as Record<string, unknown>
  if (!isNum(o.openUntil) || o.openUntil <= 0) return CLOSED
  const failures = isNum(o.failures) && o.failures >= 0 ? Math.floor(o.failures) : 0
  const trips = isNum(o.trips) && o.trips >= 1 ? Math.floor(o.trips) : 1
  const openUntil = Math.min(o.openUntil, now + cfg.maxOpenMs)
  const last = typeof o.last === 'string' && (TRIPS.has(o.last as FailureKind) || o.last === 'bad-answer' || o.last === 'error') ? (o.last as FailureKind) : undefined
  return { failures, trips, openUntil, probing: false, ...(last ? { last } : {}) }
}

/** The stored per-step map, each step parsed (parseBreaker); anything else reads as all closed. */
export function parseBreakers(raw: unknown, steps: readonly StepName[], now: number, cfg: BreakerConfig = BREAKER_DEFAULTS): Record<StepName, Breaker> {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const out = {} as Record<StepName, Breaker>
  for (const s of steps) out[s] = parseBreaker(src[s], now, cfg)
  return out
}

/** `45s`, `3m`, `1h`: how long until `ms` passes, rounded up. */
export function formatWait(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.ceil(s / 60)
  return m < 60 ? `${m}m` : `${Math.ceil(m / 60)}h`
}

/** The HUD's word on a step: `jev open · retry 3m`, `jev probing` (half-open), nothing while closed. */
export function hudLabel(step: string, b: Breaker, now: number): string | undefined {
  const s = status(b, now)
  if (s === 'closed') return undefined
  return s === 'open' ? `${step} open · retry ${formatWait(b.openUntil - now)}` : `${step} probing`
}

/** `/route status`'s word on a step: the HUD's, with the last failure and the trip count; `jev closed` while closed. */
export function statusLabel(step: string, b: Breaker, now: number): string {
  const label = hudLabel(step, b, now)
  if (label === undefined) return b.failures > 0 ? `${step} closed (${b.failures} failure${b.failures === 1 ? '' : 's'})` : `${step} closed`
  const why = [b.last, `trip ${b.trips}`].filter(Boolean).join(', ')
  return `${label} (${why})`
}
