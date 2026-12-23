// The classifier benchmark's corpus: one hand-labeled prompt per JSONL line
// (bench/corpus/classify.jsonl). Pure: parsing and validation only, so both
// the Bun runner and the plugin's unit tests can use it.

import type { RouteDifficulty, RouteLabel } from '../../types'
import { MAX_PROMPT_CHARS, isDifficulty, isLabel, truncatePrompt } from '../../hooks/router/classify'

/**
 * The edge cases, scored apart from the core corpus:
 *
 * - continuation: an acknowledgement only ("ok", "oui vas-y"). `expect_skip`
 *   says whether skip.ts catches it before any classifier call; one that slips
 *   past must come back `specified=vague` (isClearPrompt false), so `task`
 *   mode commits nothing. No category or difficulty.
 * - vague: not an acknowledgement, but the goal or the target is missing.
 *   Must come back `specified=vague`. No category or difficulty.
 * - context: a follow-up that needs the conversation ("now do the same for
 *   the other file"), labeled with the answer the full context gives. The
 *   classifier sees the prompt alone, so these measure that gap.
 * - truncation: longer than MAX_PROMPT_CHARS, labeled with the true intent;
 *   `signal` is the phrase that carries the label and `survives` says whether
 *   it is inside the first MAX_PROMPT_CHARS characters the classifier sees.
 */
export type EdgeKind = 'continuation' | 'vague' | 'context' | 'truncation'
export const EDGE_KINDS: readonly EdgeKind[] = ['continuation', 'vague', 'context', 'truncation']

export type Item = {
  id: string
  prompt: string
  /** null for continuation and vague edge cases: they pick no cell. */
  category: RouteLabel | null
  difficulty: RouteDifficulty | null
  notes?: string
  edge_case?: EdgeKind
  /** continuation: whether skip.ts's isContinuation is expected to catch it. */
  expect_skip?: boolean
  /** truncation: the label-carrying phrase. */
  signal?: string
  /** truncation: whether `signal` is inside the classifier's cut. */
  survives?: boolean
}

/** A core item or one scored on a cell (context, truncation): category and difficulty set. */
export type LabeledItem = Item & { category: RouteLabel; difficulty: RouteDifficulty }

export const isLabeled = (it: Item): it is LabeledItem => it.category !== null && it.difficulty !== null
export const isCore = (it: Item): it is LabeledItem => it.edge_case === undefined && isLabeled(it)

const KEYS = new Set(['id', 'prompt', 'category', 'difficulty', 'notes', 'edge_case', 'expect_skip', 'signal', 'survives'])

export type Parsed = { items: Item[]; errors: string[] }

/** Parses and validates the JSONL text; each problem is one `line N: ...` error, and a bad line is left out. */
export function parseCorpus(text: string): Parsed {
  const items: Item[] = []
  const errors: string[] = []
  const ids = new Set<string>()
  const prompts = new Set<string>()
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return
    const at = `line ${i + 1}`
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      errors.push(`${at}: not JSON`)
      return
    }
    const problems = validate(raw)
    const o = raw as Record<string, unknown>
    if (problems.length === 0) {
      if (ids.has(o.id as string)) problems.push(`duplicate id ${String(o.id)}`)
      if (prompts.has(o.prompt as string)) problems.push('duplicate prompt')
    }
    if (problems.length > 0) {
      errors.push(...problems.map(p => `${at}: ${p}`))
      return
    }
    ids.add(o.id as string)
    prompts.add(o.prompt as string)
    items.push(o as Item)
  })
  return { items, errors }
}

function validate(raw: unknown): string[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return ['not an object']
  const o = raw as Record<string, unknown>
  const out: string[] = []
  for (const k of Object.keys(o)) if (!KEYS.has(k)) out.push(`unknown key ${k}`)
  if (typeof o.id !== 'string' || o.id.trim() === '') out.push('id: a non-empty string')
  if (typeof o.prompt !== 'string' || o.prompt.trim() === '') out.push('prompt: a non-empty string')
  if (o.notes !== undefined && typeof o.notes !== 'string') out.push('notes: a string')
  const edge = o.edge_case
  if (edge !== undefined && !(EDGE_KINDS as readonly unknown[]).includes(edge)) out.push(`edge_case: one of ${EDGE_KINDS.join(', ')}`)
  const unlabeled = edge === 'continuation' || edge === 'vague'
  if (unlabeled) {
    if (o.category !== null || o.difficulty !== null) out.push(`${String(edge)}: category and difficulty are null`)
  } else {
    if (!isLabel(o.category)) out.push('category: fast, general, reasoning or coding')
    if (!isDifficulty(o.difficulty)) out.push('difficulty: low, medium or high')
  }
  if (edge === 'continuation' && typeof o.expect_skip !== 'boolean') out.push('continuation: expect_skip is a boolean')
  if (edge !== 'continuation' && o.expect_skip !== undefined) out.push('expect_skip: continuation only')
  if (edge === 'truncation') {
    const prompt = typeof o.prompt === 'string' ? o.prompt : ''
    if (prompt.length <= MAX_PROMPT_CHARS) out.push(`truncation: the prompt must be longer than ${MAX_PROMPT_CHARS} chars`)
    if (typeof o.signal !== 'string' || !prompt.includes(o.signal)) out.push('truncation: signal is a phrase of the prompt')
    else if (typeof o.survives !== 'boolean') out.push('truncation: survives is a boolean')
    else if (truncatePrompt(prompt).includes(o.signal) !== o.survives) out.push(`truncation: survives is ${String(o.survives)} but the cut says otherwise`)
  } else if (o.signal !== undefined || o.survives !== undefined) {
    out.push('signal and survives: truncation only')
  }
  return out
}

export type Counts = { total: number; core: number; byCell: Record<string, number>; byEdge: Record<string, number> }

/** How many items there are: per cell of the core corpus, per edge kind. */
export function countCorpus(items: readonly Item[]): Counts {
  const byCell: Record<string, number> = {}
  const byEdge: Record<string, number> = {}
  let core = 0
  for (const it of items) {
    if (it.edge_case !== undefined) byEdge[it.edge_case] = (byEdge[it.edge_case] ?? 0) + 1
    else if (isLabeled(it)) {
      core++
      const cell = `${it.category}/${it.difficulty}`
      byCell[cell] = (byCell[cell] ?? 0) + 1
    }
  }
  return { total: items.length, core, byCell, byEdge }
}
