/**
 * EIP-55 checksummed-address detection and normalization, with a bundled
 * Keccak-256 (original Keccak padding, not SHA3) so the plugin needs no
 * crypto dependency. Only the hash of short ASCII inputs is ever needed:
 * the 40 lowercase hex characters of an address.
 *
 * @module dsh-tool-guards/eip55
 */

// Keccak-f[1600] round constants.
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
]

// Rho rotation offsets indexed [x][y].
const ROTATION = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
]

const MASK64 = (1n << 64n) - 1n

/** Rotate one 64-bit lane left by `shift` bits (0..63). */
function rotl(lane, shift) {
  if (shift === 0) return lane
  const s = BigInt(shift)
  return ((lane << s) | (lane >> (64n - s))) & MASK64
}

/** One Keccak-f[1600] permutation over 25 BigInt lanes, in place. */
function keccakF(state) {
  for (let round = 0; round < 24; round++) {
    // Theta
    const c = new Array(5)
    const d = new Array(5)
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]
    }
    for (let x = 0; x < 5; x++) {
      d[x] = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1)
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) state[x + 5 * y] ^= d[x]
    }
    // Rho and Pi
    const b = new Array(25)
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y], ROTATION[x][y])
      }
    }
    // Chi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] = b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y] & MASK64) & b[((x + 2) % 5) + 5 * y])
      }
    }
    // Iota
    state[0] ^= ROUND_CONSTANTS[round]
  }
}

/**
 * Keccak-256 of a byte array, as lowercase hex.
 * @param {Uint8Array} bytes
 * @returns {string} 64 hex characters
 */
export function keccak256Hex(bytes) {
  const rate = 136 // 1088 bits
  const state = new Array(25).fill(0n)
  // Absorb full blocks, then one padded final block (pad10*1 with Keccak domain 0x01).
  let offset = 0
  while (offset + rate <= bytes.length) {
    absorbBlock(state, bytes, offset, rate)
    keccakF(state)
    offset += rate
  }
  const block = new Uint8Array(rate)
  block.set(bytes.subarray(offset))
  block[bytes.length - offset] = 0x01
  block[rate - 1] |= 0x80
  absorbBlock(state, block, 0, rate)
  keccakF(state)
  // Squeeze 32 bytes (fits in one rate block).
  let hex = ''
  for (let i = 0; i < 32; i++) {
    const lane = state[Math.floor(i / 8)]
    const byte = Number((lane >> BigInt(8 * (i % 8))) & 0xffn)
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

/** XOR one rate block into the state lanes (little-endian). */
function absorbBlock(state, bytes, offset, rate) {
  for (let i = 0; i < rate; i++) {
    state[Math.floor(i / 8)] ^= BigInt(bytes[offset + i]) << BigInt(8 * (i % 8))
  }
}

const ASCII = new TextEncoder()

/**
 * The EIP-55 checksummed form of one address.
 * @param {string} address - `0x` plus 40 hex characters, any casing
 * @returns {string} the canonical checksummed address
 */
export function toChecksummedAddress(address) {
  const lower = address.slice(2).toLowerCase()
  const hash = keccak256Hex(ASCII.encode(lower))
  let out = '0x'
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i]
  }
  return out
}

/**
 * Address candidates bounded so a 32-byte hash is never clipped into a
 * false address: the `0x` must not be preceded by a hex character and the
 * 40 hex characters must not be followed by one.
 */
export const ADDRESS_PATTERN = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g

/**
 * Every address in `text` whose casing is not the EIP-55 checksummed form.
 * @param {string} text
 * @returns {{ from: string, to: string }[]} unique fixes, in first-seen order
 */
export function findNonCanonicalAddresses(text) {
  const fixes = []
  const seen = new Set()
  for (const match of text.matchAll(ADDRESS_PATTERN)) {
    const from = match[0]
    if (seen.has(from)) continue
    seen.add(from)
    const to = toChecksummedAddress(from)
    if (to !== from) fixes.push({ from, to })
  }
  return fixes
}

/**
 * Rewrite every non-canonical address in `text` to its checksummed form.
 * Case-only changes never alter the address value.
 * @param {string} text
 * @returns {{ text: string, fixes: { from: string, to: string }[] }}
 */
export function normalizeAddresses(text) {
  const fixes = findNonCanonicalAddresses(text)
  if (fixes.length === 0) return { text, fixes }
  const byFrom = new Map(fixes.map(fix => [fix.from, fix.to]))
  return { text: text.replace(ADDRESS_PATTERN, match => byFrom.get(match) ?? match), fixes }
}
