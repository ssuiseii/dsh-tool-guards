/**
 * dsh-tool-guards: two tool-call guards for agent habits that waste steps
 * and break builds.
 *
 * EIP-55: after a successful write/edit/apply_patch/str_replace_editor
 * call on a configured file extension (default `.sol`), any Ethereum
 * address whose casing is not the EIP-55 checksummed form is rewritten
 * in place and the model is told exactly what changed. A deny mode is
 * available for strict audit: the call is refused before dispatch with
 * the corrected addresses in the reason.
 *
 * Sleep: a leading `sleep N;` in a bash command is removed and the rest
 * runs immediately — converting the wait to a real background-job wait
 * when the session has running jobs — and a reminder right after the
 * tool result reports the removal. The habit is mostly in-context
 * imitation of earlier calls, so the reminder reframes the success
 * ("ran without sleep and succeeded") and carries a per-session count;
 * from the third offense the call is denied instead, so sleep stops
 * appearing in history as a successful example.
 *
 * @module dsh-tool-guards
 */

import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { findNonCanonicalAddresses, normalizeAddresses } from './eip55.js'
import { classifySleep, formatSeconds, parseLeadingSleeps } from './sleep.js'

export { findNonCanonicalAddresses, normalizeAddresses, toChecksummedAddress } from './eip55.js'
export { classifySleep, parseLeadingSleeps } from './sleep.js'

export const name = 'tool-guards'

export const inject = ['tools', 'fs', 'systemPrompt']

const eip55Schema = z.object({
  mode: z.union(['repair', 'deny', 'off']).default('repair')
    .description('repair: fix addresses after the write lands and notify the model; deny: refuse the call before dispatch with corrections; off: disable'),
  notify: z.boolean().default(true)
    .description('Tell the model which addresses were repaired (repair mode). Turning this off makes repair silent; it exists for A/B verification'),
  extensions: z.array(z.string()).default(['.sol'])
    .description('File extensions whose writes are checked'),
  bashHeuristic: z.boolean().default(true)
    .description('Also deny bash commands that write a checked-extension file with a non-canonical address (heredoc/redirect writes bypass the fs tools)'),
})

const sleepSchema = z.object({
  mode: z.union(['strip', 'deny', 'off']).default('strip')
    .description('strip: remove a leading sleep, run the rest, remind; deny: refuse sleep-prefixed commands; off: disable'),
  maxStripSeconds: z.number().min(0).default(30)
    .description('Leading sleeps longer than this are denied instead of stripped'),
  denyFromCount: z.natural().min(1).default(3)
    .description('Offense number in a session from which sleep-prefixed commands are denied instead of stripped'),
  convertToJobWait: z.boolean().default(true)
    .description('When the session has running background jobs, wait for them (bounded by the sleep duration) instead of sleeping'),
  guidance: z.boolean().default(true)
    .description('Register a system-prompt guidance section against sleep prefixes'),
})

export const Config = z.object({
  eip55: eip55Schema.default({}),
  sleep: sleepSchema.default({}),
})

const SOURCE = { kind: 'tool-guards' }

/** One notice context message for the model, with a one-line UI summary. */
function notice(text, summary) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { ...SOURCE, form: 'notice', summary: summary.slice(0, 120) },
  })
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record, key) {
  return isRecord(record) && typeof record[key] === 'string' ? record[key] : undefined
}

function basename(path) {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] ?? path
}

export function apply(ctx, config = {}) {
  const eip55 = {
    mode: config.eip55?.mode ?? 'repair',
    notify: config.eip55?.notify ?? true,
    extensions: (config.eip55?.extensions ?? ['.sol']).map(ext => {
      const lower = String(ext).toLowerCase()
      return lower.startsWith('.') ? lower : `.${lower}`
    }),
    bashHeuristic: config.eip55?.bashHeuristic ?? true,
  }
  const sleep = {
    mode: config.sleep?.mode ?? 'strip',
    maxStripSeconds: config.sleep?.maxStripSeconds ?? 30,
    denyFromCount: config.sleep?.denyFromCount ?? 3,
    convertToJobWait: config.sleep?.convertToJobWait ?? true,
    guidance: config.sleep?.guidance ?? true,
  }
  if (eip55.extensions.length === 0) throw new Error('tool-guards: eip55.extensions must not be empty')

  const matchesExtension = path => typeof path === 'string'
    && eip55.extensions.some(ext => path.toLowerCase().endsWith(ext))

  // ---- shared EIP-55 inspection -------------------------------------------

  /** Non-canonical addresses in the text one fs-tool call would write. */
  function denyFixesFor(exec) {
    const args = exec.arguments
    if (!isRecord(args)) return []
    switch (exec.name) {
      case 'write': {
        const path = stringField(args, 'file_path')
        const content = stringField(args, 'content')
        return matchesExtension(path) && content !== undefined ? findNonCanonicalAddresses(content) : []
      }
      case 'edit': {
        const path = stringField(args, 'file_path')
        const content = stringField(args, 'new_string')
        return matchesExtension(path) && content !== undefined ? findNonCanonicalAddresses(content) : []
      }
      case 'apply_patch': {
        const input = stringField(args, 'input')
        if (input === undefined) return []
        // Only added lines land in files; context and removed lines must
        // keep matching the current file text.
        const added = input.split('\n')
          .filter(line => line.startsWith('+') && !line.startsWith('+++'))
          .map(line => line.slice(1))
          .join('\n')
        return findNonCanonicalAddresses(added)
      }
      case 'str_replace_editor': {
        const path = stringField(args, 'path')
        if (!matchesExtension(path)) return []
        const command = stringField(args, 'command')
        const content = command === 'create' ? stringField(args, 'file_text')
          : command === 'str_replace' || command === 'insert' ? stringField(args, 'new_str')
            : undefined
        return content !== undefined ? findNonCanonicalAddresses(content) : []
      }
      case 'bash': {
        if (!eip55.bashHeuristic) return []
        const command = stringField(args, 'command')
        if (command === undefined || !writesCheckedFile(command)) return []
        // An address that only appears as a path segment (for example a
        // recon artifact directory named by contract address) is a
        // location, not file content being written.
        return findNonCanonicalAddresses(command).filter(fix => {
          let index = command.indexOf(fix.from)
          while (index !== -1) {
            const before = command[index - 1]
            const after = command[index + fix.from.length]
            if (before !== '/' && after !== '/') return true
            index = command.indexOf(fix.from, index + 1)
          }
          return false
        })
      }
      default:
        return []
    }
  }

  /**
   * Whether a bash command writes a checked-extension file: the write
   * target itself (redirect destination, tee argument, sed -i file)
   * must carry a checked extension. Merely mentioning a checked file
   * while redirecting elsewhere — compiling `Token.sol 2>/dev/null`,
   * piping to jq — is a read, not a write.
   */
  function writesCheckedFile(command) {
    const exts = eip55.extensions.map(ext => ext.slice(1)).join('|')
    const file = `[^\\s'";|&]*\\.(?:${exts})(?=['"\\s;|&]|$)`
    return new RegExp(`>>?\\s*['"]?${file}`, 'i').test(command)
      || new RegExp(`\\btee\\b[^|;&]*${file}`, 'i').test(command)
      || new RegExp(`\\bsed\\b[^|;&]*\\s-i\\b[^|;&]*${file}`, 'i').test(command)
      || new RegExp(`\\bsed\\b[^|;&]*${file}[^|;&]*\\s-i\\b`, 'i').test(command)
  }

  function eip55DenyReason(fixes) {
    const lines = fixes.map(fix => `- ${fix.from} -> ${fix.to}`).join('\n')
    return 'Ethereum addresses must use the EIP-55 checksummed form. '
      + `Rewrite the call with these corrections:\n${lines}`
  }

  // ---- sleep state ---------------------------------------------------------

  /** Stripped-sleep counts keyed by the calling Agent object. */
  const stripCounts = new WeakMap()
  const agentlessCount = { count: 0 }

  function stripCount(agent) {
    return agent === undefined ? agentlessCount.count : stripCounts.get(agent) ?? 0
  }

  function recordStrip(agent) {
    if (agent === undefined) agentlessCount.count += 1
    else stripCounts.set(agent, stripCount(agent) + 1)
  }

  const WAIT_GUIDANCE = 'Foreground bash already waits for the command to finish. '
    + 'For background work, start it with run_in_background and collect it with job_output (wait: true when genuinely blocked); '
    + 'you are notified when a job finishes. To wait for a service or file, poll its readiness with an exit condition and a bound instead of sleeping blindly.'

  function sleepDenyReason(kind, parsed, offense) {
    const seconds = formatSeconds(parsed.totalSeconds)
    switch (kind) {
      case 'deny-or':
        return `Do not prefix bash commands with sleep. "sleep ${seconds} || ..." only runs the rest if sleep fails; `
          + `if the command should run, run it directly. ${WAIT_GUIDANCE}`
      case 'deny-large':
        return `Do not wait with a blind sleep of ${seconds}s. ${WAIT_GUIDANCE}`
      case 'deny-escalated':
        return `This is sleep-prefixed bash command #${offense} in this session; the earlier ones were stripped and succeeded without waiting. `
          + `Do not copy the sleep prefix from earlier calls. Run the command directly. ${WAIT_GUIDANCE}`
      default:
        return `Do not prefix bash commands with sleep. ${WAIT_GUIDANCE}`
    }
  }

  // ---- guards (deny decisions) --------------------------------------------

  ctx.tools.guard((exec) => {
    if (eip55.mode === 'deny' || (eip55.mode === 'repair' && exec.name === 'bash')) {
      const fixes = denyFixesFor(exec)
      if (fixes.length > 0) {
        return { reason: eip55DenyReason(fixes), info: { name: 'ToolGuardsError', code: 'EIP55_NON_CANONICAL' } }
      }
    }
    if (sleep.mode !== 'off' && exec.name === 'bash') {
      const command = stringField(exec.arguments, 'command')
      if (command !== undefined) {
        const parsed = parseLeadingSleeps(command)
        const kind = classifySleep(parsed, sleep)
        if (kind === 'deny-or' || kind === 'deny-large') {
          return { reason: sleepDenyReason(kind, parsed, stripCount(exec.agent) + 1), info: { name: 'ToolGuardsError', code: 'SLEEP_PREFIX_DENIED' } }
        }
        if (kind === 'strip') {
          const offense = stripCount(exec.agent) + 1
          if (sleep.mode === 'deny') {
            return { reason: sleepDenyReason('deny', parsed, offense), info: { name: 'ToolGuardsError', code: 'SLEEP_PREFIX_DENIED' } }
          }
          if (offense >= sleep.denyFromCount) {
            return { reason: sleepDenyReason('deny-escalated', parsed, offense), info: { name: 'ToolGuardsError', code: 'SLEEP_PREFIX_ESCALATED' } }
          }
        }
      }
    }
    return undefined
  })

  // ---- sleep strip (around-dispatch) ---------------------------------------

  /** Wait for the session's running jobs, bounded by the removed sleep. */
  async function waitForRunningJobs(exec, budgetSeconds) {
    const jobs = ctx.get('jobs')
    if (jobs === undefined || exec.agent === undefined || budgetSeconds <= 0) return []
    let running
    try {
      running = jobs.list(exec.agent.id).filter(job => job.status === 'running' || job.status === 'stopping')
    } catch {
      return []
    }
    const waited = []
    const deadline = Date.now() + budgetSeconds * 1000
    for (const job of running) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        const view = await jobs.wait(job.id, remaining, exec.agent.id, exec.signal)
        waited.push({ id: job.id, settled: view.status !== 'running' && view.status !== 'stopping' })
      } catch {
        waited.push({ id: job.id, settled: false })
      }
    }
    return waited
  }

  function sleepNotice({ parsed, offense, stripped, waited, result }) {
    const seconds = formatSeconds(parsed.totalSeconds)
    const sleepOnly = stripped === 'true' && parsed.rest === ''
    const failed = result.isError
    const exitCode = !failed && isRecord(result.value) && result.value.kind === 'foreground'
      ? result.value.exitCode : undefined
    let text
    if (sleepOnly) {
      text = `Your bash command was only "sleep ${seconds}s"; it ran as a no-op instead of waiting. `
        + `This is sleep-prefixed bash command #${offense} in this session. Do not copy the sleep prefix from earlier calls. ${WAIT_GUIDANCE}`
    } else if (failed) {
      text = `Removed the leading "sleep ${seconds}s" from your bash command and ran it immediately: \`${stripped}\`. `
        + 'It failed when run without the delay. If it genuinely needs a wait, re-run it with an explicit one: '
        + 'job_output with wait: true for background jobs, or a readiness loop with an exit condition and a bound. '
        + `Do not re-add a blind sleep. This is sleep-prefixed bash command #${offense} in this session.`
    } else {
      const jobNote = waited.length > 0
        ? ` Waited for background job(s) ${waited.map(job => job.id).join(', ')} instead of sleeping.`
        : ''
      text = `Removed the leading "sleep ${seconds}s" from your bash command and ran it immediately: \`${stripped}\`. `
        + `It succeeded${exitCode !== undefined && exitCode !== null ? ` (exit ${exitCode})` : ''} without waiting — the sleep was unnecessary.${jobNote} `
        + `This is sleep-prefixed bash command #${offense} in this session. Do not copy the sleep prefix from earlier calls. ${WAIT_GUIDANCE}`
    }
    return notice(text, `sleep removed (#${offense})`)
  }

  if (sleep.mode === 'strip') {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'bash') return next()
      const command = stringField(exec.arguments, 'command')
      if (command === undefined) return next()
      const parsed = parseLeadingSleeps(command)
      if (classifySleep(parsed, sleep) !== 'strip') return next()
      const offense = stripCount(exec.agent) + 1
      const waited = sleep.convertToJobWait ? await waitForRunningJobs(exec, parsed.totalSeconds) : []
      const stripped = parsed.rest === '' ? 'true' : parsed.rest
      const originalArguments = exec.arguments
      // The pipeline deep-freezes the arguments value but the execution
      // object itself stays writable until the result is published; the
      // swap is restored after dispatch so post-execute observers see
      // the logged call. The reminder below keeps the model-visible
      // history honest about what actually ran.
      exec.arguments = { ...originalArguments, command: stripped }
      recordStrip(exec.agent)
      let result
      try {
        result = await next()
      } finally {
        exec.arguments = originalArguments
      }
      return {
        ...result,
        additionalContexts: [
          ...(result.additionalContexts ?? []),
          sleepNotice({ parsed, offense, stripped, waited, result }),
        ],
      }
    })
  }

  // ---- EIP-55 repair (post-execute) ----------------------------------------

  const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

  /**
   * The sandbox policy the calling tool's own mutation ran under: the
   * session's standing policy, with an approved escalation mode from
   * the call arguments applied. Omitting the policy would make a
   * confining backend fall back to the deployment default (mode and
   * host workspace root), which denies repairs for sessions running
   * wider — for example Full Access — or rooted elsewhere.
   */
  function resolveRepairPolicy(exec) {
    const service = ctx.get('sandboxPolicy')
    if (service === undefined) return undefined
    const standing = service.resolve({ ...(exec.agent ? { session: exec.agent.session } : {}) })
    const requested = stringField(exec.arguments, 'sandbox_permissions')
    if (requested !== undefined && SANDBOX_MODES.indexOf(requested) > SANDBOX_MODES.indexOf(standing.mode)) {
      return { ...standing, mode: requested }
    }
    return standing
  }

  /**
   * Write corrected text back through the fs service with a version
   * guard, then record the new version as the calling execution's
   * observation so the observation policy's stale guards stay current.
   */
  async function writeBack(exec, path, correctedText) {
    const signal = exec.signal
    const policy = resolveRepairPolicy(exec)
    const target = await ctx.fs.resolve(path, { signal })
    const info = await ctx.fs.stat(target, signal)
    const intent = info?.version !== undefined ? { kind: 'replaceIfVersion', version: info.version } : undefined
    let outcome
    try {
      outcome = await ctx.fs.writeText(target, correctedText, intent, signal, policy)
    } catch (error) {
      if (error?.code !== 'FS_STALE_VERSION') throw error
      // The file moved under us: re-read, re-normalize what is there now.
      const current = await ctx.fs.readText(target, signal)
      const renormalized = normalizeAddresses(current)
      if (renormalized.fixes.length === 0) return
      const fresh = await ctx.fs.stat(target, signal)
      outcome = await ctx.fs.writeText(target, renormalized.text,
        fresh?.version !== undefined ? { kind: 'replaceIfVersion', version: fresh.version } : undefined, signal, policy)
    }
    ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
  }

  function repairNotice(fixes, path) {
    const lines = fixes.map(fix => `- ${fix.from} -> ${fix.to}`).join('\n')
    return notice(
      `EIP-55: ${fixes.length} address(es) in ${path} were rewritten to the checksummed form:\n${lines}\n`
      + 'The file on disk now uses the checksummed form; use it in old_string and future writes.',
      `EIP-55 fixed in ${basename(path)}`,
    )
  }

  function repairBlock(fixes, path, error) {
    const lines = fixes.map(fix => `- ${fix.from} -> ${fix.to}`).join('\n')
    const message = `The write to ${path} landed with non-checksummed addresses and automatic repair failed (${error?.message ?? String(error)}). `
      + `Fix these addresses to their EIP-55 checksummed form:\n${lines}`
    return {
      kind: 'block',
      feedback: [{ type: 'text', text: message }],
      info: { name: 'ToolGuardsError', code: 'EIP55_REPAIR_FAILED' },
    }
  }

  if (eip55.mode === 'repair') {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const downstream = await next()
      if (downstream.kind === 'block' || result.isError) return downstream
      const contexts = [...(downstream.additionalContexts ?? [])]
      // A call that ran on a non-local execution host wrote through that
      // host's filesystem, which this plugin cannot rewrite; report the
      // corrections for the model to apply with a follow-up edit instead.
      if (exec.host !== undefined) {
        const fixes = denyFixesFor(exec)
        if (fixes.length === 0) return downstream
        const lines = fixes.map(fix => `- ${fix.from} -> ${fix.to}`).join('\n')
        contexts.push(notice(
          `EIP-55: the file just written contains non-checksummed addresses:\n${lines}\n`
          + 'Rewrite them to the checksummed form with a follow-up edit.',
          'EIP-55 corrections needed',
        ))
        return { ...downstream, additionalContexts: contexts }
      }
      try {
        if (exec.name === 'write' || exec.name === 'edit') {
          const value = downstream.value ?? result.value
          if (!isRecord(value) || !matchesExtension(value.path) || typeof value.after !== 'string') return downstream
          const fixed = normalizeAddresses(value.after)
          if (fixed.fixes.length === 0) return downstream
          await writeBack(exec, value.path, fixed.text)
          if (eip55.notify) contexts.push(repairNotice(fixed.fixes, value.path))
          return { kind: 'accept', value: { ...value, after: fixed.text }, additionalContexts: contexts }
        }
        if (exec.name === 'apply_patch') {
          const value = downstream.value ?? result.value
          if (!isRecord(value) || !Array.isArray(value.operations)) return downstream
          let changed = false
          const allFixes = []
          const operations = []
          for (const operation of value.operations) {
            if (!isRecord(operation) || !Array.isArray(operation.changes)) {
              operations.push(operation)
              continue
            }
            const changes = []
            for (const change of operation.changes) {
              if (isRecord(change) && matchesExtension(change.path) && typeof change.after === 'string') {
                const fixed = normalizeAddresses(change.after)
                if (fixed.fixes.length > 0) {
                  await writeBack(exec, change.path, fixed.text)
                  allFixes.push(...fixed.fixes)
                  changes.push({ ...change, after: fixed.text })
                  changed = true
                  continue
                }
              }
              changes.push(change)
            }
            operations.push({ ...operation, changes })
          }
          if (!changed) return downstream
          if (eip55.notify) {
            const paths = [...new Set(value.affectedPaths ?? [])].filter(matchesExtension)
            const uniqueFixes = [...new Map(allFixes.map(fix => [fix.from, fix])).values()]
            contexts.push(repairNotice(uniqueFixes, paths[0] ?? 'patched files'))
          }
          return { kind: 'accept', value: { ...value, operations }, additionalContexts: contexts }
        }
        if (exec.name === 'str_replace_editor') {
          const args = exec.arguments
          const path = stringField(args, 'path')
          const command = stringField(args, 'command')
          if (!matchesExtension(path) || command === 'view' || command === undefined) return downstream
          const target = await ctx.fs.resolve(path, { signal: exec.signal })
          const current = await ctx.fs.readText(target, exec.signal)
          const fixed = normalizeAddresses(current)
          if (fixed.fixes.length === 0) return downstream
          await writeBack(exec, path, fixed.text)
          if (eip55.notify) contexts.push(repairNotice(fixed.fixes, path))
          return { ...downstream, additionalContexts: contexts }
        }
      } catch (error) {
        const fixes = denyFixesFor(exec)
        const path = stringField(exec.arguments, 'file_path') ?? stringField(exec.arguments, 'path') ?? 'the file'
        return repairBlock(fixes, path, error)
      }
      return downstream
    })
  }

  // ---- guidance ------------------------------------------------------------

  if (sleep.mode !== 'off' && sleep.guidance) {
    ctx.systemPrompt.section({
      name: 'tool-guards:bash-sleep',
      order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
      text: 'Never prefix a bash command with sleep, and do not copy a sleep prefix from earlier calls. '
        + WAIT_GUIDANCE,
      retirement: 'The bash sleep guidance no longer applies.',
    })
  }
}
