// Staleness check for the model ids the router's default profiles name
// (PROFILE_ROUTES and PROFILE_HAIKU in hooks/router/classify.ts). For each id
// it sends the smallest real request there is, a one-token Messages call, so a
// renamed, retired or withdrawn model fails here and not in someone's session.
// Run by .github/workflows/staleness-check.yml with Bun, which runs this
// TypeScript and the extensionless imports of classify.ts as they are.
//
//   bun .github/scripts/check-model-ids.ts --list
//   bun .github/scripts/check-model-ids.ts --profile anthropic    (needs ANTHROPIC_API_KEY)
//   bun .github/scripts/check-model-ids.ts --profile databricks   (needs DATABRICKS_HOST, DATABRICKS_TOKEN)
//
// A profile whose credentials are not set is skipped with a notice, exit 0.
// Any id that does not answer 2xx fails the run, exit 1, with one error
// annotation per id. Nothing secret is printed: the key, the token and the
// workspace host are blanked out of every message.

import { appendFileSync } from 'node:fs'

import { PROFILE_HAIKU, PROFILE_ROUTES } from '../../hooks/router/classify'
import type { Profile } from '../../hooks/router/classify'

const PROFILES: readonly Profile[] = ['anthropic', 'databricks']
const ATTEMPTS = 3
const TIMEOUT_MS = 30_000
const ANTHROPIC_VERSION = '2023-06-01'

/** The ids a profile's defaults name, each once, without Claude Code's own aliases. */
function modelIds(profile: Profile): string[] {
  const ids = new Set<string>()
  for (const row of Object.values(PROFILE_ROUTES[profile])) for (const cell of Object.values(row)) ids.add(cell.model)
  // `haiku` on the anthropic profile is an alias Claude Code resolves, not an API model id.
  const haiku = PROFILE_HAIKU[profile]
  if (!/^(haiku|sonnet|opus)$/.test(haiku)) ids.add(haiku)
  return [...ids].sort()
}

/** The id the API is sent: `[1m]` is Claude Code's marker for the 1M-token window, not part of the model's name. */
const apiModel = (id: string): string => id.replace(/\[[^\]]*\]\s*$/, '')

type Endpoint = { url: string; headers: Record<string, string>; secrets: string[] }
type Outcome = { id: string; ok: true; status: number } | { id: string; ok: false; kind: 'unresolved' | 'auth' | 'unavailable' | 'unexpected'; detail: string }

function endpoint(profile: Profile): Endpoint | string {
  const env = process.env
  if (profile === 'anthropic') {
    const key = env.ANTHROPIC_API_KEY?.trim()
    if (!key) return 'the ANTHROPIC_API_KEY secret is not set'
    return {
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
      secrets: [key],
    }
  }
  const rawHost = env.DATABRICKS_HOST?.trim()
  const token = env.DATABRICKS_TOKEN?.trim()
  const missing = [!rawHost ? 'DATABRICKS_HOST' : '', !token ? 'DATABRICKS_TOKEN' : ''].filter(Boolean)
  if (missing.length > 0 || !rawHost || !token) return `the ${missing.join(' and ')} secret${missing.length > 1 ? 's are' : ' is'} not set`
  const host = (/^https?:\/\//.test(rawHost) ? rawHost : `https://${rawHost}`).replace(/\/+$/, '')
  // Unity AI Gateway's native Anthropic Messages API: the `system.ai.*` model services.
  return {
    url: `${host}/ai-gateway/anthropic/v1/messages`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'anthropic-version': ANTHROPIC_VERSION },
    secrets: [token, host, host.replace(/^https?:\/\//, '')],
  }
}

/** One line, at most 200 characters, with every secret blanked. */
function scrub(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\s+/g, ' ').trim()
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('***')
  out = out.replace(/bearer\s+\S+/gi, 'Bearer ***')
  return out.length > 200 ? `${out.slice(0, 197)}...` : out
}

/** The error type and message an Anthropic or Databricks error body names, if any. */
function errorOf(body: string): { type: string; message: string } {
  try {
    const j = JSON.parse(body) as { error?: { type?: unknown; message?: unknown } | unknown; error_code?: unknown; message?: unknown }
    const e = j.error !== null && typeof j.error === 'object' ? (j.error as { type?: unknown; message?: unknown }) : undefined
    const type = typeof e?.type === 'string' ? e.type : typeof j.error_code === 'string' ? j.error_code : ''
    const message = typeof e?.message === 'string' ? e.message : typeof j.message === 'string' ? j.message : typeof j.error === 'string' ? j.error : ''
    return { type, message }
  } catch {
    return { type: '', message: body.slice(0, 200) }
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function probe(id: string, ep: Endpoint): Promise<Outcome> {
  const body = JSON.stringify({ model: apiModel(id), max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] })
  let last = ''
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    let res: Response
    try {
      res = await fetch(ep.url, { method: 'POST', headers: ep.headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (err) {
      last = `network error: ${err instanceof Error ? err.message : String(err)}`
      if (attempt < ATTEMPTS) await sleep(2_000 * attempt)
      continue
    }
    if (res.ok) return { id, ok: true, status: res.status }
    const { type, message } = errorOf(await res.text().catch(() => ''))
    const detail = scrub(`HTTP ${res.status}${type ? ` ${type}` : ''}${message ? `: ${message}` : ''}`, ep.secrets)
    // Overloaded, rate limited or a server error says nothing about the id: try again, then report it as such.
    if (res.status === 429 || res.status >= 500) {
      last = detail
      if (attempt < ATTEMPTS) await sleep(2_000 * attempt)
      continue
    }
    if (res.status === 401 || res.status === 403) return { id, ok: false, kind: 'auth', detail }
    const aboutModel = /model|endpoint|service|not[ _]?found|does not exist|RESOURCE_DOES_NOT_EXIST/i.test(`${type} ${message}`)
    if (res.status === 404 || (res.status === 400 && aboutModel)) return { id, ok: false, kind: 'unresolved', detail }
    return { id, ok: false, kind: 'unexpected', detail }
  }
  return { id, ok: false, kind: 'unavailable', detail: scrub(`after ${ATTEMPTS} attempts: ${last}`, ep.secrets) }
}

// ---------------------------------------------------------------- GitHub output

const escData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escProp = (s: string) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
const annotate = (level: 'error' | 'notice' | 'warning', title: string, message: string) => console.log(`::${level} title=${escProp(title)}::${escData(message)}`)

/** Appends to the job's summary page when run in Actions. */
function summary(markdown: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (path) appendFileSync(path, `${markdown}\n`)
}

const KIND_TITLE: Record<Exclude<Outcome, { ok: true }>['kind'], string> = {
  unresolved: 'Model id does not resolve',
  auth: 'Credentials rejected',
  unavailable: 'Provider unavailable',
  unexpected: 'Unexpected answer',
}

const KIND_HINT: Record<Exclude<Outcome, { ok: true }>['kind'], string> = {
  unresolved: 'The provider does not know this id: it was renamed, retired or is not served here. Update PROFILE_ROUTES / PROFILE_HAIKU in hooks/router/classify.ts and the docs that list the default models.',
  auth: 'The credential was refused (or, on Databricks, it lacks EXECUTE on the system.ai model service). This says nothing about the id.',
  unavailable: 'The provider kept answering 429/5xx or could not be reached; re-run the job before concluding anything.',
  unexpected: 'The request was refused for another reason; read the detail.',
}

async function checkProfile(profile: Profile): Promise<boolean> {
  const ids = modelIds(profile)
  const ep = endpoint(profile)
  if (typeof ep === 'string') {
    const msg = `Skipped the ${profile} profile: ${ep}. Add the secret(s) in Settings > Secrets and variables > Actions to check ${ids.join(', ')}.`
    annotate('notice', `${profile}: skipped`, msg)
    summary(`### ${profile}\n\nSkipped: ${ep}. Ids not checked: ${ids.map(i => `\`${i}\``).join(', ')}.\n`)
    return true
  }
  console.log(`${profile}: checking ${ids.length} model ids with a one-token request each`)
  const outcomes: Outcome[] = []
  for (const id of ids) {
    const o = await probe(id, ep)
    outcomes.push(o)
    console.log(o.ok ? `  ok    ${id}${apiModel(id) !== id ? ` (sent as ${apiModel(id)})` : ''}` : `  FAIL  ${id}: ${KIND_TITLE[o.kind].toLowerCase()}, ${o.detail}`)
  }
  const failed = outcomes.filter((o): o is Exclude<Outcome, { ok: true }> => !o.ok)
  for (const f of failed) annotate('error', `${profile}: ${KIND_TITLE[f.kind]}`, `${f.id}: ${f.detail}. ${KIND_HINT[f.kind]}`)
  const rows = outcomes.map(o => `| \`${o.id}\` | ${o.ok ? 'ok' : `**${KIND_TITLE[o.kind]}**: ${o.detail.replace(/\|/g, '\\|')}`} |`)
  summary(`### ${profile}\n\n| Model id | Result |\n| --- | --- |\n${rows.join('\n')}\n`)
  if (failed.length > 0) console.log(`${profile}: ${failed.length} of ${ids.length} failed: ${failed.map(f => f.id).join(', ')}`)
  else console.log(`${profile}: all ${ids.length} model ids resolve`)
  return failed.length === 0
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--list')) {
    for (const p of PROFILES) console.log(`${p}: ${modelIds(p).join(' ')}`)
    return 0
  }
  const i = argv.indexOf('--profile')
  const wanted = i >= 0 ? argv[i + 1] : undefined
  if (wanted !== undefined && !(PROFILES as readonly string[]).includes(wanted)) {
    console.log(`unknown profile ${wanted}; one of ${PROFILES.join(', ')}`)
    return 2
  }
  let ok = true
  for (const p of wanted !== undefined ? [wanted as Profile] : PROFILES) ok = (await checkProfile(p)) && ok
  return ok ? 0 : 1
}

process.exit(await main(process.argv.slice(2)))
