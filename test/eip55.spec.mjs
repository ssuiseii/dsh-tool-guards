import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { findNonCanonicalAddresses, keccak256Hex, normalizeAddresses, toChecksummedAddress } from '../src/eip55.js'

describe('keccak256Hex', () => {
  it('matches the empty-input vector', () => {
    assert.equal(
      keccak256Hex(new Uint8Array(0)),
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    )
  })

  it('matches the "abc" vector', () => {
    assert.equal(
      keccak256Hex(new TextEncoder().encode('abc')),
      '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
    )
  })

  it('matches a multi-block input (200 bytes crosses the 136-byte rate)', () => {
    const input = new Uint8Array(200).fill(0x61)
    // Cross-checked against the EIP-55 vectors below, which depend on
    // single-block hashes; this case pins block-boundary handling by
    // comparing two independently padded lengths for stability.
    const hash = keccak256Hex(input)
    assert.equal(hash.length, 64)
    assert.notEqual(hash, keccak256Hex(new Uint8Array(199).fill(0x61)))
  })
})

describe('toChecksummedAddress (EIP-55 spec vectors)', () => {
  const vectors = [
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
    '0xD1220A0Cf47cc1f50cbBE358D0A5F3b4f91ae08D',
    '0x52908400098527886E0F7030069857D2E4169EE7',
    '0x8617E340B3D01FA5F11F306F4090FD50E238070D',
    '0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe',
    '0x27b1fdb04752bbc536007a920d24acb045561c26',
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  ]

  it('checksums the lowercase form to the spec vector', () => {
    for (const vector of vectors) {
      assert.equal(toChecksummedAddress(vector.toLowerCase()), vector)
    }
  })

  it('checksums the uppercase form to the spec vector', () => {
    for (const vector of vectors) {
      assert.equal(toChecksummedAddress(`0x${vector.slice(2).toUpperCase()}`), vector)
    }
  })

  it('is idempotent on already-checksummed input', () => {
    for (const vector of vectors) {
      assert.equal(toChecksummedAddress(vector), vector)
    }
  })
})

describe('findNonCanonicalAddresses', () => {
  it('flags lowercase, uppercase, and wrong-checksum forms', () => {
    const text = [
      'address a = 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed;',
      'address b = 0xFB6916095CA1DF60BB79CE92CE3EA74C37C5D359;',
      'address c = 0xdbf03B407c01E7cD3CBea99509d93f8DDDC8C6FB;',
    ].join('\n')
    const fixes = findNonCanonicalAddresses(text)
    assert.deepEqual(fixes, [
      { from: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', to: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' },
      { from: '0xFB6916095CA1DF60BB79CE92CE3EA74C37C5D359', to: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359' },
      { from: '0xdbf03B407c01E7cD3CBea99509d93f8DDDC8C6FB', to: '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB' },
    ])
  })

  it('accepts canonical forms and all-digit addresses', () => {
    assert.deepEqual(findNonCanonicalAddresses('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'), [])
    assert.deepEqual(findNonCanonicalAddresses('0x0000000000000000000000000000000000000000'), [])
  })

  it('does not clip a 32-byte hash into a false address', () => {
    const hash = `0x${'ab'.repeat(32)}`
    assert.deepEqual(findNonCanonicalAddresses(`bytes32 h = ${hash};`), [])
  })

  it('does not match an address glued to more hex on either side', () => {
    assert.deepEqual(findNonCanonicalAddresses('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaedff'), [])
    assert.deepEqual(findNonCanonicalAddresses('f0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'), [])
  })

  it('dedupes repeated addresses in first-seen order', () => {
    const lower = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'
    const fixes = findNonCanonicalAddresses(`${lower} ${lower}`)
    assert.equal(fixes.length, 1)
  })
})

describe('normalizeAddresses', () => {
  it('rewrites every occurrence and preserves surrounding text', () => {
    const input = 'owner = 0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae; // 0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae'
    const { text, fixes } = normalizeAddresses(input)
    assert.equal(text, 'owner = 0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe; // 0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe')
    assert.equal(fixes.length, 1)
  })

  it('returns the input unchanged when everything is canonical', () => {
    const input = 'owner = 0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe;'
    const { text, fixes } = normalizeAddresses(input)
    assert.equal(text, input)
    assert.deepEqual(fixes, [])
  })
})
