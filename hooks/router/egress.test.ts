import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { ModelCompleteResult, On } from 'claude-code'

import { Consent, runChain } from './consent'
import { Breakers, OllamaProbe, TimeoutError, TokenCache } from './backends'
import type { Io } from './backends'
import { PROFILE_ROUTES, readConfig } from './classify'
import { ancestors, egressOf, expandPattern, globToRegExp, isLoopback, localOnlyIo, matchesPath, parsePaths } from './egress'

const GATEWAY = 'https://example-workspace.cloud.databricks.com/ai-gateway/typesafe/v1/systemone'
const TAGS = 'http://localhost:11434/api/tags'
const OLLAMA = 'http://localhost:11434/api/chat'
const SECRET_REPO = '/Users/dev/work/secret-repo'
const API_KEY = 'ts-secret-key-123456'

type Reply = { status: number; ok: boolean; headers: Record<string, string>; text: string }
const ok = (text: string): Reply => ({ status: 200, ok: true, headers: {}, text })
const fail = (status: number): Reply => ({ status, ok: false, headers: {}, text: '{}' })
const OLLAMA_ANSWER = ok(
  JSON.stringify({
    message: { content: JSON.stringify({ choice: 'coding', probabilities: { coding: 0.9, general: 0.1 }, difficulty: 'high', difficultyProbabilities: { high: 0.9, medium: 0.1 } }) },
  }),
)
const JEV_ANSWER = ok(JSON.stringify({ answers: { route: { type: 'choice', choice: 'fast', confidence: 1, probabilities: { fast: 1 } } } }))
const HAIKU_ANSWER: ModelCompleteResult = {
  isAnswered: true,
  text: '{"route":"fast","confidence":1}',
  usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
}

// ---------------------------------------------------------------- globs

describe('egress: glob matching', () => {
  const cases: [cwd: string, pattern: string, home: string | undefined, matches: boolean][] = [
    // an exact directory covers itself and its subtree, nothing beside it
    [SECRET_REPO, SECRET_REPO, undefined, true],
    [`${SECRET_REPO}/src/main`, SECRET_REPO, undefined, true],
    ['/Users/dev/work/secret-repo-2', SECRET_REPO, undefined, false],
    ['/Users/dev/work', SECRET_REPO, undefined, false],
    // a trailing /** is the directory and its subtree
    [SECRET_REPO, '/Users/dev/work/secret-repo/**', undefined, true],
    [`${SECRET_REPO}/a/b`, '/Users/dev/work/secret-repo/**', undefined, true],
    ['/Users/dev/work/other', '/Users/dev/work/secret-repo/**', undefined, false],
    // * stays within one name, ** spans directories
    ['/Users/dev/work/client-a/api', '/Users/dev/work/client-*', undefined, true],
    ['/Users/dev/work/clients/a', '/Users/dev/work/client-*', undefined, false],
    ['/Users/dev/work/x/y/internal-tools', '/Users/dev/**/internal-*', undefined, true],
    ['/Users/dev/internal-tools', '/Users/dev/**/internal-*', undefined, true],
    ['/Users/dev/work/public', '/Users/dev/**/internal-*', undefined, false],
    ['/Users/dev/work/ab', '/Users/dev/work/a?', undefined, true],
    ['/Users/dev/work/abc', '/Users/dev/work/a?', undefined, false],
    // a relative pattern matches at any depth, on whole names
    ['/Users/dev/projects/ratp/core', 'ratp/core', undefined, true],
    ['/Users/dev/projects/ratp/core/sub', 'ratp', undefined, true],
    ['/Users/dev/projects/myratp', 'ratp', undefined, false],
    // ~ is the home directory; without one a ~ pattern matches nothing (egressOf closes it)
    ['/Users/dev/work/secret-repo/x', '~/work/secret-repo', '/Users/dev', true],
    ['/Users/other/work/secret-repo', '~/work/secret-repo', '/Users/dev', false],
    ['/Users/dev/work/secret-repo', '~/work/secret-repo', undefined, false],
    // case and slashes: a case-insensitive disk, Windows separators, trailing slashes
    ['/users/DEV/Work/Secret-Repo', SECRET_REPO, undefined, true],
    ['C:\\Users\\dev\\secret', 'c:/users/dev/secret', undefined, true],
    [`${SECRET_REPO}/`, `${SECRET_REPO}//`, undefined, true],
    // regex characters are literal
    ['/srv/a+b', '/srv/a+b', undefined, true],
    ['/srv/aab', '/srv/a+b', undefined, false],
    ['/srv/a.b', '/srv/a.b', undefined, true],
    ['/srv/axb', '/srv/a.b', undefined, false],
    // everything
    ['/anything/at/all', '/**', undefined, true],
    ['/anything/at/all', '**', undefined, true],
  ]
  for (const [cwd, pattern, home, matches] of cases) {
    test(`${matches ? 'matches' : 'does not match'}: ${cwd} ~ ${pattern}${home ? ` (HOME ${home})` : ''}`, () => {
      expect(matchesPath(cwd, pattern, home)).toBe(matches)
    })
  }

  test('globToRegExp: the pieces', () => {
    expect(globToRegExp('/a/*/c').test('/a/b/c')).toBe(true)
    expect(globToRegExp('/a/*/c').test('/a/b/x/c')).toBe(false)
    expect(globToRegExp('/a/**/c').test('/a/c')).toBe(true)
    expect(globToRegExp('/a/**/c').test('/a/b/x/c')).toBe(true)
    expect(globToRegExp('/a/**c').test('/a/b/xc')).toBe(true)
  })

  test('expandPattern and ancestors', () => {
    expect(expandPattern('~', '/home/me')).toBe('/home/me')
    expect(expandPattern('~/x/**', '/home/me/')).toBe('/home/me/x')
    expect(expandPattern('~/x', undefined)).toBeUndefined()
    expect(expandPattern('x/y', undefined)).toBe('**/x/y')
    expect(ancestors('/a/b')).toEqual(['/a/b', '/a', '/'])
  })

  test('parsePaths: a comma or newline list, or an array; trimmed, deduplicated', () => {
    expect(parsePaths(' ~/a/** , /b,\n/b ,, ')).toEqual(['~/a/**', '/b'])
    expect(parsePaths(['/x', 3, ' /y '])).toEqual(['/x', '/y'])
    expect(parsePaths(undefined)).toEqual([])
    expect(parsePaths('')).toEqual([])
    expect(readConfig({}).localOnlyPaths).toEqual([])
    expect(readConfig({ localOnlyPaths: '/a, /b' }).localOnlyPaths).toEqual(['/a', '/b'])
  })

  test('isLoopback: localhost, 127.0.0.1 and ::1 only', () => {
    expect(isLoopback(OLLAMA)).toBe(true)
    expect(isLoopback('http://127.0.0.1:11434/api/chat')).toBe(true)
    expect(isLoopback('http://[::1]:11434/')).toBe(true)
    expect(isLoopback('http://localhost')).toBe(true)
    expect(isLoopback(GATEWAY)).toBe(false)
    expect(isLoopback('http://localhost.evil.example/')).toBe(false)
    expect(isLoopback('http://evil.example/?u=http://localhost')).toBe(false)
    expect(isLoopback('http://localhost@evil.example/')).toBe(false)
  })
})

// ---------------------------------------------------------------- a fake Io

/**
 * A fake Io whose every way off the machine is a recorded violation: a fetch
 * to anything but loopback, a model completion (haiku), a process (the
 * Databricks token CLI). Jev and haiku are fully configured and would answer,
 * so a hole in the enforcement shows up as a violation, never as a skip.
 */
function fakeIo(opts: { cwd: string | undefined | Error; home?: string; isOllamaUp: boolean; ollama?: () => Reply; ask?: string }) {
  const violations: string[] = []
  const fetched: string[] = []
  const asked: string[] = []
  const io: Io = {
    fetch: async url => {
      fetched.push(url)
      if (!isLoopback(url)) {
        violations.push(`fetch ${url}`)
        return JEV_ANSWER
      }
      if (url === TAGS) {
        if (!opts.isOllamaUp) throw new Error('connection refused')
        return ok('{"models":[]}')
      }
      if (!opts.isOllamaUp) throw new Error('connection refused')
      return (opts.ollama ?? (() => OLLAMA_ANSWER))()
    },
    run: async argv => {
      violations.push(`run ${argv.join(' ')}`)
      return { exitCode: 0, stdout: '{"access_token":"tok"}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    },
    now: async () => 1_000,
    sleep: async () => undefined,
    loadBreakers: async () => undefined,
    saveBreakers: async () => undefined,
    timeout: async p => p,
    env: async name => (name === 'HOME' ? opts.home : name === 'TYPESAFE_API_KEY' ? API_KEY : undefined),
    complete: async () => {
      violations.push('model.complete')
      return HAIKU_ANSWER
    },
    ask: async q => {
      asked.push(q)
      if (opts.ask === undefined) throw new Error('dismissed')
      return opts.ask
    },
    cwd: async () => {
      if (opts.cwd instanceof Error) throw opts.cwd
      return opts.cwd
    },
  }
  return { io, violations, fetched, asked }
}

const steps = () => ({ tokens: new TokenCache(), ollama: new OllamaProbe(), hasModelApi: true, breakers: new Breakers() })
const ASK = { message: 'Refactor the payment service', channel: 'claude-code main loop' }
// Every setting that could send the prompt elsewhere: both jev routes configured, haiku, a fallback without asking.
const OPEN_CHAINS = ['jev,haiku,local', 'haiku,jev,local', 'jev,haiku', 'haiku', 'jev', 'local,jev,haiku']
const POLICIES = ['ask', 'auto', 'never'] as const

describe('egress: runChain never leaves the machine under a localOnlyPaths match', () => {
  for (const chain of OPEN_CHAINS) {
    for (const fallbackPolicy of POLICIES) {
      for (const isOllamaUp of [true, false]) {
        test(`chain ${chain}, fallback ${fallbackPolicy}, Ollama ${isOllamaUp ? 'up' : 'down'}`, async () => {
          const cfg = readConfig({ chain, fallbackPolicy, jevUrl: GATEWAY, localOnlyPaths: '~/work/secret-*/**' })
          const f = fakeIo({ cwd: `${SECRET_REPO}/src`, home: '/Users/dev', isOllamaUp, ask: 'Use haiku for the rest of this session' })
          const consent = new Consent()
          // A session preference set before (another directory, a consent answer) is no way out either.
          consent.preferred = 'haiku'
          const d = await runChain(f.io, cfg, PROFILE_ROUTES.anthropic, steps(), consent, ASK)
          expect(f.violations).toEqual([])
          expect(f.fetched.every(isLoopback)).toBe(true)
          expect(f.asked).toEqual([])
          if (isOllamaUp) expect(d).toMatchObject({ backend: 'local', route: 'coding', difficulty: 'high' })
          else expect(d).toBeUndefined()
        })
      }
    }
  }

  test('a failing local step fails open: unrouted, no fallback, no dialog, whatever the policy', async () => {
    for (const fallbackPolicy of POLICIES) {
      for (const reply of [() => fail(500), () => ok('<html>'), () => { throw new TimeoutError(4000) }]) {
        const cfg = readConfig({ chain: 'local,jev,haiku', fallbackPolicy, jevUrl: GATEWAY, localOnlyPaths: SECRET_REPO })
        const f = fakeIo({ cwd: SECRET_REPO, isOllamaUp: true, ollama: reply, ask: 'Use jev this time' })
        const consent = new Consent()
        const d = await runChain(f.io, cfg, PROFILE_ROUTES.anthropic, steps(), consent, ASK)
        expect(d).toBeUndefined()
        expect(f.violations).toEqual([])
        expect(f.asked).toEqual([])
        expect(consent.lastFailure?.step).toBe('local')
      }
    }
  })

  test('an unknown working directory counts as local only (closed, not open)', async () => {
    for (const cwd of [undefined, '', new Error('no session')]) {
      const cfg = readConfig({ chain: 'jev,haiku', fallbackPolicy: 'auto', jevUrl: GATEWAY, localOnlyPaths: '/somewhere/else' })
      const f = fakeIo({ cwd, isOllamaUp: false })
      expect(await runChain(f.io, cfg, PROFILE_ROUTES.anthropic, steps(), new Consent(), ASK)).toBeUndefined()
      expect(f.violations).toEqual([])
    }
  })

  test('a ~ pattern with no HOME to expand it counts as local only', async () => {
    const cfg = readConfig({ chain: 'jev', jevUrl: GATEWAY, localOnlyPaths: '~/secret' })
    const f = fakeIo({ cwd: '/elsewhere', home: undefined, isOllamaUp: false })
    expect(await egressOf(f.io, cfg)).toEqual({ localOnly: true, why: 'HOME unknown for a ~ pattern' })
    expect(await runChain(f.io, cfg, PROFILE_ROUTES.anthropic, steps(), new Consent(), ASK)).toBeUndefined()
    expect(f.violations).toEqual([])
  })

  // The control: the same fake Io catches egress when nothing is enforced, so the tests above can fail.
  test('control: outside every pattern the configured chain runs (and the fake Io sees it)', async () => {
    const cfg = readConfig({ chain: 'jev,haiku,local', jevUrl: GATEWAY, localOnlyPaths: '~/work/secret-*' })
    const f = fakeIo({ cwd: '/Users/dev/work/public-repo', home: '/Users/dev', isOllamaUp: true })
    const d = await runChain(f.io, cfg, PROFILE_ROUTES.anthropic, steps(), new Consent(), ASK)
    expect(d).toMatchObject({ backend: 'jev' })
    expect(f.violations).toContain(`fetch ${GATEWAY}`)
  })

  test('control: no localOnlyPaths, no enforcement and no read of the directory', async () => {
    const cfg = readConfig({ chain: 'haiku' })
    let reads = 0
    const f = fakeIo({ cwd: SECRET_REPO, isOllamaUp: false })
    const io = { ...f.io, cwd: async () => (reads++, SECRET_REPO) }
    expect(await egressOf(io, cfg)).toEqual({ localOnly: false })
    expect(await runChain(io, cfg, PROFILE_ROUTES.anthropic, steps(), new Consent(), ASK)).toMatchObject({ backend: 'haiku' })
    expect(reads).toBe(0)
  })

  test('localOnlyIo: loopback passes, everything else rejects', async () => {
    const f = fakeIo({ cwd: SECRET_REPO, isOllamaUp: true })
    const io = localOnlyIo(f.io)
    await expect(io.fetch(TAGS)).resolves.toMatchObject({ ok: true })
    await expect(io.fetch(GATEWAY)).rejects.toThrow(/egress blocked/)
    await expect(io.complete({ model: 'haiku', prompt: 'x' } as never)).rejects.toThrow(/egress blocked/)
    await expect(io.run(['databricks', 'auth', 'token'])).rejects.toThrow(/egress blocked/)
    expect(f.violations).toEqual([])
  })
})

// ---------------------------------------------------------------- the whole plugin

/**
 * The engine beneath the plugin, as register.test.ts builds it, with every way
 * off the machine recorded as a violation: an HTTP request to anything but
 * loopback, a `$.model.complete` call, a process run. Jev (gateway and API
 * key) and haiku are configured and would answer.
 */
function world(on: On, opts: { cwd?: string; isOllamaUp: boolean }) {
  mock.clock(on, { now: 1_000 })
  mock.env(on, { TYPESAFE_API_KEY: API_KEY, HOME: '/Users/dev' })
  if (opts.cwd !== undefined) on('session.cwd', async () => ({ value: opts.cwd as string }))
  const violations: string[] = []
  const urls: string[] = []
  on('http.fetch', async (_$, e) => {
    urls.push(e.url)
    if (!isLoopback(e.url)) {
      violations.push(`fetch ${e.url}`)
      return { value: JEV_ANSWER }
    }
    if (!opts.isOllamaUp) return { deny: 'connection refused' }
    return { value: e.url === TAGS ? ok('{"models":[]}') : OLLAMA_ANSWER }
  })
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'printenv') return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    violations.push(`run ${e.argv.join(' ')}`)
    return { value: { exitCode: 0, stdout: '{"access_token":"tok"}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.complete', async () => {
    violations.push('model.complete')
    return { value: HAIKU_ANSWER }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async () => {
    violations.push('consent dialog')
    throw new Error('dismissed')
  })
  const sets: { key: string; value: unknown }[] = []
  on('state.set', async (_$, e, next) => (sets.push({ key: String(e.key), value: e.value }), next(e)))
  on('ui.status', async () => ({ value: undefined }))
  on('command.register', async (_$, e) => ({ value: { command: e.name } }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, ...(e.context ? { context: e.context } : {}) }))
  const sent: string[] = []
  on('turn.step', async function* (_$, e) {
    sent.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  let agents = 0
  on('agent.spawn', async (_$, e) => ({ model: e.model ?? 'session-model', agentId: `agent${++agents}` }))
  return { violations, urls, sets, sent }
}

async function drain(stream: AsyncGenerator<unknown, unknown> & { result: Promise<unknown> }) {
  for await (const _chunk of stream) {
    // read to the end
  }
  return stream.result
}

/** A session: start, two main-loop prompts, a spawn and a subagent's own turn. */
async function session($: Engine) {
  await $.session.start({ cwd: SECRET_REPO, surface: 'terminal', isInteractive: true })
  for (const [i, text] of ['Refactor the payment service', 'Now port the ledger module to the new API'].entries()) {
    await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
    await $.turn.start({ text, turnId: `t${i}` })
    await drain($.turn.step({ turnId: `t${i}`, index: 0, model: 'session-model', effort: 'medium', messageCount: 1 }))
  }
  await $.agent.spawn({
    prompt: 'Write the migration for the ledger tables',
    description: 'migration',
    subagentType: 'general-purpose',
    tool_use_id: 'toolu_1',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'session-model',
    background: false,
    fork: false,
  } as never)
  await $.turn.start({ text: 'a follow-up for the subagent', turnId: 's1', agentId: 'agent1' })
  await drain($.turn.step({ turnId: 's1', index: 0, model: 'session-model', effort: 'medium', messageCount: 3, agentId: 'agent1' }))
}

const command = (args: string) => ({ command: 'route', args, origin: { kind: 'user' }, presentation: { isFullscreen: false, columns: 120 } }) as never
const ENFORCED = { jevUrl: GATEWAY, chain: 'jev,haiku,local', localOnlyPaths: '/tmp/unrelated, ~/work/secret-repo/**' }

describe('egress: the plugin, end to end', () => {
  for (const fallbackPolicy of POLICIES) {
    for (const routeMainLoop of ['task', 'every-turn', 'adaptive']) {
      test(`Ollama up, ${fallbackPolicy}, ${routeMainLoop}: every classification is local, nothing leaves`, { options: { ...ENFORCED, fallbackPolicy, routeMainLoop } }, async ($, on) => {
        const w = world(on, { cwd: `${SECRET_REPO}/services/payments`, isOllamaUp: true })
        await session($)
        expect(w.violations).toEqual([])
        expect(w.urls.length).toBeGreaterThan(0)
        expect(w.urls.every(isLoopback)).toBe(true)
        expect(w.urls).toContain(OLLAMA)
      })
    }

    test(`Ollama down, ${fallbackPolicy}: fails open, unrouted, nothing leaves`, { options: { ...ENFORCED, fallbackPolicy } }, async ($, on) => {
      const w = world(on, { cwd: SECRET_REPO, isOllamaUp: false })
      await session($)
      expect(w.violations).toEqual([])
      expect(w.urls.every(isLoopback)).toBe(true)
      expect(w.sent.every(m => m === 'session-model')).toBe(true)
    })
  }

  test('no session.cwd answer: local only (closed)', { options: { ...ENFORCED, fallbackPolicy: 'auto' } }, async ($, on) => {
    const w = world(on, { isOllamaUp: false })
    await session($)
    expect(w.violations).toEqual([])
  })

  test('the HUD state and /route status say local only', { options: ENFORCED }, async ($, on) => {
    const w = world(on, { cwd: SECRET_REPO, isOllamaUp: true })
    await $.session.start({ cwd: SECRET_REPO, surface: 'terminal', isInteractive: true })
    // published at session start, before any classification
    expect(w.sets.filter(s => s.key === 'routerEgress')).toEqual([{ key: 'routerEgress', value: { mode: 'local-only', why: 'cwd matches ~/work/secret-repo/**' } }])
    const status = (await $.command.run(command('status'))) as { text: string }
    expect(status.text).toMatch(/^chain: local \(qwen3\.6:35b-a3b\) \(local only: jev and haiku are never called; configured chain jev,haiku,local\)$/m)
    expect(status.text).toMatch(/^egress: local only · cwd matches ~\/work\/secret-repo\/\*\* · a failed local step leaves the request unrouted$/m)
    expect(w.violations).toEqual([])
  })

  test('control: outside the patterns the plugin calls jev (the harness sees egress)', { options: ENFORCED }, async ($, on) => {
    const w = world(on, { cwd: '/Users/dev/work/public-repo', isOllamaUp: true })
    await session($)
    expect(w.violations).toContain(`fetch ${GATEWAY}`)
    expect(w.sets.some(s => s.key === 'routerEgress')).toBe(false)
    const status = (await $.command.run(command('status'))) as { text: string }
    expect(status.text).toContain('egress: open · cwd matches no localOnlyPaths pattern (2)')
  })

  test('control: without localOnlyPaths, /route status has no egress line', { options: { jevUrl: GATEWAY } }, async ($, on) => {
    world(on, { cwd: SECRET_REPO, isOllamaUp: true })
    const status = (await $.command.run(command('status'))) as { text: string }
    expect(status.text).not.toContain('egress:')
  })
})
