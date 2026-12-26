/**
 * QAirgap — byte/encoding primitives.
 * @qubic-labs/core provides i64/u64 LE helpers; 16/32-bit LE + canonical Base64 + zeroize live here.
 */

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

export function utf8ToBytes(s: string): Uint8Array {
  return textEncoder.encode(s)
}

export function bytesToUtf8(b: Uint8Array): string {
  return textDecoder.decode(b)
}

const HEX_CHARS = '0123456789abcdef'

export function bytesToHex(bytes: Uint8Array, lowercase = false): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number
    out += HEX_CHARS[(b >> 4) & 0xf] as string
    out += HEX_CHARS[b & 0xf] as string
  }
  return lowercase ? out : out.toUpperCase()
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  if (clean.length % 2 !== 0) throw new Error('hexToBytes: odd length')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    const hi = hexCharValue(clean.charCodeAt(i * 2))
    const lo = hexCharValue(clean.charCodeAt(i * 2 + 1))
    out[i] = (hi << 4) | lo
  }
  return out
}

function hexCharValue(c: number): number {
  if (c >= 48 && c <= 57) return c - 48 // 0-9
  if (c >= 97 && c <= 102) return c - 97 + 10 // a-f
  if (c >= 65 && c <= 70) return c - 65 + 10 // A-F
  throw new Error('hexToBytes: invalid hex char')
}

/** Canonical Base64 (no whitespace, RFC 4648 padding). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] as number)
  return btoa(binary)
}

/** Strict canonical decode: rejects whitespace, non-alphabet chars, and non-round-trip padding. */
export function base64ToBytes(b64: string): Uint8Array {
  if (/\s/.test(b64)) throw new Error('base64ToBytes: whitespace in canonical Base64')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error('base64ToBytes: non-canonical charset')
  let binary: string
  try {
    binary = atob(b64)
  } catch {
    throw new Error('base64ToBytes: invalid Base64')
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  // Canonical round-trip check (rejects e.g. trailing-bit variants)
  if (bytesToBase64(out) !== b64) throw new Error('base64ToBytes: non-canonical padding bits')
  return out
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0
  for (const a of arrays) total += a.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

/** Zeroize arrays in place (best-effort; JS strings are immutable — documented residual, spec §10.1). */
export function zeroize(...arrays: Uint8Array[]): void {
  for (const a of arrays) a.fill(0)
}

export function readU16LE(b: Uint8Array, offset = 0): number {
  if (offset < 0 || offset + 2 > b.length) throw new RangeError(`readU16LE: offset ${offset}+2 beyond length ${b.length}`)
  return (b[offset] as number) | ((b[offset + 1] as number) << 8)
}

export function writeU16LE(value: number): Uint8Array {
  const out = new Uint8Array(2)
  out[0] = value & 0xff
  out[1] = (value >> 8) & 0xff
  return out
}

export function readU32LE(b: Uint8Array, offset = 0): number {
  if (offset < 0 || offset + 4 > b.length) throw new RangeError(`readU32LE: offset ${offset}+4 beyond length ${b.length}`)
  return (
    ((b[offset] as number) |
      ((b[offset + 1] as number) << 8) |
      ((b[offset + 2] as number) << 16) |
      ((b[offset + 3] as number) << 24)) >>>
    0
  )
}

export function writeU32LE(value: number): Uint8Array {
  const out = new Uint8Array(4)
  out[0] = value & 0xff
  out[1] = (value >>> 8) & 0xff
  out[2] = (value >>> 16) & 0xff
  out[3] = (value >>> 24) & 0xff
  return out
}

/** Constant-time-ish comparison for short digests (checksums / txIds). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number)
  return diff === 0
}