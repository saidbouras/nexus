// Scores one backend's outcomes against the corpus labels. Pure.
//
// Accuracy is on the core corpus (no edge cases); each edge kind gets its own
// numbers. The cost-relevant error rate compares the cell the router routes to
// (after the confidence rule) with the labeled cell by what the route matrix
// makes of each: model tier first (haiku < sonnet < opus), then effort.

import type { RouteDifficulty, RouteEffort, RouteLabel } from '../../types'
import { DIFFICULTIES, LABELS, modelTier, routeFor } from '../../hooks/router/classify'
import type { RouteMap } from '../../hooks/router/classify'
import type { Item, LabeledItem } from './corpus'
import { isCore, isLabeled } from './corpus'
import type { Cell, Outcome } from './run'

/** rows: the label; columns: the prediction. */
export type Confusion<K extends string> = Record<K, Record<K, number>>

export type Accuracy = { n: number; category: number; difficulty: number; cell: number }

export type CostErrors = {
  /** Scored outcomes (answered, labeled). */
  n: number
  /** Routed to a cheaper cell than the label: a hard task under-resourced. */
  cheaper: number
  /** Of `cheaper`, on a lighter model, not only a lower effort. */
  cheaperModel: number
  /** Routed to a pricier cell than the label: cost wasted. */
  pricier: number
  pricierModel: number
  /** A wrong cell that costs the same (fast/medium and general/low are both haiku medium). */
  sameCost: number
  cheaperRate: number
  pricierRate: number
}

export type Latency = { n: number; p50: number; p90: number; mean: number; max: number }

export type BackendReport = {
  backend: string
  calls: number
  failures: number
  failureRate: number
  /** Failure summaries (an HTTP status, a timeout), counted. */
  failureKinds: Record<string, number>
  latency: Latency
  /** The classifier's own answer, core corpus. */
  raw: Accuracy
  /** After the confidence rule, core corpus: what the router routes. */
  routed: Accuracy
  /** Routed answers falling back on the confidence rule (to general, to medium). */
  lowConfidence: { route: number; difficulty: number }
  confusion: { category: Confusion<RouteLabel>; difficulty: Confusion<RouteDifficulty> }
  /** Routed cells, core corpus. */
  cost: CostErrors
  /** Core prompts `task` mode would read as vague (isClearPrompt false): it would commit nothing. */
  falseVague: { n: number; vague: number; rate: number }
  edges: {
    /** Continuations skip.ts lets through, and vague prompts: the share read as vague (the right answer). */
    vagueDetected: { n: number; vague: number; rate: number }
    /** Routed cell accuracy on context-dependent follow-ups, beside the core's. */
    context: Accuracy
    truncationSurvives: Accuracy
    truncationCut: Accuracy
  }
}

const EFFORT_RANK: Readonly<Record<string, number>> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }

function effortRank(e: RouteEffort | null): number {
  if (e === null) return -1
  if (typeof e === 'number') return e
  return EFFORT_RANK[e] ?? -1
}

/** -1: `a` is cheaper than `b`; 1: pricier; 0: the same model tier and effort. Unknown tiers compare as equal. */
export function compareCost(routes: RouteMap, a: Cell, b: Cell): { order: -1 | 0 | 1; byModel: boolean } {
  const ra = routeFor(routes, a.route, a.difficulty)
  const rb = routeFor(routes, b.route, b.difficulty)
  const ta = modelTier(ra.model) ?? 0
  const tb = modelTier(rb.model) ?? 0
  if (ta !== tb) return { order: ta < tb ? -1 : 1, byModel: true }
  const ea = effortRank(ra.effort)
  const eb = effortRank(rb.effort)
  if (ea !== eb) return { order: ea < eb ? -1 : 1, byModel: false }
  return { order: 0, byModel: false }
}

/** Nearest-rank percentile of sorted values; 0 for none. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number
}

export function latencyOf(ms: readonly number[]): Latency {
  const s = [...ms].sort((a, b) => a - b)
  const sum = s.reduce((a, b) => a + b, 0)
  return { n: s.length, p50: percentile(s, 50), p90: percentile(s, 90), mean: s.length ? sum / s.length : 0, max: s.length ? (s[s.length - 1] as number) : 0 }
}

function emptyConfusion<K extends string>(keys: readonly K[]): Confusion<K> {
  const m = {} as Confusion<K>
  for (const r of keys) {
    m[r] = {} as Record<K, number>
    for (const c of keys) m[r][c] = 0
  }
  return m
}

const rate = (k: number, n: number) => (n === 0 ? 0 : k / n)

function accuracy(pairs: readonly { it: LabeledItem; cell: Cell }[]): Accuracy {
  let category = 0
  let difficulty = 0
  let cell = 0
  for (const { it, cell: c } of pairs) {
    const okC = c.route === it.category
    const okD = c.difficulty === it.difficulty
    if (okC) category++
    if (okD) difficulty++
    if (okC && okD) cell++
  }
  const n = pairs.length
  return { n, category: rate(category, n), difficulty: rate(difficulty, n), cell: rate(cell, n) }
}

/** The report for one backend's outcomes over `items` (the full corpus). */
export function score(backend: string, items: readonly Item[], outcomes: readonly Outcome[], routes: RouteMap): BackendReport {
  const byId = new Map(items.map(it => [it.id, it]))
  const answered = outcomes.filter(o => o.error === undefined && o.raw && o.routed)
  const failures = outcomes.filter(o => o.error !== undefined)
  const failureKinds: Record<string, number> = {}
  for (const f of failures) failureKinds[f.error as string] = (failureKinds[f.error as string] ?? 0) + 1

  const pairsOf = (keep: (it: Item) => boolean, pick: (o: Outcome) => Cell | undefined) => {
    const out: { it: LabeledItem; cell: Cell }[] = []
    for (const o of answered) {
      const it = byId.get(o.id)
      const cell = pick(o)
      if (it && cell && isLabeled(it) && keep(it)) out.push({ it, cell })
    }
    return out
  }
  const coreRaw = pairsOf(isCore, o => o.raw)
  const coreRouted = pairsOf(isCore, o => o.routed)

  const category = emptyConfusion(LABELS)
  const difficulty = emptyConfusion(DIFFICULTIES)
  const cost: CostErrors = { n: 0, cheaper: 0, cheaperModel: 0, pricier: 0, pricierModel: 0, sameCost: 0, cheaperRate: 0, pricierRate: 0 }
  for (const { it, cell } of coreRouted) {
    category[it.category][cell.route]++
    difficulty[it.difficulty][cell.difficulty]++
    cost.n++
    const { order, byModel } = compareCost(routes, cell, { route: it.category, difficulty: it.difficulty })
    if (order < 0) {
      cost.cheaper++
      if (byModel) cost.cheaperModel++
    } else if (order > 0) {
      cost.pricier++
      if (byModel) cost.pricierModel++
    } else if (cell.route !== it.category || cell.difficulty !== it.difficulty) cost.sameCost++
  }
  cost.cheaperRate = rate(cost.cheaper, cost.n)
  cost.pricierRate = rate(cost.pricier, cost.n)

  let lowRoute = 0
  let lowDifficulty = 0
  for (const o of answered) {
    if (o.raw && o.routed && o.raw.route !== o.routed.route) lowRoute++
    if (o.raw && o.routed && o.raw.difficulty !== o.routed.difficulty) lowDifficulty++
  }

  const coreAnswered = answered.filter(o => {
    const it = byId.get(o.id)
    return it !== undefined && isCore(it)
  })
  const falseVague = coreAnswered.filter(o => o.clear === false).length
  const vagueItems = answered.filter(o => {
    const e = byId.get(o.id)?.edge_case
    return e === 'continuation' || e === 'vague'
  })
  const vagueHit = vagueItems.filter(o => o.clear === false).length

  return {
    backend,
    calls: outcomes.length,
    failures: failures.length,
    failureRate: rate(failures.length, outcomes.length),
    failureKinds,
    latency: latencyOf(outcomes.map(o => o.ms)),
    raw: accuracy(coreRaw),
    routed: accuracy(coreRouted),
    lowConfidence: { route: lowRoute, difficulty: lowDifficulty },
    confusion: { category, difficulty },
    cost,
    falseVague: { n: coreAnswered.length, vague: falseVague, rate: rate(falseVague, coreAnswered.length) },
    edges: {
      vagueDetected: { n: vagueItems.length, vague: vagueHit, rate: rate(vagueHit, vagueItems.length) },
      context: accuracy(pairsOf(it => it.edge_case === 'context', o => o.routed)),
      truncationSurvives: accuracy(pairsOf(it => it.edge_case === 'truncation' && it.survives === true, o => o.routed)),
      truncationCut: accuracy(pairsOf(it => it.edge_case === 'truncation' && it.survives === false, o => o.routed)),
    },
  }
}

/** The continuation edge cases and the core corpus against skip.ts: no backend involved. */
export type SkipReport = { continuations: number; asExpected: number; mismatches: string[]; coreSkipped: string[] }

export function scoreSkip(items: readonly Item[], skipped: (it: Item) => boolean): SkipReport {
  const mismatches: string[] = []
  const coreSkipped: string[] = []
  let continuations = 0
  for (const it of items) {
    if (it.edge_case === 'continuation') {
      continuations++
      if (skipped(it) !== it.expect_skip) mismatches.push(it.id)
    } else if (skipped(it)) coreSkipped.push(it.id)
  }
  return { continuations, asExpected: continuations - mismatches.length, mismatches, coreSkipped }
}

// ---------------------------------------------------------------- text

const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const ms = (x: number) => `${Math.round(x)}ms`

function confusionLines<K extends string>(title: string, m: Confusion<K>, keys: readonly K[]): string[] {
  const w = Math.max(9, ...keys.map(k => k.length + 1))
  const head = `  ${title.padEnd(w)}${keys.map(k => k.padStart(w)).join('')}`
  return [head, ...keys.map(r => `  ${r.padEnd(w)}${keys.map(c => String(m[r][c]).padStart(w)).join('')}`)]
}

const accLine = (a: Accuracy) => `category ${pct(a.category)} · difficulty ${pct(a.difficulty)} · cell ${pct(a.cell)} (n=${a.n})`

/** The human summary of one backend. */
export function formatReport(r: BackendReport): string {
  const c = r.cost
  const fails = Object.entries(r.failureKinds)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${v}× ${k}`)
    .join(', ')
  return [
    `── ${r.backend} ──`,
    `calls ${r.calls} · failures ${r.failures} (${pct(r.failureRate)})${fails ? `: ${fails}` : ''}`,
    `latency p50 ${ms(r.latency.p50)} · p90 ${ms(r.latency.p90)} · mean ${ms(r.latency.mean)} · max ${ms(r.latency.max)}`,
    `raw answer:    ${accLine(r.raw)}`,
    `routed (conf): ${accLine(r.routed)} · fell back: ${r.lowConfidence.route} route, ${r.lowConfidence.difficulty} difficulty`,
    `cost errors:   cheaper ${pct(c.cheaperRate)} (${c.cheaper}, ${c.cheaperModel} on a lighter model) · pricier ${pct(c.pricierRate)} (${c.pricier}, ${c.pricierModel} on a heavier model) · same-cost miss ${c.sameCost}`,
    `vague:         edge cases read as vague ${pct(r.edges.vagueDetected.rate)} (${r.edges.vagueDetected.vague}/${r.edges.vagueDetected.n}) · core read as vague ${pct(r.falseVague.rate)} (${r.falseVague.vague}/${r.falseVague.n})`,
    `context gap:   follow-ups ${accLine(r.edges.context)}`,
    `truncation:    signal kept ${accLine(r.edges.truncationSurvives)}`,
    `               signal cut  ${accLine(r.edges.truncationCut)}`,
    'confusion (rows: label, columns: routed), core corpus:',
    ...confusionLines('category', r.confusion.category, LABELS),
    ...confusionLines('difficulty', r.confusion.difficulty, DIFFICULTIES),
  ].join('\n')
}
