/**
 * QAirgap — K12 (KT128 XOF) wrapper + unified domain-separated checksums (spec §2.2, §6).
 *
 * Domain-separation convention: trailing '|' on ALL tags.
 * - Unsigned bundle chk : K12("QAIRGAP-UB-V1|" + net + "|" + lt + "|" + ep + "|" + b + "|" + ts.join(",") + "|" + (lbl ?? ""), 4) -> 8 uppercase hex
 * - Signed bundle chk   : K12("QAIRGAP-SB-V1|" + net + "|" + b + "|" + sigs.map(x => `${x.t}:${x.s}`).join(","), 4) -> 8 uppercase hex
 * - Seed fingerprint    : K12("QAIRGAP-FP-V1|" || publicKey32, 4) -> 8 uppercase hex
 * - Watchlist hash      : K12("QAIRGAP-WL-V1|" || identityUpperUtf8, 32) -> 64 lowercase hex
 */
import { k12 } from '@qubic-labs/schnorrq'
import { DOMAIN_TAGS, type QAirgapNetworkCode } from './constants.js'
import { bytesToHex, utf8ToBytes } from './encoding.js'
import type { SignedTickVariantV1 } from './bundle-schema.js'

/** Raw KT128 XOF hash (async — sponge absorbs via XOF). */
export async function k12Hash(input: Uint8Array, dkLen: number): Promise<Uint8Array> {
  return k12(input, dkLen)
}

/** Unsigned bundle checksum: 8 uppercase hex chars (4 bytes). Demo flag + lbl presence are
 *  bound into the preimage so stripping/injecting `"demo":true` invalidates chk (BLOCKER-1). */
export async function unsignedBundleChecksum(params: {
  net: QAirgapNetworkCode
  liveTick: number
  epoch: number
  baseB64: string
  targetTicks: readonly number[]
  label?: string | undefined
  demo?: boolean | undefined
}): Promise<string> {
  if (params.label !== undefined && params.label.length === 0) {
    throw new Error('unsignedBundleChecksum: empty label must be omitted, not passed as ""')
  }
  const preimage = utf8ToBytes(
    DOMAIN_TAGS.unsignedBundle +
      params.net +
      '|' +
      params.liveTick +
      '|' +
      params.epoch +
      '|' +
      params.baseB64 +
      '|' +
      params.targetTicks.join(',') +
      '|' +
      (params.label ?? '') +
      '|' +
      (params.demo === true ? '1' : '0'),
  )
  const digest = await k12Hash(preimage, 4)
  return bytesToHex(digest, false) // uppercase
}

/** Signed bundle checksum: 8 uppercase hex chars (4 bytes). Demo flag bound in (BLOCKER-1). */
export async function signedBundleChecksum(params: {
  net: QAirgapNetworkCode
  baseB64: string
  sigs: readonly SignedTickVariantV1[]
  demo?: boolean | undefined
}): Promise<string> {
  const preimage = utf8ToBytes(
    DOMAIN_TAGS.signedBundle +
      params.net +
      '|' +
      params.baseB64 +
      '|' +
      params.sigs.map((x) => `${x.t}:${x.s}`).join(',') +
      '|' +
      (params.demo === true ? '1' : '0'),
  )
  const digest = await k12Hash(preimage, 4)
  return bytesToHex(digest, false)
}

/** Seed fingerprint: first 8 uppercase hex chars of K12("QAIRGAP-FP-V1|" || publicKey32, 4). */
export async function seedFingerprintHex(publicKey32: Uint8Array): Promise<string> {
  const digest = await k12Hash(
    concatTagPublicKey(DOMAIN_TAGS.seedFingerprint, publicKey32),
    4,
  )
  return bytesToHex(digest, false)
}

/** Watchlist hash: 64 lowercase hex chars of K12("QAIRGAP-WL-V1|" || identityUpperUtf8, 32). */
export async function watchlistHashHex(identityUpper: string): Promise<string> {
  const digest = await k12Hash(utf8ToBytes(DOMAIN_TAGS.watchlist + identityUpper.trim().toUpperCase()), 32)
  return bytesToHex(digest, true) // lowercase
}

/** Dice entropy preimage (spec §6.2 step 2). */
export function dicePreimageBytes(normalizedDice: string, extraUserEntropy?: string): Uint8Array {
  return utf8ToBytes(DOMAIN_TAGS.dice + normalizedDice + '|' + (extraUserEntropy ?? ''))
}

/** Seed55 counter-stream block input (spec §6.2 step 4): tag || mixed64 || u32le(counter) = 86 bytes. */
export function seed55BlockInputBytes(mixed64: Uint8Array, counter: number): Uint8Array {
  if (mixed64.length !== 64) throw new Error('seed55BlockInputBytes: mixed64 must be 64 bytes')
  const tag = utf8ToBytes(DOMAIN_TAGS.seed55)
  const counterBytes = new Uint8Array(4)
  counterBytes[0] = counter & 0xff
  counterBytes[1] = (counter >>> 8) & 0xff
  counterBytes[2] = (counter >>> 16) & 0xff
  counterBytes[3] = (counter >>> 24) & 0xff
  const out = new Uint8Array(tag.length + 64 + 4)
  out.set(tag, 0)
  out.set(mixed64, tag.length)
  out.set(counterBytes, tag.length + 64)
  return out
}

function concatTagPublicKey(tag: string, publicKey32: Uint8Array): Uint8Array {
  const tagBytes = utf8ToBytes(tag)
  const out = new Uint8Array(tagBytes.length + publicKey32.length)
  out.set(tagBytes, 0)
  out.set(publicKey32, tagBytes.length)
  return out
}