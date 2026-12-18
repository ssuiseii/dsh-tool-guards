/**
 * Leading-`sleep` analysis for bash commands.
 *
 * Only sleeps at the very start of the command are considered: a sleep
 * inside a polling loop with an exit condition is a legitimate wait and
 * is never touched. Consecutive leading sleeps (`sleep 2; sleep 3; cmd`)
 * are reported as one group.
 *
 * @module dsh-tool-guards/sleep
 */

// One leading sleep segment: optional leading whitespace, the sleep word,
// one duration argument (fractional, optional s/m/h/d suffix), then a
// connector (`;`, `&&`, `&`, a newline, or end of command). A bare
// `sleep N` ending the command is a segment with the `''` connector.
const SEGMENT = /^\s*sleep\s+(\d+(?:\.\d+)?|\.\d+)([smhd])?[ \t]*(;|&&|\|\||&|\r?\n|$)/

const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 }

/**
 * Parse the leading sleep group of one bash command.
 * @param {string} command
 * @returns {{
 *   hasSleep: boolean,
 *   totalSeconds: number,
 *   connectors: string[],
 *   rest: string,
 *   orForm: boolean,
 * }} `rest` is the command with the sleep group removed; `orForm` marks a
 * `sleep N || cmd` shape, whose remainder runs only when sleep fails and
 * therefore must never be stripped into unconditional execution.
 */
export function parseLeadingSleeps(command) {
  let rest = command
  let totalSeconds = 0
  const connectors = []
  for (;;) {
    const match = SEGMENT.exec(rest)
    if (match === null) break
    totalSeconds += parseFloat(match[1]) * (UNIT_SECONDS[match[2]] ?? 1)
    connectors.push(match[3])
    rest = rest.slice(match[0].length)
    if (match[3] === '||' || match[3] === '') break
  }
  return {
    hasSleep: connectors.length > 0,
    totalSeconds,
    connectors,
    rest: rest.trimStart(),
    orForm: connectors.includes('||'),
  }
}

/**
 * Classify one parsed sleep group against the strip policy.
 * @param {ReturnType<typeof parseLeadingSleeps>} parsed
 * @param {{ maxStripSeconds: number }} policy
 * @returns {'none' | 'strip' | 'deny-or' | 'deny-large'}
 */
export function classifySleep(parsed, policy) {
  if (!parsed.hasSleep) return 'none'
  if (parsed.orForm) return 'deny-or'
  if (parsed.totalSeconds > policy.maxStripSeconds) return 'deny-large'
  return 'strip'
}

/** Render a seconds count the way a person wrote it, for model-facing text. */
export function formatSeconds(seconds) {
  return Number.isInteger(seconds) ? String(seconds) : String(Math.round(seconds * 1000) / 1000)
}
