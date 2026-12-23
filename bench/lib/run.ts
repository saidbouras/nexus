// Runs one classifier step over the corpus, the way the router's chain runs
// it (consent.ts runChain): the step's own request and parsing (backends.ts
// runStep), then the confidence rule (applyConfidence) that picks the cell.
// runStep is called directly, not runChain, so a failure keeps its reason and
// the raw answer is kept beside the routed cell. `Io` is the router's own
// seam: the Bun runner hands in a real one, the tests a stub.

import type { RouteDifficulty, RouteLabel, RouteLabels } from '../../types'
import { applyConfidence, readConfig } from '../../hooks/router/classify'
import type { RouterConfig, StepName } from '../../hooks/router/classify'
import { NotConfigured, OllamaProbe, TokenCache, isConfigured, runStep, toStepError } from '../../hooks/router/backends'
import type { Io, StepState } from '../../hooks/router/backends'
import { isContinuation } from '../../hooks/router/skip'
import type { Item } from './corpus'

/** The channel the router sends with a main-loop prompt (register.ts routerPrompt). */
export const MAIN_CHANNEL = 'claude-code main loop'

export type Cell = { route: RouteLabel; difficulty: RouteDifficulty }

/** One prompt through one step. `error` set: the step failed (the router would leave the request unrouted). */
export type Outcome = {
  id: string
  ms: number
  error?: string
  /** The classifier's own answer, before the confidence rule. */
  raw?: Cell & { confidence: number; difficultyConfidence: number }
  /** The cell the router routes to (applyConfidence at `minConfidence`). */
  routed?: Cell
  labels?: RouteLabels
  /** `task` mode's reading of the labels (isClearPrompt at `clearConfidence`). */
  clear?: boolean
}

/**
 * register.ts isClearPrompt, copied: register.ts imports the engine runtime
 * ('claude-code'), which only exists inside Claude Code. bench/classify.test.ts
 * checks the two agree.
 */
export function isClearPrompt(labels: RouteLabels | undefined, clearConfidence: number): boolean {
  if (labels === undefined) return true
  if (labels.evidence === 'snippet' || labels.evidence === 'traceback') return true
  if (labels.specified === undefined) return true
  return labels.specified === 'clear' && (labels.specifiedConfidence ?? 1) >= clearConfidence
}

/** Whether the router would send this item to a classifier at all: a continuation skip.ts catches never reaches one. */
export function reachesClassifier(it: Item, cfg: Pick<RouterConfig, 'continuationSkip' | 'continuationPhrases'>): boolean {
  return !(cfg.continuationSkip && isContinuation(it.prompt, cfg.continuationPhrases))
}

/** The router's settings for a one-step chain that never asks and never falls back. */
export function benchConfig(step: StepName, options: Readonly<Record<string, unknown>>): RouterConfig {
  return readConfig({ ...options, chain: step, fallbackPolicy: 'never' })
}

export function freshState(): StepState {
  return { tokens: new TokenCache(), ollama: new OllamaProbe(), hasModelApi: true }
}

export type Progress = (done: number, total: number, last: Outcome) => void

/**
 * Classifies each item that reaches a classifier with `step`, one after
 * another (latency is per call, not under load). Undefined when the step is
 * not configured. `clock` gives milliseconds (performance.now in the runner).
 */
export async function runBackend(
  io: Io,
  cfg: RouterConfig,
  step: StepName,
  items: readonly Item[],
  clock: () => number,
  progress?: Progress,
): Promise<Outcome[] | undefined> {
  const st = freshState()
  if (!(await isConfigured(io, cfg, st, step))) return undefined
  const todo = items.filter(it => reachesClassifier(it, cfg))
  const out: Outcome[] = []
  for (const it of todo) {
    const t0 = clock()
    let o: Outcome
    try {
      const c = await runStep(io, cfg, st, step, { message: it.prompt, channel: MAIN_CHANNEL })
      const ms = clock() - t0
      const resolved = applyConfidence(c, cfg.minConfidence)
      o = {
        id: it.id,
        ms,
        raw: { route: c.label, difficulty: c.difficulty, confidence: c.confidence, difficultyConfidence: c.difficultyConfidence },
        routed: { route: resolved.route, difficulty: resolved.difficulty },
        ...(c.labels ? { labels: c.labels } : {}),
        clear: isClearPrompt(cfg.labels ? c.labels : undefined, cfg.clearConfidence),
      }
    } catch (e) {
      // A step found unconfigured mid-run (haiku without a model API): stop, as the chain would skip it.
      if (e instanceof NotConfigured) return out.length === 0 ? undefined : out
      o = { id: it.id, ms: clock() - t0, error: toStepError(e).summary }
    }
    out.push(o)
    progress?.(out.length, todo.length, o)
  }
  return out
}
