// The Track 1 harness under `claude plugin test .`: the corpus checks, the
// scoring, and a full run of each step (jev, haiku, local) over a stub Io.
// The real corpus file is not read here (a test loads code files only);
// `bun bench/run-classify.ts --check` validates it.

import { describe, expect, test } from 'claude-code/testing'

import { MAX_PROMPT_CHARS, PROFILE_ROUTES } from '../hooks/router/classify'
import { isClearPrompt as routerIsClear } from '../hooks/router/register'
import type { RouteLabels } from '../types'
import { countCorpus, parseCorpus } from './lib/corpus'
import type { Item } from './lib/corpus'
import { compareCost, latencyOf, percentile, score, scoreSkip } from './lib/metrics'
import { benchConfig, isClearPrompt, runBackend } from './lib/run'
import { oracle, stubIo } from './lib/stub'
import type { StubAnswer } from './lib/stub'
import { isContinuation } from '../hooks/router/skip'

const routes = PROFILE_ROUTES.anthropic
const line = (o: Record<string, unknown>) => JSON.stringify(o)
const LONG = `Rename the helper in this file:\n${'x = 1\n'.repeat(800)}`
const LONG_CUT = `${'y = 2\n'.repeat(800)}\nnow explain what this does`

const ITEMS: Item[] = [
  { id: 'f-l', prompt: 'what does git rebase --onto do?', category: 'fast', difficulty: 'low' },
  { id: 'g-m', prompt: 'update the README install section for the new flags', category: 'general', difficulty: 'medium' },
  { id: 'c-h', prompt: 'port the scheduler to a plugin system and migrate every caller', category: 'coding', difficulty: 'high' },
  { id: 'r-h', prompt: 'design the multi-region failover for the ledger', category: 'reasoning', difficulty: 'high' },
  { id: 'ok', prompt: 'ok', category: null, difficulty: null, edge_case: 'continuation', expect_skip: true },
  { id: 'ok-long', prompt: 'yes do it now', category: null, difficulty: null, edge_case: 'continuation', expect_skip: false },
  { id: 'vague', prompt: 'make it better', category: null, difficulty: null, edge_case: 'vague' },
  { id: 'ctx', prompt: 'now do the same for the other file', category: 'coding', difficulty: 'low', edge_case: 'context' },
  { id: 'cut', prompt: LONG_CUT, category: 'fast', difficulty: 'low', edge_case: 'truncation', signal: 'now explain what this does', survives: false },
]

const clock = () => {
  let t = 0
  return () => (t += 10)
}

describe('bench: the corpus format', () => {
  test('a valid file parses; counts per cell and per edge kind', () => {
    const text = ITEMS.map(it => line(it as unknown as Record<string, unknown>)).join('\n')
    const { items, errors } = parseCorpus(text)
    expect(errors).toEqual([])
    expect(items.length).toBe(ITEMS.length)
    expect(countCorpus(items)).toEqual({
      total: 9,
      core: 4,
      byCell: { 'fast/low': 1, 'general/medium': 1, 'coding/high': 1, 'reasoning/high': 1 },
      byEdge: { continuation: 2, vague: 1, context: 1, truncation: 1 },
    })
  })

  test('each problem is reported with its line, and the bad line left out', () => {
    const text = [
      line({ id: 'a', prompt: 'p1', category: 'fast', difficulty: 'low' }),
      'not json',
      line({ id: 'a', prompt: 'p2', category: 'fast', difficulty: 'low' }),
      line({ id: 'b', prompt: 'p3', category: 'quick', difficulty: 'low', extra: 1 }),
      line({ id: 'c', prompt: 'ok', category: 'fast', difficulty: 'low', edge_case: 'continuation' }),
      line({ id: 'd', prompt: 'short', category: 'fast', difficulty: 'low', edge_case: 'truncation', signal: 'short', survives: true }),
      line({ id: 'e', prompt: LONG, category: 'general', difficulty: 'low', edge_case: 'truncation', signal: 'Rename the helper', survives: false }),
    ].join('\n')
    const { items, errors } = parseCorpus(text)
    expect(items.map(i => i.id)).toEqual(['a'])
    expect(errors).toEqual([
      'line 2: not JSON',
      'line 3: duplicate id a',
      'line 4: unknown key extra',
      'line 4: category: fast, general, reasoning or coding',
      'line 5: continuation: category and difficulty are null',
      'line 5: continuation: expect_skip is a boolean',
      `line 6: truncation: the prompt must be longer than ${MAX_PROMPT_CHARS} chars`,
      'line 7: truncation: survives is false but the cut says otherwise',
    ])
  })
})

describe('bench: isClearPrompt is register.ts own', () => {
  test('the copy agrees with the router on every label shape', () => {
    const cases: (RouteLabels | undefined)[] = [undefined, {}]
    for (const specified of [undefined, 'clear', 'vague'] as const) {
      for (const evidence of [undefined, 'snippet', 'traceback', 'reference', 'none'] as const) {
        for (const specifiedConfidence of [undefined, 0.2, 0.5, 0.9]) {
          cases.push({ ...(specified ? { specified } : {}), ...(evidence ? { evidence } : {}), ...(specifiedConfidence !== undefined ? { specifiedConfidence } : {}) })
        }
      }
    }
    for (const c of cases) for (const at of [0.5, 0.8]) expect(isClearPrompt(c, at)).toBe(routerIsClear(c, at))
  })
})

describe('bench: cost order and latency', () => {
  test('model tier first, then effort; a different cell can cost the same', () => {
    expect(compareCost(routes, { route: 'fast', difficulty: 'medium' }, { route: 'general', difficulty: 'low' })).toEqual({ order: 0, byModel: false })
    expect(compareCost(routes, { route: 'coding', difficulty: 'medium' }, { route: 'coding', difficulty: 'high' })).toEqual({ order: -1, byModel: true })
    expect(compareCost(routes, { route: 'general', difficulty: 'high' }, { route: 'general', difficulty: 'medium' })).toEqual({ order: 1, byModel: false })
    expect(compareCost(routes, { route: 'reasoning', difficulty: 'low' }, { route: 'fast', difficulty: 'high' })).toEqual({ order: 1, byModel: false })
  })

  test('nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBe(0)
    expect(percentile([5], 90)).toBe(5)
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    expect(percentile(s, 50)).toBe(5)
    expect(percentile(s, 90)).toBe(9)
    expect(latencyOf([30, 10, 20])).toEqual({ n: 3, p50: 20, p90: 30, mean: 20, max: 30 })
  })
})

describe('bench: a run over the stub Io', () => {
  const steps = [
    ['jev', { jevUrl: 'https://gateway.invalid/systemone' }],
    ['haiku', {}],
    ['local', {}],
  ] as const

  for (const [step, opts] of steps) {
    test(`${step}: the oracle scores 100%; a caught continuation is never sent`, async () => {
      const cfg = benchConfig(step, opts)
      const out = await runBackend(stubIo(oracle(ITEMS)), cfg, step, ITEMS, clock())
      expect(out?.map(o => o.id)).toEqual(['f-l', 'g-m', 'c-h', 'r-h', 'ok-long', 'vague', 'ctx', 'cut'])
      const r = score(step, ITEMS, out ?? [], routes)
      expect(r.failures).toBe(0)
      expect(r.routed).toEqual({ n: 4, category: 1, difficulty: 1, cell: 1 })
      expect(r.cost).toMatchObject({ n: 4, cheaper: 0, pricier: 0, sameCost: 0 })
      expect(r.edges.vagueDetected).toEqual({ n: 2, vague: 2, rate: 1 })
      expect(r.falseVague.vague).toBe(0)
      expect(r.latency).toMatchObject({ n: 8, p50: 10, p90: 10 })
    })
  }

  test('wrong answers: confusion, cheaper and pricier, and the confidence fallback', async () => {
    const script: Record<string, StubAnswer> = {
      'f-l': { route: 'reasoning', difficulty: 'high' },
      'g-m': { route: 'fast', difficulty: 'medium' },
      'c-h': { route: 'coding', difficulty: 'medium' },
      // Below minConfidence (0.6): routed to general/medium whatever it answers.
      'r-h': { route: 'fast', difficulty: 'low', confidence: 0.5 },
      'ok-long': { route: 'general', difficulty: 'low', specified: 'clear' },
      vague: { route: 'general', difficulty: 'low', specified: 'vague' },
      ctx: { route: 'general', difficulty: 'low' },
      cut: { route: 'reasoning', difficulty: 'medium' },
    }
    const byPrompt = new Map(ITEMS.map(it => [it.prompt.slice(0, MAX_PROMPT_CHARS), script[it.id]]))
    const cfg = benchConfig('haiku', {})
    const out = (await runBackend(stubIo(p => byPrompt.get(p.slice(0, MAX_PROMPT_CHARS))), cfg, 'haiku', ITEMS, clock())) ?? []
    const r = score('haiku', ITEMS, out, routes)
    expect(r.raw).toEqual({ n: 4, category: 0.25, difficulty: 0.25, cell: 0 })
    expect(r.routed).toEqual({ n: 4, category: 0.25, difficulty: 0.25, cell: 0 })
    expect(r.lowConfidence).toEqual({ route: 1, difficulty: 1 })
    expect(r.confusion.category.fast.reasoning).toBe(1)
    expect(r.confusion.category.reasoning.general).toBe(1)
    expect(r.confusion.difficulty.high.medium).toBe(2)
    // f-l pricier (opus); g-m cheaper (haiku); c-h cheaper (sonnet); r-h cheaper (sonnet medium for opus high).
    expect(r.cost).toEqual({ n: 4, cheaper: 3, cheaperModel: 3, pricier: 1, pricierModel: 1, sameCost: 0, cheaperRate: 0.75, pricierRate: 0.25 })
    expect(r.edges.vagueDetected).toEqual({ n: 2, vague: 1, rate: 0.5 })
    expect(r.edges.context.cell).toBe(0)
    expect(r.edges.truncationCut).toEqual({ n: 1, category: 0, difficulty: 0, cell: 0 })
  })

  test('a failing step: each call an error outcome with its summary, scored as a failure', async () => {
    const io = { ...stubIo(() => undefined), fetch: async () => ({ status: 503, ok: false, headers: {}, text: '{"error_code":"TEMPORARILY_UNAVAILABLE"}' }) } as never
    const out = (await runBackend(io, benchConfig('jev', { jevUrl: 'https://gateway.invalid/x' }), 'jev', ITEMS.slice(0, 2), clock())) ?? []
    expect(out.map(o => o.error)).toEqual(['HTTP 503 unavailable (TEMPORARILY_UNAVAILABLE)', 'HTTP 503 unavailable (TEMPORARILY_UNAVAILABLE)'])
    const r = score('jev', ITEMS, out, routes)
    expect(r).toMatchObject({ calls: 2, failures: 2, failureRate: 1, failureKinds: { 'HTTP 503 unavailable (TEMPORARILY_UNAVAILABLE)': 2 } })
    expect(r.routed.n).toBe(0)
  })

  test('an unconfigured step is undefined: jev without a URL or key, haiku without a model API, local with Ollama down', async () => {
    const answers = oracle(ITEMS)
    expect(await runBackend(stubIo(answers), benchConfig('jev', {}), 'jev', ITEMS, clock())).toBeUndefined()
    expect(await runBackend(stubIo(answers, { haiku: false }), benchConfig('haiku', {}), 'haiku', ITEMS, clock())).toBeUndefined()
    const down = { ...stubIo(answers), fetch: async () => ({ status: 502, ok: false, headers: {}, text: '' }) } as never
    expect(await runBackend(down, benchConfig('local', {}), 'local', ITEMS, clock())).toBeUndefined()
  })

  test('the skip check needs no backend: continuations as expected, no core prompt skipped', () => {
    const phrases = benchConfig('haiku', {}).continuationPhrases
    const skip = scoreSkip(ITEMS, it => isContinuation(it.prompt, phrases))
    expect(skip).toEqual({ continuations: 2, asExpected: 2, mismatches: [], coreSkipped: [] })
  })
})
