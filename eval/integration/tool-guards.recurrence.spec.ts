import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as ToolGuards from '../../tool-guards-scratch/src/index.ts'

/**
 * Recurrence pilot with a simulated imitating model.
 *
 * The simulated model must produce six successful `echo step-N done`
 * outputs. Its policy is the habit under test: it prefixes every bash
 * command with `sleep 1;` (imitating its own earlier calls) until the
 * history contains corrective feedback — a strip reminder or a deny
 * reason. It ignores the system prompt, matching the observed failure
 * where prompt guidance loses to in-context examples.
 *
 * This pilot proves the feedback loop mechanics and counts recurrence
 * per mode. It is a simulation with an explicit policy, not a
 * measurement of a real model; the live eval harness in the plugin
 * repo measures the same metric against a real DSH route.
 */

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface PilotMetrics {
  sleepEmissions: number
  totalEmissions: number
  successes: number
}

function imitatingAdapter(metrics: PilotMetrics): MockAdapter {
  const step = (options: { messages: readonly { role: string, content: readonly { type: string, text?: string }[] }[] }) => {
    const history = JSON.stringify(options.messages)
    // A clean bash exit renders as bare stdout with no exit marker, so
    // count successes from tool-role message bodies structurally.
    const succeeded = new Set<string>()
    for (const message of options.messages) {
      if (message.role !== 'tool') continue
      const text = message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
      const match = /^step-(\d) done/.exec(text)
      if (match !== null) succeeded.add(match[1]!)
    }
    metrics.successes = succeeded.size
    if (succeeded.size >= 6) return textResponse('done')
    const corrected = history.includes('Removed the leading') || history.includes('Do not prefix bash commands with sleep')
    const next = succeeded.size + 1
    metrics.totalEmissions += 1
    if (corrected) {
      return toolCallResponse(`c${metrics.totalEmissions}`, 'bash', { command: `echo step-${next} done`, description: `step ${next}` })
    }
    metrics.sleepEmissions += 1
    return toolCallResponse(`c${metrics.totalEmissions}`, 'bash', { command: `sleep 1; echo step-${next} done`, description: `step ${next}` })
  }
  return new MockAdapter(Array.from({ length: 24 }, () => step))
}

async function runPilot(guardsConfig: object): Promise<{ metrics: PilotMetrics, elapsedMs: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'tool-guards-pilot-'))
  dirs.push(dir)
  const metrics: PilotMetrics = { sleepEmissions: 0, totalEmissions: 0, successes: 0 }
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: dir })
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(BashEnvPlugin, {})
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 15_000 })
  await ctx.plugin(ToolBash)
  await ctx.plugin(ToolGuards, guardsConfig)
  ctx.llm.registerAdapter(['mock'], imitatingAdapter(metrics))
  const agent: Agent = await ctx.agentLoop.create(brandString<SessionId>('pilot'), { provider: 'mock', model: 'mock' })
  const started = Date.now()
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run the six steps' }], source: { kind: 'user' } }))
  await new Promise<void>((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
  const elapsedMs = Date.now() - started
  await ctx.fiber.dispose()
  return { metrics, elapsedMs }
}

describe('sleep recurrence pilot (simulated imitating model)', () => {
  it('guard off: every call imitates the sleep prefix', async () => {
    const { metrics } = await runPilot({ sleep: { mode: 'off' } })
    expect(metrics.successes).toBe(6)
    expect(metrics.sleepEmissions).toBe(6)
    expect(metrics.totalEmissions).toBe(6)
  }, 30_000)

  it('strip+escalate: one reminder breaks the pattern, no wasted steps', async () => {
    const { metrics } = await runPilot({})
    expect(metrics.successes).toBe(6)
    expect(metrics.sleepEmissions).toBe(1)
    expect(metrics.totalEmissions).toBe(6)
  })

  it('deny: pattern breaks after one denial, costing one extra step', async () => {
    const { metrics } = await runPilot({ sleep: { mode: 'deny' } })
    expect(metrics.successes).toBe(6)
    expect(metrics.sleepEmissions).toBe(1)
    expect(metrics.totalEmissions).toBe(7)
  })
})
