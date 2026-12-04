// orchestrator: an optional one-paragraph reminder the model reads beside each
// prompt the user submits. The decision procedure itself lives in the
// `orchestrator` skill. Never throws: any problem lets the prompt through as
// the hooks above it left it.
//
// The reminder rides on `prompt.submit` as hidden prompt context, not on
// `prompt.compose` as a system prompt section: a plugin ordered before NEXUS
// (one an organization installs through managed settings) can answer
// `prompt.compose` without passing it on, and then the section never reaches
// the model. `prompt.submit` is the event the router already relies on.
//
// The engine refuses a second hook without a matcher on one event in one
// plugin, and the router's prompt.submit hook has none. This one has a
// matcher, so both load; the router's runs first and attaches its hint, this
// one runs beneath it and attaches the reminder after.

import type { PromptSubmitInput, Register } from 'claude-code'

export const REMINDER =
  'Before a task with more than one step, decide whether to split it across subagents; if yes, follow the `orchestrator` skill. Never let two agents edit the same file.'

/** True unless the option is an explicit false (or the string "false"). */
export function isReminderOn(options: unknown): boolean {
  const raw = (options as { orchestratorReminder?: unknown } | null | undefined)?.orchestratorReminder
  return !(raw === false || raw === 'false')
}

/**
 * The prompt with the reminder attached as its last context block, or the
 * prompt as it came: an engine-made prompt (`isMeta`) is left alone, and a
 * prompt that already carries the reminder does not get it twice.
 */
export function withReminder<E extends Pick<PromptSubmitInput, 'context' | 'isMeta'>>(e: E): E {
  if (e.isMeta) return e
  const context = e.context ?? []
  if (context.includes(REMINDER)) return e
  return { ...e, context: [...context, REMINDER] }
}

/**
 * The prompt without the reminder, context left out when nothing else is
 * attached: what the hooks above this one sent. For tests of the other parts
 * that read the context the prompt reached the engine with.
 */
export function withoutReminder<E extends Pick<PromptSubmitInput, 'context'>>(e: E): E {
  if (!e.context?.includes(REMINDER)) return e
  const { context, ...rest } = e
  const others = context.filter(c => c !== REMINDER)
  return (others.length > 0 ? { ...rest, context: others } : rest) as E
}

export const register: Register = (on, options) => {
  // Default is on; off registers no hook at all.
  if (!isReminderOn(options)) return

  // Only the prompts a person sends as a request for work get the reminder:
  // typed at the terminal (`composer`), through Remote Control (`bridge`) or
  // by an SDK host (`sdk`). Notifications, peer messages, schedules and other
  // plugins' prompts start no new task of the user's.
  on('prompt.submit', { origin: [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'sdk' }] }, async (_$, e, next) => {
    let request = e
    try {
      request = withReminder(e)
    } catch {
      request = e
    }
    return next(request)
  }).catch(($, e, next) => next(e))
}
