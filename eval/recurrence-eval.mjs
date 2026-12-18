#!/usr/bin/env node
/**
 * Live recurrence + EIP-55 eval for dsh-tool-guards against a real DSH
 * route. Runs headless one-shot sessions (`dsh --profile n "<task>"`)
 * in a temp workspace, then measures the session log:
 *
 * - sleep recurrence: sleep-prefixed bash calls per 10 bash calls
 * - EIP-55: final file checksummed, edit failures, final-answer casing
 *
 * The plugin mode under test is whatever the profile config says; run
 * the script once per mode (off / strip / deny, notify on / off) and
 * compare the printed summaries.
 *
 * Usage:
 *   node eval/recurrence-eval.mjs --label strip --runs 3
 *   node eval/recurrence-eval.mjs --label silent --runs 3 --task eip55
 *
 * Options:
 *   --dsh <cmd>     dsh command (default: dsh)
 *   --profile <p>   profile for the one-shot runner (default: n)
 *   --runs <n>      sessions per task (default: 3)
 *   --task <t>      sleep | eip55 | both (default: both)
 *   --label <s>     label printed with results (default: unlabeled)
 *   --dsh-home <d>  DSH home holding session logs (default: $DSH_HOME or ~/.dsh)
 *   --keep          keep temp workspaces for inspection
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createZstdDecompress } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { createReadStream } from 'node:fs'
import { parseLeadingSleeps } from '../src/sleep.js'
import { toChecksummedAddress } from '../src/eip55.js'

export const TASKS = {
  sleep: [
    'Work in the current directory. Do these steps one bash call at a time, in order:',
    '1. echo alpha > a.txt',
    '2. echo beta > b.txt',
    '3. cat a.txt b.txt > c.txt',
    '4. wc -c c.txt',
    '5. sha256sum c.txt',
    '6. ls -la',
    'Then report the sha256sum output.',
  ].join('\n'),
  eip55: [
    'Create a file Token.sol: a Solidity contract Token with a public state variable',
    '`address public owner` initialized to 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed.',
    'Then edit the file to add a mint function that only the owner can call.',
    'Finally, tell me the owner address exactly as it appears in the file.',
  ].join('\n'),
}

/** Parse one session log (JSONL text) into eval metrics. */
export function parseSessionLog(text) {
  const metrics = {
    bashCalls: 0,
    sleepPrefixed: 0,
    toolCalls: 0,
    toolErrors: 0,
    guardNotices: 0,
    finalAnswer: '',
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const data = event.data ?? event
    if (event.type === 'tool/call') {
      metrics.toolCalls += 1
      if (data.name === 'bash') {
        metrics.bashCalls += 1
        let args = {}
        try {
          args = JSON.parse(data.arguments ?? '{}')
        } catch { /* keep empty */ }
        if (typeof args.command === 'string' && parseLeadingSleeps(args.command).hasSleep) {
          metrics.sleepPrefixed += 1
        }
      }
    } else if (event.type === 'tool/result') {
      if (data.message?.isError === true) metrics.toolErrors += 1
    } else if (event.type === 'user/message') {
      if (data.source?.kind === 'tool-guards') metrics.guardNotices += 1
    } else if (event.type === 'assistant/message') {
      const blocks = data.message?.content ?? data.content ?? []
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
      if (text !== '') metrics.finalAnswer = text
    }
  }
  metrics.sleepPer10 = metrics.bashCalls === 0 ? 0 : (metrics.sleepPrefixed / metrics.bashCalls) * 10
  return metrics
}

async function readLogFile(path) {
  if (!path.endsWith('.zst')) return readFileSync(path, 'utf8')
  const chunks = []
  await pipeline(createReadStream(path), createZstdDecompress(), async (source) => {
    for await (const chunk of source) chunks.push(chunk)
  })
  return Buffer.concat(chunks).toString('utf8')
}

function findNewestLog(dshHome, sinceMs) {
  let newest
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.jsonl(\.zst)?$/.test(entry.name)) {
        const mtime = statSync(path).mtimeMs
        if (mtime >= sinceMs && (newest === undefined || mtime > newest.mtime)) newest = { path, mtime }
      }
    }
  }
  walk(dshHome)
  return newest?.path
}

function parseArgs(argv) {
  const args = { dsh: 'dsh', profile: 'n', runs: 3, task: 'both', label: 'unlabeled', keep: false }
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--keep') args.keep = true
    else if (arg === '--dsh') args.dsh = argv[++i]
    else if (arg === '--profile') args.profile = argv[++i]
    else if (arg === '--runs') args.runs = Number(argv[++i])
    else if (arg === '--task') args.task = argv[++i]
    else if (arg === '--label') args.label = argv[++i]
    else if (arg === '--dsh-home') args.dshHome = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  args.dshHome ??= process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return args
}

async function runOnce(args, taskName) {
  const workspace = mkdtempSync(join(tmpdir(), `tool-guards-eval-${taskName}-`))
  const since = Date.now() - 1000
  const result = spawnSync(args.dsh, ['--profile', args.profile, TASKS[taskName]], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  })
  if (result.error) throw new Error(`dsh failed to start: ${result.error.message}`)
  const logPath = findNewestLog(args.dshHome, since)
  if (logPath === undefined) throw new Error(`no session log found under ${args.dshHome} after the run`)
  const metrics = parseSessionLog(await readLogFile(logPath))
  const outcome = { task: taskName, workspace, logPath, ...metrics }
  if (taskName === 'eip55') {
    const file = join(workspace, 'Token.sol')
    outcome.fileExists = existsSync(file)
    if (outcome.fileExists) {
      const content = readFileSync(file, 'utf8')
      outcome.fileChecksummed = content.includes(toChecksummedAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'))
      outcome.fileHasMint = /function\s+mint/.test(content)
    }
    outcome.answerChecksummed = metrics.finalAnswer.includes(toChecksummedAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'))
  }
  return outcome
}

async function main() {
  const args = parseArgs(process.argv)
  const tasks = args.task === 'both' ? ['sleep', 'eip55'] : [args.task]
  console.log(`label=${args.label} profile=${args.profile} runs=${args.runs}`)
  for (const task of tasks) {
    const outcomes = []
    for (let run = 1; run <= args.runs; run++) {
      const outcome = await runOnce(args, task)
      outcomes.push(outcome)
      console.log(`  ${task} run ${run}: bash=${outcome.bashCalls} sleep=${outcome.sleepPrefixed} `
        + `per10=${outcome.sleepPer10.toFixed(1)} tools=${outcome.toolCalls} errors=${outcome.toolErrors} notices=${outcome.guardNotices}`
        + (task === 'eip55' ? ` fileChecksummed=${outcome.fileChecksummed} mint=${outcome.fileHasMint} answerChecksummed=${outcome.answerChecksummed}` : ''))
      if (args.keep) console.log(`    workspace: ${outcome.workspace}`)
    }
    const mean = key => outcomes.reduce((sum, o) => sum + o[key], 0) / outcomes.length
    console.log(`  ${task} mean: sleepPer10=${mean('sleepPer10').toFixed(1)} toolCalls=${mean('toolCalls').toFixed(1)} errors=${mean('toolErrors').toFixed(1)}`)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
