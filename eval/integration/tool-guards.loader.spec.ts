import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
// Real Loader composition: the plugin is mounted from a cordis.yml row
// with config, exactly as a profile bundle patch mounts it, and the
// config values must change observable behavior.
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import { createUnpublishedSession, MemorySessionDataService, unsupportedModel, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ToolGuards from '../../tool-guards-scratch/src/index.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function boot(guardsConfigLines: readonly string[]): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-tool-guards-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-session-data-persisted'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-fs-local'",
    '  config:',
    `    cwd: ${JSON.stringify(root)}`,
    "- name: '@deepseek-ai/dsh-working-directory'",
    '  config:',
    `    defaultDirectory: ${JSON.stringify(root)}`,
    "- name: '@deepseek-ai/dsh-tool-fs'",
    "- name: '@deepseek-ai/dsh-jobs-local'",
    "- name: '@deepseek-ai/dsh-subprocess-local'",
    "- name: '@deepseek-ai/dsh-shell-env'",
    "- name: '@deepseek-ai/dsh-bash-local'",
    "- name: '@deepseek-ai/dsh-tool-bash'",
    "- id: tool-guards",
    "  name: 'dsh-tool-guards'",
    ...guardsConfigLines.length > 0 ? ['  config:', ...guardsConfigLines] : [],
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
    ['@deepseek-ai/dsh-session-data-persisted', PersistedSessionDataService],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-fs-local', LocalFileSystem],
    ['@deepseek-ai/dsh-working-directory', WorkingDirectory],
    ['@deepseek-ai/dsh-tool-fs', ToolFs],
    ['@deepseek-ai/dsh-jobs-local', LocalJobRegistry],
    ['@deepseek-ai/dsh-subprocess-local', LocalSubprocessRuntime],
    ['@deepseek-ai/dsh-shell-env', BashEnvPlugin],
    ['@deepseek-ai/dsh-bash-local', LocalBashExecutor],
    ['@deepseek-ai/dsh-tool-bash', ToolBash],
    ['dsh-tool-guards', ToolGuards],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  return ctx
}

async function agent(ctx: Context): Promise<Agent> {
  const fixtureCtx = new Context()
  onTestFinished(() => fixtureCtx.fiber.dispose())
  await fixtureCtx.plugin(MemorySessionDataService)
  const scope = ctx.plugin(() => {})
  const id = brandString<SessionId>('tool-guards-loader-agent')
  const session = await createUnpublishedSession(fixtureCtx, { id })
  const value: Agent = {
    id, options: {}, session, model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle', ctx: scope.ctx,
    followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(value)
  return value
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

describe('tool-guards real Loader composition through cordis.yml', () => {
  it('config from the row drives deny mode and the escalation count', async () => {
    const ctx = await boot([
      '    eip55:',
      '      mode: deny',
      '    sleep:',
      '      denyFromCount: 2',
    ])
    const owner = await agent(ctx)
    const signal = new AbortController().signal

    const write = await executeToolFixture(ctx, {
      signal,
      callId: brandString<ToolCallId>('w1'),
      name: 'write',
      arguments: { file_path: 'Token.sol', content: 'address public owner = 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed;' },
      agent: owner,
    })
    expect(write.isError).toBe(true)
    expect(resultText(write)).toContain('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed -> 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')

    const first = await executeToolFixture(ctx, {
      signal,
      callId: brandString<ToolCallId>('b1'),
      name: 'bash',
      arguments: { command: 'sleep 1; echo first', description: 'first' },
      agent: owner,
    })
    expect(first.isError).toBe(false)
    expect(resultText(first)).toContain('first')

    // denyFromCount: 2 from the row config: the second offense is denied.
    const second = await executeToolFixture(ctx, {
      signal,
      callId: brandString<ToolCallId>('b2'),
      name: 'bash',
      arguments: { command: 'sleep 1; echo second', description: 'second' },
      agent: owner,
    })
    expect(second.isError).toBe(true)
    expect(resultText(second)).toContain('sleep-prefixed bash command #2')
  })

  it('disposing the plugin fiber removes its guards', async () => {
    const ctx = await boot([
      '    eip55:',
      '      mode: deny',
    ])
    const owner = await agent(ctx)
    const entry = [...ctx.loader.entries()].find(e => e.options.id === 'tool-guards')
    await entry!.fiber!.dispose()

    const write = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: brandString<ToolCallId>('w2'),
      name: 'write',
      arguments: { file_path: 'Token.sol', content: 'address public owner = 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed;' },
      agent: owner,
    })
    expect(write.isError).toBe(false)
  })
})
