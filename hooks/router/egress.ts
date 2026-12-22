// Per-repo egress enforcement. A session whose working directory falls under
// a `localOnlyPaths` glob classifies with the local step (Ollama on
// localhost) only: jev and haiku are never called, whatever `chain`,
// `fallbackPolicy` or a consent answer say, and a failed local step leaves the
// request unrouted instead of falling through. runChain decides this before it
// reads any other setting and hands the steps an Io that cannot reach past
// localhost. When the directory cannot be told, the session counts as local
// only (closed, not open). Pure, apart from the two reads in egressOf.

import type { Io } from './backends'
import type { RouterConfig, StepName } from './classify'

/** The one chain a local-only session runs. */
export const LOCAL_ONLY_CHAIN: readonly StepName[] = Object.freeze(['local'])

/** What a session may send prompt text to: the configured chain, or the local step alone and why. */
export type Egress = { localOnly: false } | { localOnly: true; why: string }

export const OPEN: Egress = Object.freeze({ localOnly: false })

/** The `localOnlyPaths` option: a comma (or newline) list, or a list of strings; trimmed, empties and repeats dropped. */
export function parsePaths(raw: unknown): string[] {
  const parts = typeof raw === 'string' ? raw.split(/[,\n]/) : Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : []
  return Array.from(new Set(parts.map(p => p.trim()).filter(p => p !== '')))
}

/** Forward slashes, no doubled or trailing slash (the root keeps its one). */
export function normalizePath(path: string): string {
  const p = path.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  return p.length > 1 ? p.replace(/\/+$/, '') : p
}

const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:\//.test(p)

/**
 * A glob as an anchored, case-insensitive RegExp: `**` any run of characters,
 * `**` and a slash zero or more directories, `*` any run within one name, `?` one
 * character of a name; anything else literal. Case-insensitive on purpose: on
 * a case-insensitive disk (macOS, Windows) a pattern typed in another case
 * still matches, and the error, if any, is enforcing too much.
 */
export function globToRegExp(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*' && glob[i + 1] === '*') {
      const atStart = i === 0 || glob[i - 1] === '/'
      i++
      if (atStart && glob[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

/**
 * The pattern as an absolute glob: `~` expanded with `home` (undefined when
 * there is none to expand it with), a trailing `/**` dropped (a pattern covers
 * its subtree anyway), and a relative one put under `**` and a slash, so `ratp/core`
 * means any `.../ratp/core` directory.
 */
export function expandPattern(pattern: string, home: string | undefined): string | undefined {
  let p = normalizePath(pattern)
  if (p === '~' || p.startsWith('~/')) {
    if (home === undefined || home.trim() === '') return undefined
    p = normalizePath(`${normalizePath(home)}/${p.slice(1)}`)
  }
  while (p.endsWith('/**')) p = p.slice(0, -3)
  if (p === '') return '/'
  return isAbsolute(p) ? p : `**/${p}`
}

/** `cwd` and each directory above it, deepest first: `/a/b`, `/a`, `/`. */
export function ancestors(cwd: string): string[] {
  const parts = normalizePath(cwd).split('/')
  const out: string[] = []
  for (let n = parts.length; n > 0; n--) out.push(parts.slice(0, n).join('/') || '/')
  return out
}

/** Whether `cwd` is a directory the pattern names, or lies under one. */
export function matchesPath(cwd: string, pattern: string, home?: string): boolean {
  const glob = expandPattern(pattern, home)
  if (glob === undefined || cwd.trim() === '') return false
  const re = globToRegExp(glob)
  return ancestors(cwd).some(dir => re.test(dir))
}

/**
 * This session's egress, read fresh each time (the working directory can
 * change, e.g. into a worktree). No `localOnlyPaths`: the chain as configured,
 * and nothing is read. Otherwise local only when the directory matches, when
 * it cannot be read, or when a `~` pattern has no HOME to expand it with.
 */
export async function egressOf(io: Pick<Io, 'cwd' | 'env'>, cfg: Pick<RouterConfig, 'localOnlyPaths'>): Promise<Egress> {
  const patterns = cfg.localOnlyPaths
  if (patterns.length === 0) return OPEN
  let cwd: string | undefined
  try {
    cwd = await io.cwd()
  } catch {
    cwd = undefined
  }
  if (cwd === undefined || cwd.trim() === '') return { localOnly: true, why: 'working directory unknown' }
  const dir = cwd
  const needsHome = patterns.some(p => p.trim().startsWith('~'))
  let home: string | undefined
  if (needsHome) {
    try {
      home = await io.env('HOME')
    } catch {
      home = undefined
    }
  }
  const hit = patterns.find(p => matchesPath(dir, p, home))
  if (hit !== undefined) return { localOnly: true, why: `cwd matches ${hit}` }
  if (needsHome && (home === undefined || home.trim() === '')) return { localOnly: true, why: 'HOME unknown for a ~ pattern' }
  return OPEN
}

// Loopback only: what the local step (Ollama) and its probe call.
const LOOPBACK = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i

export function isLoopback(url: string): boolean {
  return LOOPBACK.test(url)
}

/**
 * `io` with every way out but loopback HTTP cut: a fetch elsewhere, a model
 * completion and a process (the Databricks token CLI) reject. A second wall
 * behind the forced chain, so no step can send prompt text off the machine.
 */
export function localOnlyIo(io: Io): Io {
  return {
    ...io,
    fetch: (url, init) => (isLoopback(url) ? io.fetch(url, init) : Promise.reject(new Error('egress blocked: local only'))),
    complete: () => Promise.reject(new Error('egress blocked: local only')),
    run: () => Promise.reject(new Error('egress blocked: local only')),
  }
}
