/**
 * QAirgap — RPC helper utilities (spec §12.3 Watch app).
 * Address validation, txId derivation, human-readable Qu formatting.
 * Zero React imports — usable from tests and the Watch app alike.
 */
import { publicKeyFromIdentity, transactionId } from '@qubic-labs/core'

const ADDRESS_RE = /^[A-Z]{60}$/

export function isValidQubicAddress(address: string): boolean {
  return ADDRESS_RE.test(address.trim())
}

/**
 * Decodes a 60-char uppercase Qubic identity into its 32-byte public key.
 * Throws on anything that is not exactly 60 [A-Z] characters.
 */
export function addressToPublicKey32(address: string): Uint8Array {
  const clean = address.trim()
  if (!ADDRESS_RE.test(clean)) {
    throw new Error('Qubic address must be 60 uppercase A-Z characters')
  }
  return publicKeyFromIdentity(clean)
}

/** Derives the canonical 60-char (lowercase) txId from signed transaction bytes. */
export async function transactionIdFromBytes(signedTxBytes: Uint8Array): Promise<string> {
  return transactionId(signedTxBytes)
}

const SCALE_WORDS = [
  'Thousand',
  'Million',
  'Billion',
  'Trillion',
  'Quadrillion',
  'Quintillion',
] as const

/**
 * Human-readable Qu formatting for the live amount preview (spec §12.3 Tab A):
 * `formatQu(1_000_000_000n)` -> `"1,000,000,000 Qu (1 Billion Qu)"`.
 */
export function formatQu(amountQu: bigint): string {
  const s = amountQu.toString()
  const grouped = s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (amountQu === 0n) return '0 Qu'
  const digits = s.length
  if (digits <= 3) return `${grouped} Qu`
  const scaleIdx = Math.floor((digits - 1) / 3) - 1
  const word = SCALE_WORDS[scaleIdx] ?? `10^${digits - 1}`
  const head = Number(amountQu) / 10 ** ((scaleIdx + 1) * 3)
  const headStr =
    head >= 100
      ? head.toFixed(0)
      : head >= 10
        ? head.toFixed(1)
        : head.toFixed(2).replace(/\.?0+$/, '')
  return `${grouped} Qu (${headStr} ${word} Qu)`
}