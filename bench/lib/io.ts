// A real `Io` outside Claude Code, for the Bun runner: fetch, a child process
// for `databricks auth token`, the environment, and `complete` (the haiku
// step) over the Anthropic Messages API. Inside Claude Code the router builds
// its Io over `$` (register.ts ioOf); here nothing is sandboxed.
//
// Secrets stay in memory: none is printed, written or put in an error.

import { execFile } from 'node:child_process'
import type { HttpResponse, ModelCompleteRequest, ModelCompleteResult } from 'claude-code'
import { TimeoutError } from '../../hooks/router/backends'
import type { Io } from '../../hooks/router/backends'

declare const process: { env: Record<string, string | undefined> }

const ANTHROPIC_VERSION = '2023-06-01'
const USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

/** Messages API `complete`: undefined without ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN (the haiku step is then not configured). */
function anthropicComplete(env: Record<string, string | undefined>): Io['complete'] | undefined {
  const key = env.ANTHROPIC_API_KEY?.trim()
  const bearer = env.ANTHROPIC_AUTH_TOKEN?.trim()
  if (!key && !bearer) return undefined
  const base = (env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '')
  return async (req: ModelCompleteRequest): Promise<ModelCompleteResult> => {
    let res: Response
    try {
      res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': ANTHROPIC_VERSION,
          ...(key ? { 'x-api-key': key } : { authorization: `Bearer ${bearer}` }),
        },
        body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens ?? 256, system: req.system, messages: [{ role: 'user', content: req.prompt }] }),
        signal: AbortSignal.timeout(req.timeoutMs ?? 30_000),
      })
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { isAnswered: false, reason: 'aborted', usage: USAGE } as ModelCompleteResult
      return { isAnswered: false, reason: 'api-error', status: null, error: 'network', usage: USAGE } as ModelCompleteResult
    }
    const body = (await res.json().catch(() => ({}))) as { content?: { type?: string; text?: string }[]; usage?: Record<string, number>; error?: { type?: string } }
    if (!res.ok) return { isAnswered: false, reason: 'api-error', status: res.status, error: body.error?.type ?? 'error', usage: USAGE } as ModelCompleteResult
    const text = (body.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('')
    return { isAnswered: true, text, usage: { ...USAGE, ...body.usage } } as ModelCompleteResult
  }
}

export type RealIoOptions = {
  /** Answers `databricks auth token` with this token instead of running the CLI (CI: a PAT or an M2M token in a secret). */
  databricksToken?: string
}

export function realIo(opts: RealIoOptions = {}): Io {
  const env = process.env
  const complete = anthropicComplete(env)
  return {
    now: async () => Date.now(),
    sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
    cwd: async () => process.cwd(),
    loadBreakers: async () => undefined,
    saveBreakers: async () => undefined,
    timeout: <T>(p: Promise<T>, ms: number) =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new TimeoutError(ms)), ms)
        p.then(
          v => (clearTimeout(timer), resolve(v)),
          err => (clearTimeout(timer), reject(err)),
        )
      }),
    env: async name => env[name],
    ask: async () => {
      throw new Error('headless: no consent dialog in the benchmark')
    },
    fetch: async (url, init) => {
      const res = await fetch(url, { method: init?.method ?? 'GET', headers: init?.headers as Record<string, string> | undefined, body: init?.body as string | undefined })
      const headers: Record<string, string> = {}
      res.headers.forEach((v, k) => (headers[k] = v))
      return { status: res.status, ok: res.ok, headers, text: await res.text() } as HttpResponse
    },
    run: async (argv, init) => {
      const [cmd, ...args] = argv
      if (opts.databricksToken && cmd === 'databricks' && args[0] === 'auth' && args[1] === 'token') {
        return { exitCode: 0, stdout: JSON.stringify({ access_token: opts.databricksToken }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      }
      return new Promise(resolve => {
        execFile(cmd ?? '', args, { timeout: init?.timeoutMs ?? 10_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
          const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr), isStdoutTruncated: false, isStderrTruncated: false })
        })
      })
    },
    complete:
      complete ??
      (async () => {
        // What an engine without `$.model.complete` does: backends.ts reads it as "haiku not configured".
        throw new TypeError('no ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN')
      }),
  }
}
