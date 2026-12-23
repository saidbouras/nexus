// Track 1 benchmark: the router's classifier accuracy, offline (the labels are
// in the corpus; no model grades anything). Runs with Bun, outside Claude Code:
//
//   mise exec bun@1.4.5 -- bun bench/run-classify.ts [options]
//
// Options:
//   --backends auto|stub|jev,haiku,local   default auto: every configured real step; none -> stub only
//   --profile anthropic|databricks         the route matrix the cost comparison uses (default anthropic)
//   --timeout-ms N                         per-call deadline (default: the router's own, jev 2.5s, haiku/local 4s)
//   --limit N                              the first N items only (a quick look)
//   --out PATH                             default bench/results/classify-<date>.json
//   --check                                validate the corpus and the skip expectations, then exit
//
// Environment (each optional; a step whose settings are missing is reported "not configured"):
//   NEXUS_BENCH_JEV_URL, NEXUS_BENCH_JEV_MODEL, NEXUS_BENCH_DATABRICKS_PROFILE, DATABRICKS_TOKEN   jev through a Databricks gateway
//   TYPESAFE_API_KEY                                                                               jev direct (unverified API)
//   ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, NEXUS_BENCH_HAIKU_MODEL         haiku over the Messages API
//   NEXUS_BENCH_LOCAL_MODEL                                                                        local: the Ollama model (localhost:11434)
//
// Exit 1 when the corpus is invalid or the stub self-check is not 100%.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { JEV_MODEL, PROFILE_HAIKU, PROFILE_ROUTES, STEPS } from '../hooks/router/classify'
import type { Profile, StepName } from '../hooks/router/classify'
import { isContinuation } from '../hooks/router/skip'
import { countCorpus, parseCorpus } from './lib/corpus'
import type { Item } from './lib/corpus'
import { realIo } from './lib/io'
import { formatReport, score, scoreSkip } from './lib/metrics'
import type { BackendReport } from './lib/metrics'
import { benchConfig, runBackend } from './lib/run'
import type { Outcome } from './lib/run'
import { oracle, stubIo } from './lib/stub'

declare const process: { env: Record<string, string | undefined>; argv: string[]; exit(code: number): never; stderr: { write(s: string): void } }
declare const Bun: { version: string } | undefined

const ROOT = join(import.meta.dir, '..')
const CORPUS = join(ROOT, 'bench/corpus/classify.jsonl')

type Args = { backends: string; profile: Profile; timeoutMs: number; limit: number; out: string | undefined; check: boolean }

function parseArgs(argv: readonly string[]): Args {
  const a: Args = { backends: 'auto', profile: 'anthropic', timeoutMs: 0, limit: 0, out: undefined, check: false }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const v = () => argv[++i] ?? ''
    if (k === '--backends') a.backends = v()
    else if (k === '--profile') a.profile = v() === 'databricks' ? 'databricks' : 'anthropic'
    else if (k === '--timeout-ms') a.timeoutMs = Number(v()) || 0
    else if (k === '--limit') a.limit = Number(v()) || 0
    else if (k === '--out') a.out = v()
    else if (k === '--check') a.check = true
    else throw new Error(`unknown option ${k}`)
  }
  return a
}

/** The router options for the bench, from the environment; never written out (the URL and the profile name stay private). */
function routerOptions(args: Args): Record<string, unknown> {
  const env = process.env
  return {
    profile: args.profile,
    jevUrl: env.NEXUS_BENCH_JEV_URL ?? '',
    jevModel: env.NEXUS_BENCH_JEV_MODEL ?? '',
    databricksProfile: env.NEXUS_BENCH_DATABRICKS_PROFILE ?? '',
    // Outside Claude Code there is no alias resolution: `haiku` needs a full id.
    haikuModel: env.NEXUS_BENCH_HAIKU_MODEL ?? (args.profile === 'anthropic' ? PROFILE_ROUTES.anthropic.fast.low.model : PROFILE_HAIKU.databricks),
    ...(env.NEXUS_BENCH_LOCAL_MODEL ? { localModel: env.NEXUS_BENCH_LOCAL_MODEL } : {}),
    timeoutMs: args.timeoutMs,
    labels: true,
  }
}

/** Model ids only; a URL, a host or a profile name is never recorded. */
function modelOf(step: StepName | 'stub', options: Record<string, unknown>): string {
  const cfg = benchConfig(step === 'stub' ? 'haiku' : step, options)
  if (step === 'jev') return cfg.jevModel || (cfg.jevUrl ? JEV_MODEL.gateway : JEV_MODEL.direct)
  if (step === 'haiku') return cfg.haikuModel
  if (step === 'local') return cfg.localModel
  return 'oracle (corpus labels)'
}

/** URLs out of an error summary: a gateway host is private. */
const scrub = (o: Outcome): Outcome => (o.error ? { ...o, error: o.error.replace(/https?:\/\/\S+/g, '<url>') } : o)

const today = () => new Date().toISOString().slice(0, 10)
const log = (s: string) => process.stderr.write(`${s}\n`)

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  const { items: all, errors } = parseCorpus(readFileSync(CORPUS, 'utf8'))
  if (errors.length > 0) {
    log(`corpus: ${errors.length} problem(s):\n  ${errors.join('\n  ')}`)
    return 1
  }
  const items = args.limit > 0 ? all.slice(0, args.limit) : all
  const counts = countCorpus(all)
  const options = routerOptions(args)
  const cfg = benchConfig('haiku', options)
  const skip = scoreSkip(items, it => isContinuation(it.prompt, cfg.continuationPhrases))
  console.log(`corpus: ${counts.total} prompts · core ${counts.core} over ${Object.keys(counts.byCell).length} cells · edge cases ${JSON.stringify(counts.byEdge)}`)
  console.log(`skip.ts: ${skip.asExpected}/${skip.continuations} continuation edge cases as expected${skip.mismatches.length ? ` (mismatch: ${skip.mismatches.join(', ')})` : ''} · core prompts skipped: ${skip.coreSkipped.length}`)
  if (args.check) return skip.mismatches.length === 0 && skip.coreSkipped.length === 0 ? 0 : 1

  const requested: (StepName | 'stub')[] =
    args.backends === 'auto' ? [...STEPS] : args.backends === 'stub' ? ['stub'] : (args.backends.split(',').map(s => s.trim()) as (StepName | 'stub')[])
  const routes = PROFILE_ROUTES[args.profile]
  const clock = () => performance.now()
  const io = realIo({ databricksToken: process.env.DATABRICKS_TOKEN?.trim() || undefined })
  const status: Record<string, string> = {}
  const attempted: string[] = []
  const reports: BackendReport[] = []
  const outcomes: Record<string, Outcome[]> = {}

  const runOne = async (name: StepName | 'stub') => {
    attempted.push(name)
    if (name !== 'stub' && !(STEPS as readonly string[]).includes(name)) {
      status[name] = 'unknown backend'
      return
    }
    const step: StepName = name === 'stub' ? 'haiku' : name
    const stepCfg = benchConfig(step, options)
    log(`${name}: running (${modelOf(name, options)})`)
    const out = await runBackend(name === 'stub' ? stubIo(oracle(all)) : io, stepCfg, step, items, clock, (done, total, last) => {
      if (done % 20 === 0 || done === total) log(`  ${name}: ${done}/${total}${last.error ? ` (last: ${last.error})` : ''}`)
    })
    if (out === undefined) {
      status[name] = 'not configured'
      log(`${name}: not configured, skipped`)
      return
    }
    status[name] = 'ran'
    outcomes[name] = out.map(scrub)
    reports.push(score(name, items, outcomes[name] as Outcome[], routes))
  }

  for (const name of requested) await runOne(name)
  // Nothing real to run (CI without secrets): the stub run still proves the harness.
  if (args.backends === 'auto' && reports.length === 0) await runOne('stub')

  const result = {
    track: 'classify',
    date: new Date().toISOString(),
    runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : 'unknown',
    corpus: counts,
    settings: { profile: args.profile, minConfidence: cfg.minConfidence, clearConfidence: cfg.clearConfidence, timeoutMs: args.timeoutMs || 'router default', limit: args.limit || undefined },
    backends: Object.fromEntries(attempted.map(n => [n, { status: status[n] as string, ...(status[n] === 'unknown backend' ? {} : { model: modelOf(n as StepName | 'stub', options) }) }])),
    skip,
    reports,
    outcomes,
  }
  const outPath = args.out ?? join(ROOT, `bench/results/classify-${today()}.json`)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`)

  console.log(`backends: ${Object.entries(result.backends).map(([n, b]) => `${n} ${b.status}`).join(' · ')}`)
  for (const r of reports) console.log(`\n${formatReport(r)}`)
  console.log(`\nresults: ${outPath}`)

  const stub = reports.find(r => r.backend === 'stub')
  if (stub && (stub.routed.cell !== 1 || stub.failures > 0)) {
    log('stub self-check failed: the oracle run must score 100% with no failure')
    return 1
  }
  return skip.mismatches.length === 0 ? 0 : 1
}

main().then(
  code => process.exit(code),
  err => {
    log(`run-classify: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  },
)
