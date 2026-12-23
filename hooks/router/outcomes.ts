// nexus router: what happened after a routing decision. The decision log
// (log.ts) holds the detailed entries, which rotate; `router.outcomes` in the
// plugin's `$.store` keeps, per routed cell (category/difficulty) and model,
// only counts: how many decisions routed there (anchors) and how many of
// those were followed, in their task, by a manual override, an escalation, a
// follow-up failure or a reconcile mismatch. Each outcome counts once per
// anchor. Counts, labels and model ids only, never prompt text. Written only
// while `decisionLog` is on; every write is queued behind this process's
// others and never throws.

import type { EngineInterface } from 'claude-code'

import type { OutcomeRecord, RouteDifficulty, RouteLabel } from '../../types'

export const OUTCOMES_KEY = 'router.outcomes'
/** At most this many cell x model records, the least recently updated dropped first. */
export const OUTCOMES_CAP = 200
/** A prompt classified `failure` within this many main-loop prompts after an anchor is a follow-up failure. */
export const FOLLOWUP_WINDOW = 3

/** What can follow an anchor (an OutcomeRecord count other than `routed`). */
export type OutcomeKind = 'overrides' | 'escalations' | 'followupFailures' | 'mismatches'

/** The cell and model a record counts for. */
export type OutcomeCell = { route: RouteLabel; difficulty: RouteDifficulty; model: string }

/**
 * The router's last routed main-loop decision (a commit or a switch) in the
 * current task: the outcomes after it are counted against its cell and model.
 * Plain data, mutated in place: `prompts` counts the main-loop prompts since,
 * `seen` the outcomes already counted (once each).
 */
export type OutcomeAnchor = OutcomeCell & { task: string; prompts: number; seen: Partial<Record<OutcomeKind, true>> }

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

function isRecord(v: unknown): v is OutcomeRecord {
  if (v === null || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.route === 'string' && typeof r.difficulty === 'string' && typeof r.model === 'string' && typeof r.at === 'number'
}

/** The records as stored; anything else reads as empty. */
export function outcomesOf(stored: unknown): OutcomeRecord[] {
  return Array.isArray(stored) ? stored.filter(isRecord) : []
}

/** The records with one count of `field` added to `cell`'s record at `at`, cut to the `cap` most recently updated (pure). */
export function bumpedOutcomes(stored: unknown, cell: OutcomeCell, field: 'routed' | OutcomeKind, at: number, cap = OUTCOMES_CAP): OutcomeRecord[] {
  const all = outcomesOf(stored)
  const i = all.findIndex(r => r.route === cell.route && r.difficulty === cell.difficulty && r.model === cell.model)
  const old = i >= 0 ? (all[i] as OutcomeRecord) : undefined
  const next: OutcomeRecord = {
    route: cell.route,
    difficulty: cell.difficulty,
    model: cell.model,
    routed: count(old?.routed),
    overrides: count(old?.overrides),
    escalations: count(old?.escalations),
    followupFailures: count(old?.followupFailures),
    mismatches: count(old?.mismatches),
    at,
  }
  next[field] += 1
  const merged = i >= 0 ? all.map((r, j) => (j === i ? next : r)) : [...all, next]
  if (merged.length <= cap) return merged
  const keep = new Set([...merged].sort((a, b) => b.at - a.at).slice(0, Math.max(1, cap)))
  return merged.filter(r => keep.has(r))
}

let outcomeWrites: Promise<unknown> = Promise.resolve()

/** Adds one count to `router.outcomes`; never throws. */
export async function recordOutcome($: EngineInterface, cell: OutcomeCell, field: 'routed' | OutcomeKind): Promise<void> {
  try {
    const write = outcomeWrites.then(async () => {
      const at = await $.clock.now()
      await $.store.set(OUTCOMES_KEY, bumpedOutcomes(await $.store.get(OUTCOMES_KEY), cell, field, at))
    })
    outcomeWrites = write.catch(() => undefined)
    await write
  } catch {
    // the outcome counts are best-effort: nothing waits on a failed write
  }
}

/** Counts `kind` against the anchor once: true the first time (the caller records it), false after. */
export function markOutcome(anchor: OutcomeAnchor, kind: OutcomeKind): boolean {
  if (anchor.seen[kind]) return false
  anchor.seen[kind] = true
  return true
}

export async function readOutcomes($: EngineInterface): Promise<OutcomeRecord[]> {
  return outcomesOf(await $.store.get(OUTCOMES_KEY))
}

/** `claude-opus-5-5`, `system.ai.claude-opus-5-5[1m]`, `claude-opus-5-5-20261101` -> family and version; an alias (`opus`) -> family only. */
function modelKey(id: string): { family?: string; version?: string } {
  const m = /(haiku|sonnet|opus|fable)(?:-(\d+)-(\d+))?/i.exec(id)
  if (!m) return {}
  const family = (m[1] as string).toLowerCase()
  return m[2] !== undefined ? { family, version: `${m[2]}.${m[3]}` } : { family }
}

/**
 * Whether two model names name the same model, as an engine may spell it
 * differently between the request and the answer: the same id; the same
 * family and version (a gateway prefix, a `[1m]` suffix or a dated id aside);
 * or one an alias (`opus`) of the other's family. Otherwise not.
 */
export function sameModel(a: string, b: string): boolean {
  if (a === b || a.toLowerCase() === b.toLowerCase()) return true
  const x = modelKey(a)
  const y = modelKey(b)
  if (x.family === undefined || y.family === undefined || x.family !== y.family) return false
  return x.version === undefined || y.version === undefined || x.version === y.version
}
