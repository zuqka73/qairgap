/**
 * QAirgap regression suite — one test per finding from the Dec 25/26 adversarial review
 * (REVIEW_ANSWER_QAIRGAP_C1.md): BLOCKER-1/2, MAJOR-1..10, selected MINORS.
 */
import { describe, expect, it } from 'vitest'
import {
  QAirgapBundleError,
  createSignedBundle,
  createUnsignedBundle,
  detectSensitiveRecoveryKitJson,
  parseAndVerifySignedBundle,
  parseAndVerifyUnsignedBundle,
  type UnsignedBundleV1,
} from '../core/bundle-schema'
import { signedBundleChecksum } from '../core/k12'
import {
  cloneUnsignedTxWithTick,
  encodeUnsignedTx,
  signUnsignedTxWithSeed,
  unsignedTxId,
} from '../core/tx-codec'
import { base64ToBytes } from '../core/encoding'
import { validateDiceQuality, generateSeedWithDice } from '../core/entropy'
import { auditSeedOffline, parseWatchlistSnapshot } from '../core/seed-auditor'
import { assertMonotonicTick, resolveTickProfile } from '../core/tick-lead'
import { networkInfo } from '../core/qubic-net-import'
import { buildPlainEnglishReview } from '../core/review-decoder'
import { decodeUnsignedTx } from '../core/tx-codec'
import { deriveIdentity } from '../core/qubic-keys'
import { buildDemoUnsignedBundle, buildDemoHeartbeatPayload, DEMO_LIVE_TICK, DEMO_EPOCH, DEMO_SEED, demoIdentity } from '../core/practice-demo'

const T1 = DEMO_LIVE_TICK + 240

async function stdFixture() {
  const identity = await demoIdentity()
  const tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T1, inputType: 0 })
  return { identity, tx }
}

describe('BLOCKER-1: demo flag + lbl bound into checksum', () => {
  it('stripping "demo":true from a demo bundle => CHECKSUM_MISMATCH', async () => {
    const demo = await buildDemoUnsignedBundle({ targetTicks: [T1] })
    const stripped = demo.json.replace(',"demo":true', '')
    expect(stripped).not.toBe(demo.json)
    const err = await parseAndVerifyUnsignedBundle(stripped).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('CHECKSUM_MISMATCH')
  })

  it('injecting "demo":true into a REAL signed bundle => CHECKSUM_MISMATCH (no SchnorrQ bypass)', async () => {
    const { tx } = await stdFixture()
    const signed = await createSignedBundle({
      net: 'm',
      baseUnsignedTx: tx,
      variants: [{ tick: T1, signature64: (await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: tx })).signature64 }],
    })
    const injected = signed.json.replace('"sigs":', '"demo":true,"sigs":')
    const err = await parseAndVerifySignedBundle(injected).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('CHECKSUM_MISMATCH')
  })

  it('empty-string lbl rejected at create AND parse', async () => {
    const { tx } = await stdFixture()
    await expect(
      createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: tx, targetTicks: [T1], label: '' }),
    ).rejects.toThrow(QAirgapBundleError)
    const good = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: tx, targetTicks: [T1] })
    const emptyLbl = good.json.replace('"ts":', '"lbl":"","ts":')
    const err = await parseAndVerifyUnsignedBundle(emptyLbl).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('INVALID_STRUCTURE')
  })
})

describe('MAJOR-1: unsignedTxId works on standard 80B transfers', () => {
  it('does not throw RangeError on <144B unsigned txs', async () => {
    const { tx } = await stdFixture()
    expect(tx.length).toBe(80)
    const id = await unsignedTxId(tx)
    expect(id).toMatch(/^[0-9A-F]{64}$/)
  })
})

describe('MAJOR-2: NULL public key identities rejected at encode', () => {
  it('the checksum-valid NULL-key identity (56xA + FXIB) throws', async () => {
    // publicKeyFromIdentity('A'*60) fails the checksum outright; the reviewer's PoC used the
    // checksum-VALID all-null identity, which decodes to a 32-byte zero key.
    const nullIdentity = 'A'.repeat(56) + 'FXIB'
    expect(nullIdentity.length).toBe(60)
    expect(() =>
      encodeUnsignedTx({ sourceIdentity: nullIdentity, destinationIdentity: nullIdentity, amountQu: 0n, tick: T1, inputType: 0 }),
    ).toThrow(/NULL public key/)
  })
})

describe('MAJOR-3/4/5: bundle parse hardening', () => {
  it('sigs[i].s as array => INVALID_STRUCTURE (no String() coercion bypass)', async () => {
    const { tx } = await stdFixture()
    const signed = await createSignedBundle({
      net: 'm',
      baseUnsignedTx: tx,
      variants: [{ tick: T1, signature64: (await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: tx })).signature64 }],
    })
    const obj = JSON.parse(signed.json) as Record<string, unknown>
    const sigs = obj['sigs'] as Array<Record<string, unknown>>
    const first = sigs[0] as Record<string, unknown>
    sigs[0] = { ...first, s: [first['s'] as string] } // wrap in array
    const err = await parseAndVerifySignedBundle(JSON.stringify(obj)).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('INVALID_STRUCTURE')
  })

  it('Heir_Recovery_Kit.json => SENSITIVE_KIT_DETECTED, arbitrary JSON => INVALID_STRUCTURE', async () => {
    const kit = JSON.stringify({ vaultIdentity: 'X'.repeat(60), saltHex: 'ab', heirSeed: 'cd', wrapKeyHex: 'ef' })
    const err1 = await parseAndVerifyUnsignedBundle(kit).catch((e: unknown) => e)
    expect((err1 as QAirgapBundleError).code).toBe('SENSITIVE_KIT_DETECTED')
    const err2 = await parseAndVerifyUnsignedBundle('{"foo":"bar"}').catch((e: unknown) => e)
    expect((err2 as QAirgapBundleError).code).toBe('INVALID_STRUCTURE')
  })

  it('nested unicode-escaped kit key detected', () => {
    // \u0073altHex parses to saltHex — recursive walk must catch it
    const nested = '{"wrapper":{"\\u0073altHex":"ab"}}'
    expect(detectSensitiveRecoveryKitJson(nested)).toBe(true)
  })

  it('sigs[0].t mismatch with VALID chk => INVALID_STRUCTURE (before crypto)', async () => {
    const { tx } = await stdFixture()
    const unsignedBundle = (await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: tx, targetTicks: [T1] })).bundle
    const sig64 = (await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: cloneUnsignedTxWithTick(tx, T1 + 10) })).signature64
    // Hand-craft: bundle whose sigs[0].t = T1+10 but base tx tick = T1, with chk recomputed over those sigs
    const { bytesToBase64 } = await import('../core/encoding')
    const sigs = [{ t: T1 + 10, s: bytesToBase64(sig64) }]
    const chk = await signedBundleChecksum({ net: 'm', baseB64: unsignedBundle.b, sigs })
    const crafted = JSON.stringify({ v: 1, k: 's', net: 'm', b: unsignedBundle.b, sigs, chk })
    const err = await parseAndVerifySignedBundle(crafted).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('INVALID_STRUCTURE')
  })
})

describe('MAJOR-6/7: auditor sequence + keyboard-walk fixes', () => {
  it('zig-zag "abab..." does NOT trigger ALPHABET_SEQUENCE; "abcdef" does', async () => {
    const zigzag = 'ab'.repeat(27) + 'c' // 55 chars — repeating-period FAIL expected, but NOT alphabet-sequence
    const zig = await auditSeedOffline({ seedInput: zigzag })
    expect(zig.findings.some((f) => f.code === 'ALPHABET_SEQUENCE')).toBe(false)
    const seq = 'abcdef' + 'mzx'.repeat(16) + 'q' // contains a true 6-run
    expect(seq.length).toBe(55)
    const seqR = await auditSeedOffline({ seedInput: seq })
    expect(seqR.findings.some((f) => f.code === 'ALPHABET_SEQUENCE')).toBe(true)
  })

  it('7-char bottom-row walk "zxcvbnm" is detected', async () => {
    const walk = 'zxcvbnm' + 'aq'.repeat(24) // 7 + 48 = 55
    expect(walk.length).toBe(55)
    const r = await auditSeedOffline({ seedInput: walk })
    expect(r.findings.some((f) => f.code === 'KNOWN_TEST_OR_KEYBOARD_SEED')).toBe(true)
  })
})

describe('MAJOR-8: hex64 watchlist guard + deriveIdentity error', () => {
  it('hex64 seed does not falsely claim a watchlist check', async () => {
    const realIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const wl = parseWatchlistSnapshot(JSON.stringify({
      schema: 'qairgap-watchlist-v1', label: 'x', updatedAt: '2026-12-26T00:00:00Z',
      format: 'identities', entries: [realIdentity],
    }))
    const hexSeed = '0123456789abcdef'.repeat(4) // 64 hex chars
    const r = await auditSeedOffline({ seedInput: hexSeed, watchlist: wl })
    expect(r.watchlistChecked).toBeNull()
    expect(r.findings.some((f) => f.code === 'WATCHLIST_MATCH')).toBe(false)
  })

  it('deriveIdentity(hex64) throws a clear error, not RangeError', async () => {
    await expect(deriveIdentity('0123456789abcdef'.repeat(4), 'hex64')).rejects.toThrow(/no Qubic identity mapping/)
  })
})

describe('MAJOR-9: localhost hostname parsing', () => {
  it('evil-localhost.attacker.com gets the MAINNET profile', () => {
    expect(resolveTickProfile('c', 'https://evil-localhost.attacker.com/rpc').minBuildLeadTicks).toBe(60)
    expect(networkInfo('c', 'https://evil-localhost.attacker.com/rpc').profile.minBuildLeadTicks).toBe(60)
    expect(resolveTickProfile('c', 'https://rpc.example.com/?ref=localhost').minBuildLeadTicks).toBe(60)
    expect(resolveTickProfile('c', 'http://localhost:18090').minBuildLeadTicks).toBe(10)
    expect(resolveTickProfile('c', 'http://127.0.0.1:8080/rpc').minBuildLeadTicks).toBe(10)
  })
})

describe('MAJOR-10: dice period >=7 + wave patterns rejected', () => {
  it('period-7 pattern "1234562"x15 rejected', () => {
    const dice = '1234562'.repeat(15) // 105 rolls
    expect(dice.length).toBe(105)
    const check = validateDiceQuality(dice, 50)
    expect(check.valid).toBe(false)
    expect(check.rejectionReason).toMatch(/repeating period/)
  })

  it('thumb-oscillation wave "123456654321"x9 rejected', () => {
    const dice = '123456654321'.repeat(9) // 108 rolls
    expect(dice.length).toBe(108)
    const check = validateDiceQuality(dice, 50)
    expect(check.valid).toBe(false)
  })
})

describe('MINOR-1/3: deterministic mode + monotonic guard', () => {
  it('dice-only-deterministic never calls getRandomValues', async () => {
    const throwingRV = (): Uint8Array => { throw new Error('getRandomValues must not be called in dice-only mode') }
    let dice = ''
    const rand = (() => { let a = 99; return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296 } })()
    for (let i = 0; i < 100; i++) dice += String(1 + Math.floor(rand() * 6))
    const result = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: dice, getRandomValues: throwingRV as never })
    expect(result.seed55).toMatch(/^[a-z]{55}$/)
  })

  it('assertMonotonicTick: backward jump + NaN throw, forward passes', () => {
    expect(() => assertMonotonicTick(100, 101)).toThrow(/backward tick jump/)
    expect(() => assertMonotonicTick(NaN, 100)).toThrow(/non-integer/)
    expect(() => assertMonotonicTick(100, NaN)).toThrow(/non-integer/)
    expect(() => assertMonotonicTick(102, 101)).not.toThrow()
    expect(() => assertMonotonicTick(101, 101)).not.toThrow()
  })
})

describe('MINOR-4: dual-anomaly warnings + dynamic time window', () => {
  it('amount>0 AND non-self => BOTH warnings fire', async () => {
    const me = await demoIdentity()
    const other = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const raw = encodeUnsignedTx({
      sourceIdentity: me, destinationIdentity: other, amountQu: 500n, tick: T1,
      inputType: 20811, inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH),
    })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm' })
    expect(r.riskLevel).toBe('danger')
    expect(r.warnings.filter((w) => /carries/.test(w))).toHaveLength(1)
    expect(r.warnings.filter((w) => /DIFFERENT wallet/.test(w))).toHaveLength(1)
  })

  it('single-tick window copy adapts to the actual lead', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: DEMO_LIVE_TICK + 60, inputType: 0 })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [DEMO_LIVE_TICK + 60], net: 'm', liveTickHint: DEMO_LIVE_TICK })
    const windowRow = r.summaryRows.find((row) => row.label === 'Time Window')
    expect(windowRow?.value).toBe('Valid for ~1 to 2 minutes')
  })
})