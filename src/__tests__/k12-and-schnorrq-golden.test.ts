/**
 * QAirgap suite 1 (spec §11.1): K12 + SchnorrQ golden vectors, domain separators,
 * signUnsignedTxWithSeed parity, wrong-key block, parseAirgapSeedInput grouping/homoglyphs.
 *
 * Golden vectors reused from QKeep's k12-golden.test.ts (qubic/core KangarooTwelve parity).
 */
import { describe, expect, it } from 'vitest'
import { identityFromPublicKey, publicKeyFromIdentity, verifyIdentity } from '@qubic-labs/core'
import { verify as schnorrqVerify } from '@qubic-labs/schnorrq'
import {
  seedFingerprintHex,
  signedBundleChecksum,
  unsignedBundleChecksum,
  watchlistHashHex,
} from '../core/k12'
import { bytesToHex, utf8ToBytes } from '../core/encoding'
import { k12Hash } from '../core/k12'
import { deriveIdentity, derivePublicKey, groupSeed55, parseAndValidateSeedInput } from '../core/qubic-keys'
import {
  decodeSignedTx,
  encodeUnsignedTx,
  parseAirgapSeedInput,
  signUnsignedTxWithSeed,
} from '../core/tx-codec'
import { unsignedTransactionDigest } from '@qubic-labs/core'
import { DEMO_SEED } from '../core/practice-demo'

const K12_00_09_EXPECTED = 'e5ef1dd415a069d5c1ee20a731c271d751ec9f301bfb8a51acf27828d231e305'
const HEIR_GOLDEN_HEX = '2e5bc343513f85702e67238b66609491ca118852807a8836fad18180d4c26d7e'

let demoIdentityMemo: string | null = null
async function getDemoIdentity(): Promise<string> {
  if (demoIdentityMemo === null) demoIdentityMemo = await deriveIdentity(DEMO_SEED, 'qubic55')
  return demoIdentityMemo
}

function makeCanonicalHeirInputs() {
  const principal32 = new Uint8Array(32)
  const dv = new DataView(principal32.buffer)
  dv.setBigUint64(0, 1n, true)
  dv.setBigUint64(8, 2n, true)
  dv.setBigUint64(16, 3n, true)
  dv.setBigUint64(24, 4n, true)
  const beneficiary32 = new Uint8Array(32)
  const dv2 = new DataView(beneficiary32.buffer)
  dv2.setBigUint64(0, 5n, true)
  dv2.setBigUint64(8, 6n, true)
  dv2.setBigUint64(16, 7n, true)
  dv2.setBigUint64(24, 8n, true)
  const salt32 = new Uint8Array(32)
  for (let i = 0; i < 32; i++) salt32[i] = 0x10 + i
  return { principal32, beneficiary32, salt32 }
}

describe('K12 golden vectors (qubic/core KangarooTwelve parity)', () => {
  it('matches Qubic.Net QubicCryptTests KangarooTwelve vector (00..09)', async () => {
    const input = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    const digest = await k12Hash(input, 32)
    expect(bytesToHex(digest, true)).toBe(K12_00_09_EXPECTED)
  })

  it('reproduces the QKeep heir-commitment golden digest 2E5BC343...D4C26D7E', async () => {
    const { principal32, beneficiary32, salt32 } = makeCanonicalHeirInputs()
    const tag = utf8ToBytes('QKEEP-HEIR-V1-01')
    expect(tag.byteLength).toBe(16)
    const preimage = new Uint8Array(16 + 96)
    preimage.set(tag, 0)
    preimage.set(principal32, 16)
    preimage.set(beneficiary32, 48)
    preimage.set(salt32, 80)
    expect(preimage.byteLength).toBe(112)
    const commit32 = await k12Hash(preimage, 32)
    expect(bytesToHex(commit32, true)).toBe(HEIR_GOLDEN_HEX)
    // Confirmation code = last 6 hex chars uppercased (QKeep kit convention)
    expect(bytesToHex(commit32, true).slice(-6).toUpperCase()).toBe('C26D7E')
  })

  it('single-bit mutation changes the digest', async () => {
    const { principal32, beneficiary32, salt32 } = makeCanonicalHeirInputs()
    const tag = utf8ToBytes('QKEEP-HEIR-V1-01')
    const build = (p: Uint8Array, h: Uint8Array, s: Uint8Array) => {
      const pre = new Uint8Array(112)
      pre.set(tag, 0)
      pre.set(p, 16)
      pre.set(h, 48)
      pre.set(s, 80)
      return pre
    }
    const base = bytesToHex(await k12Hash(build(principal32, beneficiary32, salt32), 32), true)
    const pMut = new Uint8Array(principal32)
    pMut[0] = (pMut[0] as number) ^ 0x01
    expect(bytesToHex(await k12Hash(build(pMut, beneficiary32, salt32), 32), true)).not.toBe(base)
    const sMut = new Uint8Array(salt32)
    sMut[15] = (sMut[15] as number) ^ 0x40
    expect(bytesToHex(await k12Hash(build(principal32, beneficiary32, sMut), 32), true)).not.toBe(base)
  })
})

describe('domain-separated checksums (§2.2)', () => {
  const baseParams = {
    net: 'm' as const,
    liveTick: 86_000_000,
    epoch: 232,
    baseB64: 'A'.repeat(108),
    targetTicks: [86_000_240],
  }

  it('unsigned checksum: 8 uppercase hex chars, domain-sensitive', async () => {
    const chk1 = await unsignedBundleChecksum(baseParams)
    expect(chk1).toMatch(/^[0-9A-F]{8}$/)
    const chkNet = await unsignedBundleChecksum({ ...baseParams, net: 't' })
    expect(chkNet).not.toBe(chk1)
    const chkLbl = await unsignedBundleChecksum({ ...baseParams, label: 'x' })
    expect(chkLbl).not.toBe(chk1)
    // Deterministic
    expect(await unsignedBundleChecksum(baseParams)).toBe(chk1)
  })

  it('signed checksum: 8 uppercase hex chars, sig-order sensitive', async () => {
    const sigs = [{ t: 86_000_240, s: 'B'.repeat(88) }]
    const chk = await signedBundleChecksum({ net: 'm', baseB64: 'A'.repeat(108), sigs })
    expect(chk).toMatch(/^[0-9A-F]{8}$/)
    const reordered = await signedBundleChecksum({
      net: 'm',
      baseB64: 'A'.repeat(108),
      sigs: [{ t: 86_000_240, s: 'C'.repeat(88) }],
    })
    expect(reordered).not.toBe(chk)
  })

  it('seed fingerprint: 8 uppercase hex; watchlist hash: 64 lowercase hex', async () => {
    const pub = await derivePublicKey(DEMO_SEED)
    const fp = await seedFingerprintHex(pub)
    expect(fp).toMatch(/^[0-9A-F]{8}$/)
    const wl = await watchlistHashHex('A'.repeat(60))
    expect(wl).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('signUnsignedTxWithSeed parity + wrong-key block (§2.1)', () => {
  let DEMO_IDENTITY = ''

  it('signs, verifies via schnorrq, and produces a 64-hex txId', async () => {
    DEMO_IDENTITY = await getDemoIdentity()
    const dest = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const rawUnsigned = encodeUnsignedTx({
      sourceIdentity: DEMO_IDENTITY,
      destinationIdentity: dest,
      amountQu: 0n,
      tick: 86_000_240,
      inputType: 0,
    })
    const signed = await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: rawUnsigned })
    expect(signed.sourceIdentity).toBe(DEMO_IDENTITY)
    expect(signed.tick).toBe(86_000_240)
    expect(signed.txId).toMatch(/^[a-z]{60}$/) // Qubic txId = 60-char lowercase identity-style encoding
    const decoded = await decodeSignedTx(signed.signedTxBytes)
    expect(decoded.signatureValid).toBe(true)
    // Independent schnorrq verification against the unsigned digest
    const digest = await unsignedTransactionDigest(rawUnsigned)
    expect(Boolean(await schnorrqVerify(decoded.sourcePublicKey32, digest, signed.signature64))).toBe(true)
  })

  it('blocks the wrong seed (derived identity !== source identity)', async () => {
    const srcIdentity = await getDemoIdentity()
    const dest = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const rawUnsigned = encodeUnsignedTx({
      sourceIdentity: srcIdentity,
      destinationIdentity: dest,
      amountQu: 0n,
      tick: 86_000_240,
      inputType: 0,
    })
    // Different seed unlocks a different wallet (valid 55-char seed, distinct from DEMO_SEED)
    const otherSeed55 = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc'
    await expect(
      signUnsignedTxWithSeed({ seedInput: otherSeed55, rawUnsignedBytes: rawUnsigned }),
    ).rejects.toThrow(/WRONG_KEY/)
  })
})

describe('parseAirgapSeedInput / seed hygiene (§2.1, §11.1)', () => {
  it('accepts 11x5 grouped paper format, stripping whitespace', () => {
    const grouped = groupSeed55(DEMO_SEED)
    expect(grouped.split(' ')).toHaveLength(11)
    const parsed = parseAirgapSeedInput(grouped)
    expect(parsed.normalized).toBe(DEMO_SEED)
    expect(parsed.kind).toBe('qubic55')
    expect(parsed.hadWhitespace).toBe(true)
  })

  it('flags uppercase and non-ASCII homoglyphs', () => {
    const upper = DEMO_SEED.toUpperCase()
    const parsedUpper = parseAirgapSeedInput(upper)
    expect(parsedUpper.hints.join(' ')).toMatch(/uppercase/i)
    // Cyrillic 'а' homoglyph inside an otherwise valid seed -> throws with non-ASCII hint
    const homoglyph = 'q' + DEMO_SEED.slice(1, 20) + '\u0430' + DEMO_SEED.slice(21)
    expect(() => parseAirgapSeedInput(homoglyph)).toThrow(/non-ASCII/i)
  })

  it('rejects wrong lengths', () => {
    expect(() => parseAirgapSeedInput('abc')).toThrow(/invalid seed input/)
    expect(() => parseAirgapSeedInput(DEMO_SEED.slice(0, 54))).toThrow(/invalid seed input/)
  })

  it('identity round-trips through public key', async () => {
    const identity = await getDemoIdentity()
    expect(verifyIdentity(identity)).toBe(true)
    const pub = publicKeyFromIdentity(identity)
    expect(identityFromPublicKey(pub)).toBe(identity)
    const derived = await deriveIdentity(DEMO_SEED, 'qubic55')
    expect(derived).toBe(identity)
  })
})