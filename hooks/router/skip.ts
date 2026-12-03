// The zero-cost continuation skip: a main-loop prompt that is only an
// acknowledgement ("ok", "yes do it", "oui, vas-y") picks no new model, so it
// is not sent to the classifier and the turn stays on the loop's model. Pure:
// the matching rules only; register.ts decides when they apply.

/** The longest normalised prompt that can be a continuation. */
export const MAX_CONTINUATION_CHARS = 40

/**
 * The built-in phrases, English then French, normalised. Refusals and
 * corrections ("no", "stop") are left out on purpose: they should be classified.
 */
export const DEFAULT_CONTINUATIONS: readonly string[] = Object.freeze(
  Array.from(
    new Set([
      'ok', 'okay', 'k', 'yes', 'y', 'yep', 'yeah', 'sure', 'go', 'go on', 'go ahead', 'continue', 'proceed', 'next',
      'do it', 'yes do it', 'yes please', 'please do', 'sounds good', 'looks good', 'lgtm', 'perfect', 'great', 'thanks', 'thank you',
      'oui', 'ouais', "d'accord", 'dac', 'merci', 'vas-y', 'vas y', 'continue', 'parfait', "c'est bon", 'fais-le', 'oui vas-y',
      // Variants and the typos seen in real sessions ("yes vasi").
      'vasi', 'vas-i', 'vazy', 'vas-z-y', 'allez', 'allons-y', 'yes vas-y', 'yes vasi', 'yes vas y', 'go vas-y', 'go vasi', 'oui vasi', 'oui vazy',
      'oui vas y', 'ok vas-y', 'ok vasi', 'ok go', 'yes go', 'yes go ahead', 'go for it', 'yes continue', 'oui continue', 'ok continue', 'ok merci',
      'ok thanks', 'thx', 'ty', 'yup', 'oui merci', 'ok d\'accord', 'ok dac', 'ok parfait', 'nickel', 'top', 'impec', 'très bien', 'tres bien', 'ca marche', 'ça marche',
      'vas-y continue',
    ]),
  ),
)

// Anything but a letter or a digit at either end: punctuation, emoji, symbols, spaces.
const EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu
// Where two phrases may be joined: a comma (and spaces) or spaces.
const JOIN = /\s*,\s*|\s+/g

/**
 * Lowercase, typographic apostrophes as `'`, whitespace collapsed, and the
 * punctuation and emoji around the text stripped. Apostrophes and hyphens
 * inside words stay (d'accord, vas-y).
 */
export function normalise(text: string): string {
  return text.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').replace(EDGES, '')
}

/** The `continuationPhrases` option: a comma list, each normalised, empties dropped; empty or invalid = the defaults. */
export function parsePhrases(raw: unknown): readonly string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_CONTINUATIONS
  const out = Array.from(new Set(raw.split(',').map(normalise).filter(p => p !== '')))
  return out.length > 0 ? out : DEFAULT_CONTINUATIONS
}

/** Whether `a` and `b` differ by one insertion, deletion, substitution or adjacent swap. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const x = a.slice(i)
  const y = b.slice(i)
  if (x.length === y.length) return x.slice(1) === y.slice(1) || (x.length >= 2 && x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2))
  return x.length > y.length ? x.slice(1) === y : y.slice(1) === x
}

/** A word can only be fuzzy-matched from this length: "fix"/"six" and short real asks never qualify. */
export const FUZZY_MIN_CHARS = 5
/** A fuzzy prompt has at most this many words. */
export const FUZZY_MAX_WORDS = 2

// One word: exact single-word phrase, or (5+ letters) one edit from a 5+ letter single-word phrase.
function wordMatches(word: string, singles: readonly string[]): boolean {
  if (singles.includes(word)) return true
  if (word.length < FUZZY_MIN_CHARS || !/^\p{L}+$/u.test(word)) return false
  return singles.some(p => p.length >= FUZZY_MIN_CHARS && withinOneEdit(word, p))
}

/**
 * Whether the whole prompt is a continuation: its normalised text (40
 * characters at most) is one phrase, or two joined by a comma or a space
 * ("ok, continue", "oui merci"), or up to two words each exact or one typo
 * away from a 5+ letter phrase ("contniue"). Never a substring match, so "ok now redesign
 * the auth flow" is not one.
 */
export function isContinuation(text: string, phrases: readonly string[]): boolean {
  // Cheap bail-out before normalising a long prompt.
  if (text.length > MAX_CONTINUATION_CHARS * 4) return false
  const t = normalise(text)
  if (t === '' || t.length > MAX_CONTINUATION_CHARS) return false
  const set = new Set(phrases)
  if (set.has(t)) return true
  for (const m of t.matchAll(JOIN)) {
    const at = m.index ?? 0
    if (set.has(normalise(t.slice(0, at))) && set.has(normalise(t.slice(at + m[0].length)))) return true
  }
  // Typos: at most two words, each a known word or one edit from a long one ("contniue", "perfet").
  const words = t.split(JOIN)
  if (words.length > FUZZY_MAX_WORDS) return false
  const singles = phrases.filter(p => !/[\s,]/.test(p))
  return words.every(w => wordMatches(w, singles))
}
