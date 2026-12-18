import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { classifySleep, parseLeadingSleeps } from '../src/sleep.js'

const policy = { maxStripSeconds: 30 }

describe('parseLeadingSleeps', () => {
  it('parses a semicolon sleep prefix', () => {
    const parsed = parseLeadingSleeps('sleep 5; forge test')
    assert.equal(parsed.hasSleep, true)
    assert.equal(parsed.totalSeconds, 5)
    assert.equal(parsed.rest, 'forge test')
    assert.equal(parsed.orForm, false)
  })

  it('parses && and fractional durations with units', () => {
    const parsed = parseLeadingSleeps('sleep 1.5m && cast call')
    assert.equal(parsed.totalSeconds, 90)
    assert.equal(parsed.rest, 'cast call')
  })

  it('sums consecutive leading sleeps', () => {
    const parsed = parseLeadingSleeps('sleep 2; sleep 3; ls')
    assert.equal(parsed.totalSeconds, 5)
    assert.deepEqual(parsed.connectors, [';', ';'])
    assert.equal(parsed.rest, 'ls')
  })

  it('parses a newline-separated sleep', () => {
    const parsed = parseLeadingSleeps('sleep 5\nforge build')
    assert.equal(parsed.hasSleep, true)
    assert.equal(parsed.rest, 'forge build')
  })

  it('parses a sleep-only command with empty rest', () => {
    const parsed = parseLeadingSleeps('sleep 10')
    assert.equal(parsed.hasSleep, true)
    assert.equal(parsed.rest, '')
  })

  it('marks the || form', () => {
    const parsed = parseLeadingSleeps('sleep 5 || forge test')
    assert.equal(parsed.orForm, true)
  })

  it('ignores sleep inside a polling loop', () => {
    const parsed = parseLeadingSleeps('for i in $(seq 1 30); do curl -sf localhost:8545 && break; sleep 1; done')
    assert.equal(parsed.hasSleep, false)
  })

  it('ignores a mid-command sleep', () => {
    const parsed = parseLeadingSleeps('forge build; sleep 5; forge test')
    assert.equal(parsed.hasSleep, false)
  })

  it('ignores words that merely start with sleep', () => {
    assert.equal(parseLeadingSleeps('sleepy 5; ls').hasSleep, false)
    assert.equal(parseLeadingSleeps('echo sleep 5').hasSleep, false)
  })

  it('tolerates leading whitespace', () => {
    const parsed = parseLeadingSleeps('  sleep 2 ; ls')
    assert.equal(parsed.hasSleep, true)
    assert.equal(parsed.rest, 'ls')
  })
})

describe('classifySleep', () => {
  it('classifies short sleeps as strip', () => {
    assert.equal(classifySleep(parseLeadingSleeps('sleep 5; ls'), policy), 'strip')
    assert.equal(classifySleep(parseLeadingSleeps('sleep 30; ls'), policy), 'strip')
  })

  it('classifies long sleeps as deny-large', () => {
    assert.equal(classifySleep(parseLeadingSleeps('sleep 31; ls'), policy), 'deny-large')
    assert.equal(classifySleep(parseLeadingSleeps('sleep 2m; ls'), policy), 'deny-large')
  })

  it('classifies the || form as deny-or regardless of duration', () => {
    assert.equal(classifySleep(parseLeadingSleeps('sleep 1 || ls'), policy), 'deny-or')
  })

  it('classifies no-sleep commands as none', () => {
    assert.equal(classifySleep(parseLeadingSleeps('ls -la'), policy), 'none')
  })
})
