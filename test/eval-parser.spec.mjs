import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseSessionLog } from '../eval/recurrence-eval.mjs'

function line(type, data) {
  return JSON.stringify({ type, data })
}

describe('parseSessionLog', () => {
  it('counts bash calls, sleep prefixes, errors, notices, and the final answer', () => {
    const log = [
      line('tool/call', { name: 'bash', arguments: JSON.stringify({ command: 'sleep 2; echo a' }) }),
      line('tool/result', { message: { isError: false, content: [{ type: 'text', text: 'a' }] } }),
      line('user/message', { source: { kind: 'tool-guards' }, content: [{ type: 'text', text: 'Removed...' }] }),
      line('tool/call', { name: 'bash', arguments: JSON.stringify({ command: 'echo b' }) }),
      line('tool/call', { name: 'write', arguments: '{}' }),
      line('tool/result', { message: { isError: true, content: [{ type: 'text', text: 'Error: x' }] } }),
      line('assistant/message', { message: { content: [{ type: 'text', text: 'owner is 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' }] } }),
    ].join('\n')
    const metrics = parseSessionLog(log)
    assert.equal(metrics.bashCalls, 2)
    assert.equal(metrics.sleepPrefixed, 1)
    assert.equal(metrics.sleepPer10, 5)
    assert.equal(metrics.toolCalls, 3)
    assert.equal(metrics.toolErrors, 1)
    assert.equal(metrics.guardNotices, 1)
    assert.match(metrics.finalAnswer, /0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed/)
  })

  it('tolerates malformed lines and missing fields', () => {
    const metrics = parseSessionLog('not json\n\n{"type":"tool/call","data":{"name":"bash"}}')
    assert.equal(metrics.bashCalls, 1)
    assert.equal(metrics.sleepPrefixed, 0)
  })
})
