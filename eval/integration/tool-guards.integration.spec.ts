import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
// The plugin under test, imported from its standalone repo.
import * as ToolGuards from '../../tool-guards-scratch/src/index.ts'

const LOWER = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'
const CHECKSUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
const SOL = `// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\n\ncontract Token {\n    address public owner = ${LOWER};\n}\n`

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tool-guards-'))
  dirs.push(dir)
  return dir
}

async function harness(adapter: MockAdapter, dir: string, guardsConfig: object = {}): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: dir })
  await ctx.plugin(FsPolicy)
  await ctx.plugin(ToolFs)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(BashEnvPlugin, {})
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 15_000 })
  await ctx.plugin(ToolBash)
  await ctx.plugin(ToolGuards, guardsConfig)
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

/** Sandboxed composition: deployment default workspace-write rooted at hostRoot. */
async function sandboxedHarness(adapter: MockAdapter, sessionDir: string, hostRoot: string): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: hostRoot })
  await ctx.plugin(SandboxedFileSystem, { cwd: sessionDir })
  await ctx.plugin(WorkingDirectory, { defaultDirectory: sessionDir })
  await ctx.plugin(FsPolicy)
  await ctx.plugin(ToolFs)
  await ctx.plugin(ToolGuards, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function run(ctx: Context, id: string): Promise<Agent> {
  const agent = await ctx.agentLoop.create(brandString<SessionId>(id), { provider: 'mock', model: 'mock' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await waitForIdle(ctx, agent)
  return agent
}

function toolResults(agent: Agent): { text: string; isError: boolean }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'tool/result'> => e.type === 'tool/result')
    .map(e => ({
      text: e.data.message.content.map(block => block.type === 'text' ? block.text : '').join('\n'),
      isError: e.data.message.isError === true,
    }))
}

function guardContexts(agent: Agent): string[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'tool-guards')
    .map(e => e.data.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
}

describe('EIP-55 repair', () => {
  it('repairs a lowercase address on write and notifies with the fix pair', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await run(ctx, 'e1')

    const onDisk = readFileSync(join(dir, 'Token.sol'), 'utf8')
    expect(onDisk).toContain(CHECKSUMMED)
    expect(onDisk).not.toContain(LOWER)
    const contexts = guardContexts(agent)
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toContain(`${LOWER} -> ${CHECKSUMMED}`)
    expect(contexts[0]).toContain('old_string')
    expect(toolResults(agent)[0]!.isError).toBe(false)
    await ctx.fiber.dispose()
  })

  it('silent mode repairs without any notice', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir, { eip55: { notify: false } })
    const agent = await run(ctx, 'e2')

    expect(readFileSync(join(dir, 'Token.sol'), 'utf8')).toContain(CHECKSUMMED)
    expect(guardContexts(agent)).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('notified agent edits from memory successfully; silent agent edit from memory fails', async () => {
    // Notified run: the scripted agent uses the checksummed form in
    // old_string, as the notice instructs.
    const dirN = makeDir()
    const adapterN = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      toolCallResponse('c2', 'edit', {
        file_path: 'Token.sol',
        old_string: `address public owner = ${CHECKSUMMED};`,
        new_string: `address public owner = ${CHECKSUMMED};\n    uint256 public supply;`,
      }),
      textResponse('done'),
    ])
    const ctxN = await harness(adapterN, dirN)
    const agentN = await run(ctxN, 'e3')
    expect(toolResults(agentN).map(r => r.isError)).toEqual([false, false])
    expect(readFileSync(join(dirN, 'Token.sol'), 'utf8')).toContain('supply')
    await ctxN.fiber.dispose()

    // Silent run: the scripted agent edits with the lowercase form it
    // remembers writing; the repaired file no longer contains it.
    const dirS = makeDir()
    const adapterS = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      toolCallResponse('c2', 'edit', {
        file_path: 'Token.sol',
        old_string: `address public owner = ${LOWER};`,
        new_string: `address public owner = ${LOWER};\n    uint256 public supply;`,
      }),
      textResponse('done'),
    ])
    const ctxS = await harness(adapterS, dirS, { eip55: { notify: false } })
    const agentS = await run(ctxS, 'e4')
    expect(toolResults(agentS).map(r => r.isError)).toEqual([false, true])
    expect(readFileSync(join(dirS, 'Token.sol'), 'utf8')).not.toContain('supply')
    await ctxS.fiber.dispose()
  })

  it('deny mode refuses the write before dispatch with corrections', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir, { eip55: { mode: 'deny' } })
    const agent = await run(ctx, 'e5')

    expect(existsSync(join(dir, 'Token.sol'))).toBe(false)
    const results = toolResults(agent)
    expect(results[0]!.isError).toBe(true)
    expect(results[0]!.text).toContain(`${LOWER} -> ${CHECKSUMMED}`)
    await ctx.fiber.dispose()
  })

  it('leaves non-Solidity files untouched', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'notes.md', content: `owner ${LOWER}` }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await run(ctx, 'e6')
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toContain(LOWER)
    expect(guardContexts(agent)).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})

describe('EIP-55 repair under the fs sandbox', () => {
  // Non-temp directories: platform temp areas are always writable under
  // workspace-write, so temp dirs cannot reproduce a containment denial.
  function makeWorkDir(): string {
    const dir = mkdtempSync(join(process.cwd(), 'tool-guards-sb-'))
    dirs.push(dir)
    return dir
  }

  it('repairs when the session runs Full Access but the deployment default is workspace-write elsewhere', async () => {
    const sessionDir = makeWorkDir()
    const hostRoot = makeWorkDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      textResponse('done'),
    ])
    const ctx = await sandboxedHarness(adapter, sessionDir, hostRoot)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sb1'), { provider: 'mock', model: 'mock' }, { cwd: sessionDir })
    setSandboxMode(agent.session, 'danger-full-access')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(toolResults(agent)[0]!.isError).toBe(false)
    expect(readFileSync(join(sessionDir, 'Token.sol'), 'utf8')).toContain(CHECKSUMMED)
    expect(guardContexts(agent)).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('repairs under workspace-write rooted at the session directory', async () => {
    const sessionDir = makeWorkDir()
    const hostRoot = makeWorkDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'write', { file_path: 'Token.sol', content: SOL }),
      textResponse('done'),
    ])
    const ctx = await sandboxedHarness(adapter, sessionDir, hostRoot)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('sb2'), { provider: 'mock', model: 'mock' }, { cwd: sessionDir })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(toolResults(agent)[0]!.isError).toBe(false)
    expect(readFileSync(join(sessionDir, 'Token.sol'), 'utf8')).toContain(CHECKSUMMED)
    await ctx.fiber.dispose()
  })
})

describe('EIP-55 bash heuristic', () => {
  const PATH_ADDRESS = '0x3494dfe19b721dac6c5c8d7470c8f89548177777'

  it('allows a compile-style read mentioning a .sol path and an address directory', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', {
        command: `echo layout artifacts/recon/src/bsc/${PATH_ADDRESS}/sources/LABUBUToken.sol 2>/dev/null | cat`,
        description: 'Compile token and print storage layout',
      }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('bh1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(toolResults(agent)[0]!.isError).toBe(false)
    await ctx.fiber.dispose()
  })

  it('still denies a heredoc write of a .sol file with a lowercase address', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', {
        command: `cat > Token.sol <<'EOF'\naddress a = ${LOWER};\nEOF`,
        description: 'Write token file',
      }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('bh2'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(toolResults(agent)[0]!.isError).toBe(true)
    expect(JSON.stringify(toolResults(agent)[0])).toContain(CHECKSUMMED)
    expect(existsSync(join(dir, 'Token.sol'))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('allows writing a .sol file under an address-named directory', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', {
        command: `mkdir -p artifacts/${PATH_ADDRESS} && cat > artifacts/${PATH_ADDRESS}/Token.sol <<'EOF'\ncontract T {}\nEOF`,
        description: 'Write token file',
      }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('bh3'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(toolResults(agent)[0]!.isError).toBe(false)
    expect(existsSync(join(dir, 'artifacts', PATH_ADDRESS, 'Token.sol'))).toBe(true)
    await ctx.fiber.dispose()
  })
})

describe('sleep strip and escalation', () => {
  it('strips the first two sleeps with reminders, denies the third', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'sleep 2; echo one', description: 'echo one' }),
      toolCallResponse('c2', 'bash', { command: 'sleep 2; echo two', description: 'echo two' }),
      toolCallResponse('c3', 'bash', { command: 'sleep 2; echo three', description: 'echo three' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const started = Date.now()
    const agent = await run(ctx, 's1')
    const elapsed = Date.now() - started

    const results = toolResults(agent)
    expect(results.map(r => r.isError)).toEqual([false, false, true])
    expect(results[0]!.text).toContain('one')
    expect(results[1]!.text).toContain('two')
    expect(results[2]!.text).toContain('sleep-prefixed bash command #3')
    const contexts = guardContexts(agent)
    expect(contexts).toHaveLength(2)
    expect(contexts[0]).toContain('Removed the leading "sleep 2s"')
    expect(contexts[0]).toContain('sleep-prefixed bash command #1')
    expect(contexts[1]).toContain('sleep-prefixed bash command #2')
    // Two stripped 2s sleeps: unstripped would take >= 4s of sleeping.
    expect(elapsed).toBeLessThan(3500)
    await ctx.fiber.dispose()
  })

  it('denies the || form without executing the remainder', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'sleep 1 || echo should-not-run', description: 'or form' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await run(ctx, 's2')
    const results = toolResults(agent)
    expect(results[0]!.isError).toBe(true)
    expect(results[0]!.text).toContain('only runs the rest if sleep fails')
    await ctx.fiber.dispose()
  })

  it('denies sleeps above the strip ceiling', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'sleep 60; echo late', description: 'late' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await run(ctx, 's3')
    const results = toolResults(agent)
    expect(results[0]!.isError).toBe(true)
    expect(results[0]!.text).toContain('blind sleep of 60s')
    await ctx.fiber.dispose()
  })

  it('converts a sleep into a wait for the running background job', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'for i in 1; do sleep 2; done; echo bg-done', description: 'background job', run_in_background: true }),
      toolCallResponse('c2', 'bash', { command: 'sleep 5; echo after', description: 'echo after' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const started = Date.now()
    const agent = await run(ctx, 's4')
    const elapsed = Date.now() - started

    const results = toolResults(agent)
    expect(results.map(r => r.isError)).toEqual([false, false])
    expect(results[1]!.text).toContain('after')
    const contexts = guardContexts(agent)
    expect(contexts.some(text => text.includes('Waited for background job'))).toBe(true)
    // Waited for the ~2s job, but did not sleep the full 5s.
    expect(elapsed).toBeGreaterThan(1500)
    expect(elapsed).toBeLessThan(4500)
    await ctx.fiber.dispose()
  })

  it('leaves polling-loop sleeps alone', async () => {
    const dir = makeDir()
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'for i in 1 2; do echo tick; sleep 1; done', description: 'poll loop' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter, dir)
    const agent = await run(ctx, 's5')
    const results = toolResults(agent)
    expect(results[0]!.isError).toBe(false)
    expect(results[0]!.text).toContain('tick')
    expect(guardContexts(agent)).toHaveLength(0)
    await ctx.fiber.dispose()
  })
})
