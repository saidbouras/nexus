import { describe, expect, test } from 'claude-code/testing'

import { BREAKER_DEFAULTS, CLOSED, admit, formatWait, hudLabel, openWindow, parseBreaker, parseBreakers, release, settle, status, statusLabel, transition } from './breaker'
import type { Breaker } from './breaker'
import { retryDelay } from './backends'

const T = 1_000_000
const { openMs, authOpenMs, maxOpenMs } = BREAKER_DEFAULTS

/** The breaker after these outcomes, each at `T`. */
const after = (...outcomes: Parameters<typeof settle>[1][]): Breaker => outcomes.reduce((b, o) => settle(b, o, T), CLOSED as Breaker)

/** A breaker tripped `trips` times in a row by timeouts, each probe admitted at the end of the open window before. */
function tripped(trips: number): { b: Breaker; at: number } {
  let b = after('timeout', 'timeout')
  let at = T
  for (let i = 1; i < trips; i++) {
    at = b.openUntil
    const a = admit(b, at)
    expect(a.ok).toBe(true)
    b = settle(a.next, 'timeout', at)
  }
  return { b, at }
}

describe('breaker: tripping', () => {
  test('closed at the start; one failure counts but does not trip, the second in a row does', () => {
    expect(status(CLOSED, T)).toBe('closed')
    const one = after('timeout')
    expect(one).toMatchObject({ failures: 1, trips: 0, openUntil: 0, last: 'timeout' })
    expect(status(one, T)).toBe('closed')
    expect(admit(one, T).ok).toBe(true)
    const two = after('timeout', 'network')
    expect(two).toMatchObject({ failures: 2, trips: 1, openUntil: T + openMs, probing: false, last: 'network' })
    expect(status(two, T)).toBe('open')
  })

  test('every availability failure counts: timeout, network, http, token, auth', () => {
    for (const k of ['timeout', 'network', 'http', 'token', 'auth'] as const) expect(status(after(k, k), T)).toBe('open')
  })

  test('a bad answer never trips it: the service is up', () => {
    const b = after('bad-answer', 'bad-answer', 'bad-answer', 'bad-answer')
    expect(b).toEqual(CLOSED)
    // nor does it break a run of failures, or count as one
    expect(after('timeout', 'bad-answer')).toMatchObject({ failures: 1, openUntil: 0 })
    expect(status(after('timeout', 'bad-answer', 'timeout'), T)).toBe('open')
  })

  test('an engine refusal (`error`) never trips it either', () => {
    expect(after('error', 'error', 'error')).toEqual(CLOSED)
  })

  test('a success between failures resets the run', () => {
    expect(after('timeout', 'ok', 'timeout')).toMatchObject({ failures: 1, openUntil: 0 })
    expect(after('timeout', 'ok')).toEqual(CLOSED)
  })

  test('auth and token failures open for authOpenMs, the others for openMs', () => {
    expect(after('auth', 'auth').openUntil).toBe(T + authOpenMs)
    expect(after('token', 'token').openUntil).toBe(T + authOpenMs)
    expect(after('http', 'http').openUntil).toBe(T + openMs)
    // the failure that trips it decides
    expect(after('auth', 'timeout').openUntil).toBe(T + openMs)
  })
})

describe('breaker: open, half-open and the probe', () => {
  test('open: nothing is admitted until openUntil; then half-open', () => {
    const b = after('timeout', 'timeout')
    expect(admit(b, T + openMs - 1)).toEqual({ ok: false, next: b })
    expect(status(b, T + openMs)).toBe('half-open')
  })

  test('half-open admits one probe; concurrent requests skip the step', () => {
    const b = after('timeout', 'timeout')
    const now = T + openMs
    const first = admit(b, now)
    expect(first.ok).toBe(true)
    expect(first.next.probing).toBe(true)
    // subagents spawned together: each sees the probe in flight
    const second = admit(first.next, now)
    const third = admit(second.next, now + 10)
    expect([second.ok, third.ok]).toEqual([false, false])
    expect(third.next).toBe(first.next)
  })

  test('a successful probe closes it fully: failures and trips back to 0', () => {
    const { b, at } = tripped(3)
    const probe = admit(b, b.openUntil)
    expect(settle(probe.next, 'ok', at)).toEqual(CLOSED)
    expect(settle(probe.next, 'ok', at)).toMatchObject({ failures: 0, trips: 0, openUntil: 0, probing: false })
  })

  test('a failed probe opens it again, for twice as long', () => {
    const b = after('timeout', 'timeout')
    const now = b.openUntil
    const probe = admit(b, now).next
    const again = settle(probe, 'timeout', now)
    expect(again).toMatchObject({ trips: 2, openUntil: now + 2 * openMs, probing: false })
    expect(status(again, now)).toBe('open')
  })

  test('the window doubles per trip in a row, capped at maxOpenMs', () => {
    const windows = [1, 2, 3, 4, 5, 6].map(n => {
      const { b, at } = tripped(n)
      return b.openUntil - at
    })
    expect(windows).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000])
    expect(openWindow(openMs, 1_000, maxOpenMs)).toBe(maxOpenMs)
    expect(openWindow(authOpenMs, 2, maxOpenMs)).toBe(maxOpenMs)
  })

  test('a straggler failing while open (admitted before the trip) changes nothing', () => {
    const b = after('timeout', 'timeout')
    expect(settle(b, 'timeout', T + 5)).toBe(b)
  })

  test('a straggler answering while open closes it: the service is back', () => {
    expect(settle(after('timeout', 'timeout'), 'ok', T + 5)).toEqual(CLOSED)
  })

  test('a probe that answers badly frees the slot, the breaker stays half-open', () => {
    const b = after('timeout', 'timeout')
    const probe = admit(b, b.openUntil).next
    const out = settle(probe, 'bad-answer', b.openUntil)
    expect(out.probing).toBe(false)
    expect(status(out, b.openUntil)).toBe('half-open')
    expect(admit(out, b.openUntil).ok).toBe(true)
  })

  test('release frees an admitted probe that never ran', () => {
    const b = after('timeout', 'timeout')
    const probe = admit(b, b.openUntil).next
    expect(release(probe).probing).toBe(false)
    expect(release(CLOSED)).toBe(CLOSED)
  })

  test('transition: tripped on open or re-open, closed on close, else nothing', () => {
    const one = after('timeout')
    const two = settle(one, 'timeout', T)
    expect(transition(CLOSED, one)).toBeUndefined()
    expect(transition(one, two)).toBe('tripped')
    const probe = admit(two, two.openUntil).next
    expect(transition(two, probe)).toBeUndefined()
    expect(transition(probe, settle(probe, 'timeout', two.openUntil))).toBe('tripped')
    expect(transition(probe, settle(probe, 'ok', two.openUntil))).toBe('closed')
    expect(transition(two, settle(two, 'timeout', T + 1))).toBeUndefined()
  })
})

describe('breaker: stored state', () => {
  test('an openUntil in the past reads as half-open, never stuck; a probe left in flight is dropped', () => {
    const stored = { failures: 2, trips: 3, openUntil: T - 10_000, probing: true, last: 'timeout' }
    const b = parseBreaker(JSON.parse(JSON.stringify(stored)), T)
    expect(b).toEqual({ failures: 2, trips: 3, openUntil: T - 10_000, probing: false, last: 'timeout' })
    expect(status(b, T)).toBe('half-open')
    expect(admit(b, T).ok).toBe(true)
  })

  test('an openUntil still ahead keeps it open; one further out than maxOpenMs is pulled in', () => {
    expect(status(parseBreaker({ failures: 2, trips: 1, openUntil: T + 30_000 }, T), T)).toBe('open')
    const far = parseBreaker({ failures: 2, trips: 9, openUntil: T + 365 * 24 * 3_600_000 }, T)
    expect(far.openUntil).toBe(T + maxOpenMs)
  })

  test('anything unreadable reads as closed', () => {
    for (const raw of [undefined, null, 42, 'open', [], {}, { openUntil: 'soon' }, { openUntil: 0, trips: 4 }, { openUntil: -5 }]) {
      expect(parseBreaker(raw, T)).toEqual(CLOSED)
    }
  })

  test('the map: each step parsed, a missing or bad one closed', () => {
    const map = parseBreakers({ jev: { failures: 2, trips: 1, openUntil: T + 1 }, local: 'x' }, ['jev', 'haiku', 'local'], T)
    expect(map.jev.openUntil).toBe(T + 1)
    expect(map.haiku).toEqual(CLOSED)
    expect(map.local).toEqual(CLOSED)
    expect(parseBreakers('nope', ['jev'], T)).toEqual({ jev: CLOSED })
  })
})

describe('breaker: labels', () => {
  test('the HUD: open with the wait, probing when half-open, nothing while closed', () => {
    const b = after('timeout', 'timeout')
    expect(hudLabel('jev', CLOSED, T)).toBeUndefined()
    expect(hudLabel('jev', after('timeout'), T)).toBeUndefined()
    expect(hudLabel('jev', b, T)).toBe('jev open · retry 1m')
    expect(hudLabel('jev', b, T + openMs - 15_000)).toBe('jev open · retry 15s')
    expect(hudLabel('jev', after('auth', 'auth'), T + 1_000)).toBe('jev open · retry 10m')
    expect(hudLabel('jev', b, T + openMs)).toBe('jev probing')
  })

  test('/route status: the HUD label with the failure and the trip count', () => {
    expect(statusLabel('haiku', CLOSED, T)).toBe('haiku closed')
    expect(statusLabel('haiku', after('timeout'), T)).toBe('haiku closed (1 failure)')
    expect(statusLabel('jev', after('auth', 'auth'), T)).toBe('jev open · retry 10m (auth, trip 1)')
  })

  test('formatWait rounds up: seconds, minutes, hours', () => {
    expect([0, 999, 1_000, 59_000, 59_001, 180_000, 3_600_000, 3_600_001].map(formatWait)).toEqual(['1s', '1s', '1s', '59s', '1m', '3m', '1h', '2h'])
  })
})

describe('jev retry: 429 and 503', () => {
  const res = (status: number, headers: Record<string, string> = {}) => ({ status, headers })
  const deadline = T + 2_500

  test('429 and 503 retry after a second by default; other statuses never', () => {
    expect(retryDelay(res(429), T, deadline)).toBe(1_000)
    expect(retryDelay(res(503), T, deadline)).toBe(1_000)
    for (const s of [200, 400, 401, 403, 404, 500, 502, 504]) expect(retryDelay(res(s), T, deadline)).toBeUndefined()
  })

  test('Retry-After in seconds or as a date is honoured', () => {
    expect(retryDelay(res(429, { 'retry-after': '0' }), T, deadline)).toBe(0)
    expect(retryDelay(res(503, { 'retry-after': '2' }), T, T + 10_000)).toBe(2_000)
    const now = Date.parse('2026-12-22T10:00:00Z')
    expect(retryDelay(res(503, { 'retry-after': 'Tue, 22 Dec 2026 10:00:01 GMT' }), now, now + 2_500)).toBe(1_000)
    // an unreadable header: the default wait
    expect(retryDelay(res(503, { 'retry-after': 'soon' }), T, deadline)).toBe(1_000)
  })

  test('no retry when the wait leaves the retry too little of the budget', () => {
    // 2s leaves the retry 500ms: enough; 3s does not fit at all
    expect(retryDelay(res(503, { 'retry-after': '2' }), T, deadline)).toBe(2_000)
    expect(retryDelay(res(503, { 'retry-after': '3' }), T, deadline)).toBeUndefined()
    expect(retryDelay(res(503, { 'retry-after': '120' }), T, deadline)).toBeUndefined()
    // a second's wait needs 1.3s left (the wait and RETRY_MIN_CALL_MS for the call)
    expect(retryDelay(res(503), T + 1_200, deadline)).toBe(1_000)
    expect(retryDelay(res(503), T + 1_201, deadline)).toBeUndefined()
  })
})
