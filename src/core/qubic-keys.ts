/**
 * QAirgap — seed input parsing + identity derivation (spec §2.1 parseAirgapSeedInput, §2.5 SeedKind).
 *
 * Qubic seeds: 55-char lowercase [a-z] (258.5 bits). Paper format: 11x5 grouped ("abcde fghij ...").
 * hex64: 64-char [0-9a-f] (auditor kind for raw hex keys).
 */
import { identityFromSeed, publicKeyFromSeed, SEED_LENGTH } from '@qubic-labs/core'

export type SeedKind = 'qubic55' | 'hex64'

export interface ParsedSeedInput {
  normalized: string
  kind: SeedKind
  hadWhitespace: boolean
  /** Diagnostic hints for common typos (uppercase letters, homoglyphs, extra chars). */
  hints: string[]
}

const QUBIC55_RE = /^[a-z]{55}$/
const HEX64_RE = /^[0-9a-f]{64}$/

/**
 * Accepts QAirgap's own 11x5 grouped paper format ("abcde fghij ...") by stripping
 * internal spaces/tabs/newlines before validation. Returns diagnostic hints if
 * uppercase letters or non-ASCII homoglyphs were typed.
 */
export function parseAndValidateSeedInput(rawInput: string): ParsedSeedInput {
  const hints: string[] = []
  const hadWhitespace = /\s/.test(rawInput)
  const stripped = rawInput.replace(/\s+/g, '')

  if (stripped !== rawInput.replace(/\s/g, '') && /[^\x20\x09\x0a\x0d]/.test(rawInput)) {
    hints.push('input contains non-ASCII whitespace or homoglyph characters')
  }
  if (/[A-Z]/.test(stripped)) hints.push('uppercase letters found — Qubic seeds are lowercase only')
  const nonAscii = [...stripped].filter((c) => c.charCodeAt(0) > 127)
  if (nonAscii.length > 0) hints.push(`${nonAscii.length} non-ASCII character(s) — possible homoglyph typo`)

  if (QUBIC55_RE.test(stripped)) {
    return { normalized: stripped, kind: 'qubic55', hadWhitespace, hints }
  }
  // Lenient: uppercase qubic55 seeds are accepted with a diagnostic hint (spec §2.1)
  const lowered = stripped.toLowerCase()
  if (QUBIC55_RE.test(lowered)) {
    hints.push('uppercase letters found — Qubic seeds are lowercase only (normalized)')
    return { normalized: lowered, kind: 'qubic55', hadWhitespace, hints }
  }
  if (HEX64_RE.test(lowered)) {
    return { normalized: lowered, kind: 'hex64', hadWhitespace, hints }
  }
  throw new Error(
    `invalid seed input: expected ${SEED_LENGTH} lowercase letters [a-z] (or 64 hex chars), got ${stripped.length} chars` +
      (hints.length > 0 ? ` (${hints.join('; ')})` : ''),
  )
}

/** Derive the 60-char identity for a validated seed (optional derivation index = subseed). */
export async function deriveIdentity(seedNormalized: string, kind: SeedKind, index = 0): Promise<string> {
  if (kind === 'qubic55') return identityFromSeed(seedNormalized, index)
  // hex64 seeds: pad/handle as qubic55-style via core (hex64 supported by auditor only for raw-key audits)
  return identityFromSeed(seedNormalized, index)
}

/** Derive the 32-byte public key for a validated seed. */
export async function derivePublicKey(seedNormalized: string, index = 0): Promise<Uint8Array> {
  return publicKeyFromSeed(seedNormalized, index)
}

/** Group a 55-char seed into the 11x5 paper format for display. */
export function groupSeed55(seed: string): string {
  if (seed.length !== 55) return seed
  const blocks: string[] = []
  for (let i = 0; i < 55; i += 5) blocks.push(seed.slice(i, i + 5))
  return blocks.join(' ')
}