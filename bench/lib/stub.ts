// A stand-in for the network under the router's own `Io` seam, the way the
// router's tests stand in for `$.http.fetch` and `$.model.complete`: each
// backend's real request is built and its real answer shape parsed
// (backends.ts), only the model behind it is scripted. With `oracle` the
// answer is the corpus label, so a run must score 100%: that proves the
// harness end to end without credentials or cost.

import type { HttpInit, HttpResponse, ModelCompleteRequest, ModelCompleteResult } from 'claude-code'
import type { RouteDifficulty, RouteLabel } from '../../types'
import { DIFFICULTIES, LABELS, OLLAMA_URL, truncatePrompt } from '../../hooks/router/classify'
import { OLLAMA_TAGS_URL } from '../../hooks/router/backends'
import type { Io } from '../../hooks/router/backends'
import type { Item } from './corpus'

/** What the scripted model answers for one prompt. */
export type StubAnswer = { route: RouteLabel; difficulty: RouteDifficulty; confidence?: number; specified?: 'clear' | 'vague' }
export type AnswerFor = (prompt: string) => StubAnswer | undefined

const USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

/** The label as the answer, keyed by what the classifier sees (the cut prompt); continuation and vague items answer `specified=vague`. */
export function oracle(items: readonly Item[]): AnswerFor {
  const byPrompt = new Map<string, StubAnswer>()
  for (const it of items) {
    const answer: StubAnswer =
      it.category !== null && it.difficulty !== null
        ? { route: it.category, difficulty: it.difficulty, specified: 'clear' }
        : { route: 'general', difficulty: 'low', specified: 'vague' }
    byPrompt.set(truncatePrompt(it.prompt), answer)
  }
  return p => byPrompt.get(truncatePrompt(p))
}

const reply = (status: number, body: unknown): HttpResponse => ({ status, ok: status >= 200 && status < 300, headers: {}, text: JSON.stringify(body) }) as HttpResponse

/** One probability per key: `p` on `choice`, the rest shared. */
function spread<K extends string>(keys: readonly K[], choice: K, p: number): Record<K, number> {
  const out = {} as Record<K, number>
  for (const k of keys) out[k] = k === choice ? p : (1 - p) / (keys.length - 1)
  return out
}

/** The message a request carries, per backend shape. */
function messageOf(url: string, init: HttpInit | undefined): string | undefined {
  const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: { content?: string }[]; state?: unknown }
  if (url === OLLAMA_URL) return body.messages?.[1]?.content
  const state = body.state
  if (typeof state === 'string') return state
  if (state !== null && typeof state === 'object') return (state as { message?: string }).message
  return undefined
}

/**
 * An Io answering all three steps: the Databricks token CLI, Jev (any URL but
 * Ollama's), Ollama and `complete` (haiku). An unknown prompt is a 500.
 * `now` advances `stepMs` per call, so latencies are deterministic.
 */
export function stubIo(answerFor: AnswerFor, opts: { stepMs?: number; haiku?: boolean } = {}): Io {
  let t = 0
  const step = opts.stepMs ?? 1
  return {
    now: async () => (t += step),
    sleep: async ms => {
      t += ms
    },
    timeout: p => p,
    env: async () => undefined,
    cwd: async () => undefined,
    loadBreakers: async () => undefined,
    saveBreakers: async () => undefined,
    ask: async () => {
      throw new Error('headless')
    },
    run: async () => ({ exitCode: 0, stdout: JSON.stringify({ access_token: 'stub-token' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false }),
    fetch: async (url, init) => {
      if (url === OLLAMA_TAGS_URL) return reply(200, { models: [] })
      const message = messageOf(url, init)
      const a = message === undefined ? undefined : answerFor(message)
      if (a === undefined) return reply(500, { error_code: 'UNKNOWN_PROMPT' })
      const p = a.confidence ?? 0.9
      const specified = a.specified ?? 'clear'
      if (url === OLLAMA_URL) {
        const content = { choice: a.route, probabilities: spread(LABELS, a.route, p), difficulty: a.difficulty, difficultyProbabilities: spread(DIFFICULTIES, a.difficulty, p), specified, specifiedConfidence: 0.9 }
        return reply(200, { message: { content: JSON.stringify(content) } })
      }
      const choice = (c: string, keys: readonly string[]) => ({ type: 'choice', choice: c, confidence: p, probabilities: spread(keys, c, p) })
      return reply(200, { answers: { route: choice(a.route, LABELS), difficulty: choice(a.difficulty, DIFFICULTIES), specified: { type: 'choice', choice: specified, confidence: 0.9 } } })
    },
    complete: async (req: ModelCompleteRequest): Promise<ModelCompleteResult> => {
      // An engine without `$.model.complete` throws a TypeError: the haiku step is then not configured.
      if (opts.haiku === false) throw new TypeError('$.model.complete is not a function')
      const m = /^<request[^>]*>\n([\s\S]*)\n<\/request>$/.exec(req.prompt)
      const a = m?.[1] === undefined ? undefined : answerFor(m[1])
      if (a === undefined) return { isAnswered: false, reason: 'api-error', status: 500, error: 'unknown_prompt', usage: USAGE } as ModelCompleteResult
      const p = a.confidence ?? 0.9
      const text = JSON.stringify({ route: a.route, confidence: p, difficulty: a.difficulty, difficultyConfidence: p, specified: a.specified ?? 'clear', specifiedConfidence: 0.9 })
      return { isAnswered: true, text, usage: USAGE } as ModelCompleteResult
    },
  }
}
