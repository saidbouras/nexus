import { describe, expect, test } from 'claude-code/testing'
import type { On, PromptOrigin, PromptSubmitInput } from 'claude-code'

import { REMINDER, register, withReminder, withoutReminder } from './register'

const reg = register as unknown as (on: unknown, options: unknown) => unknown

const INPUT = { model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as never

const BASE = [
  { id: 'intro', text: 'intro text', scope: 'shared' as const },
  { id: 'other:x', text: 'other plugin section', scope: 'session' as const },
]

// The engine beneath the plugin: a fixed system prompt, and each prompt that
// reaches it recorded with its hidden context.
function engine(on: On) {
  const prompts: PromptSubmitInput[] = []
  on('prompt.compose', async () => ({ sections: BASE }))
  on('prompt.submit', async (_$, e) => (prompts.push(e), { text: e.text, ...(e.context ? { context: e.context } : {}) }))
  return prompts
}

const submit = (text: string, origin: PromptOrigin = { kind: 'composer' }): PromptSubmitInput => ({ text, wait: false, origin })

type Ctx = Pick<PromptSubmitInput, 'context' | 'isMeta'>

const reminders = (p: PromptSubmitInput | undefined) => (p?.context ?? []).filter(c => c === REMINDER)

describe('orchestrator reminder', () => {
  test('default (on): a typed prompt reaches the model with the reminder as its last hidden context block', async ($, on) => {
    const prompts = engine(on)
    await $.prompt.submit(submit('Refactor the parser and update its docs'))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.text).toBe('Refactor the parser and update its docs')
    expect(prompts[0]?.context?.at(-1)).toBe(REMINDER)
    expect(reminders(prompts[0])).toHaveLength(1)
    expect(REMINDER.split(/\s+/).length).toBeLessThanOrEqual(60)
  })

  test('every user prompt gets it, once each', async ($, on) => {
    const prompts = engine(on)
    await $.prompt.submit(submit('first'))
    await $.prompt.submit(submit('second', { kind: 'bridge' }))
    await $.prompt.submit(submit('third', { kind: 'sdk' }))
    expect(prompts.map(p => reminders(p).length)).toEqual([1, 1, 1])
  })

  test('the system prompt is left as the other plugins built it', async ($, on) => {
    engine(on)
    const { sections } = await $.prompt.compose(INPUT)
    expect(sections).toEqual(BASE)
  })

  test('prompts that are not a request from the user get none', async ($, on) => {
    const prompts = engine(on)
    await $.prompt.submit(submit('task finished', { kind: 'task-notification' }))
    await $.prompt.submit(submit('from another session', { kind: 'peer' }))
    await $.prompt.submit(submit('scheduled', { kind: 'scheduled-trigger' }))
    expect(prompts).toHaveLength(3)
    expect(prompts.map(p => reminders(p).length)).toEqual([0, 0, 0])
  })
})

describe('orchestrator reminder (options)', () => {
  test('explicit true', { options: { orchestratorReminder: true } }, async ($, on) => {
    const prompts = engine(on)
    await $.prompt.submit(submit('Plan the migration'))
    expect(reminders(prompts[0])).toHaveLength(1)
  })

  test('explicit false adds none', { options: { orchestratorReminder: false } }, async ($, on) => {
    const prompts = engine(on)
    await $.prompt.submit(submit('Plan the migration'))
    expect(reminders(prompts[0])).toHaveLength(0)
    const { sections } = await $.prompt.compose(INPUT)
    expect(sections).toEqual(BASE)
  })
})

describe('withReminder', () => {
  test('appends after the context other hooks attached', () => {
    const hinted: Ctx = { context: ['router hint'] }
    const bare: Ctx = {}
    expect(withReminder(hinted).context).toEqual(['router hint', REMINDER])
    expect(withReminder(bare).context).toEqual([REMINDER])
  })

  test('withoutReminder gives back what the hooks above sent', () => {
    const typed: PromptSubmitInput = submit('t')
    expect(withoutReminder(withReminder(typed))).toEqual(typed)
    const hinted: Ctx = { context: ['router hint'] }
    expect(withoutReminder(withReminder(hinted))).toEqual(hinted)
    const plain: Ctx = { context: ['x'] }
    expect(withoutReminder(plain)).toBe(plain)
  })

  test('leaves an engine-made prompt and an already reminded one as they came', () => {
    const meta: Ctx = { isMeta: true }
    expect(withReminder(meta)).toBe(meta)
    const done: Ctx = { context: [REMINDER] }
    expect(withReminder(done)).toBe(done)
  })
})

describe('orchestrator reminder (robustness)', () => {
  test('missing or undefined options do not throw and default to on, with one prompt.submit hook', () => {
    for (const opts of [{}, undefined as never, null as never]) {
      const events: string[] = []
      const fake = (e: string) => (events.push(e), { catch: () => undefined })
      expect(() => reg(fake, opts)).not.toThrow()
      expect(events).toEqual(['prompt.submit'])
    }
  })

  test('false or the string "false" turns it off without registering a hook', () => {
    for (const value of [false, 'false']) {
      const events: string[] = []
      reg((e: string) => void events.push(e), { orchestratorReminder: value })
      expect(events).toEqual([])
    }
  })
})
