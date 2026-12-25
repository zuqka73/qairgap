/**
 * QAirgap suite 3 (spec §11.3): bundle schemas, QR transport boundaries, checksum hygiene.
 * Wire byte counts verified against the §8.2 table (calibrated 2026-12-25: all 8 exact).
 */
import { describe, expect, it } from 'vitest'
import {
  QAirgapBundleError,
  createSignedBundle,
  createUnsignedBundle,
  detectSensitiveRecoveryKitJson,
  parseAndVerifySignedBundle,
  parseAndVerifyUnsignedBundle,
} from '../core/bundle-schema'
import { encodeUnsignedTx } from '../core/tx-codec'
import { cloneUnsignedTxWithTick, signUnsignedTxWithSeed } from '../core/tx-codec'
import { base64ToBytes, bytesToBase64 } from '../core/encoding'
import {
  DEMO_EPOCH,
  DEMO_LIVE_TICK,
  DEMO_SEED,
  buildDemoHeartbeatPayload,
  demoIdentity,
} from '../core/practice-demo'

const T1 = DEMO_LIVE_TICK + 240
const T3_FIRST = DEMO_LIVE_TICK + 120
const T3 = [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360]

async function fixtures() {
  const identity = await demoIdentity()
  const stdTx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T1, inputType: 0 })
  const stdTx3 = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T3_FIRST, inputType: 0 })
  const qkp1Tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T1, inputType: 20811, inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH) })
  const qkp1Tx3 = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T3_FIRST, inputType: 20811, inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH) })
  return { identity, stdTx, stdTx3, qkp1Tx, qkp1Tx3 }
}

async function signVariants(baseUnsignedTx: Uint8Array, ticks: number[]) {
  const variants: Array<{ tick: number; signature64: Uint8Array }> = []
  for (const t of ticks) {
    const variant = cloneUnsignedTxWithTick(baseUnsignedTx, t)
    const signed = await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: variant })
    variants.push({ tick: t, signature64: signed.signature64 })
  }
  return variants
}

describe('§8.2 exact wire byte counts (calibrated, all 8 exact)', () => {
  it('unsigned bundles match the table exactly', async () => {
    const { stdTx, stdTx3, qkp1Tx, qkp1Tx3 } = await fixtures()
    const u1 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const u3 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx3, targetTicks: T3 })
    const q1 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: qkp1Tx, targetTicks: [T1] })
    const q3 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: qkp1Tx3, targetTicks: T3 })
    expect(u1.byteLength).toBe(196)
    expect(u3.byteLength).toBe(214)
    expect(q1.byteLength).toBe(280)
    expect(q3.byteLength).toBe(298)
  })

  it('signed bundles match the table exactly (incl. 3-tick QKP1 = 580B)', async () => {
    const { stdTx, stdTx3, qkp1Tx, qkp1Tx3 } = await fixtures()
    const s1 = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx, variants: await signVariants(stdTx, [T1]) })
    const s3 = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx3, variants: await signVariants(stdTx3, T3) })
    const q1 = await createSignedBundle({ net: 'm', baseUnsignedTx: qkp1Tx, variants: await signVariants(qkp1Tx, [T1]) })
    const q3 = await createSignedBundle({ net: 'm', baseUnsignedTx: qkp1Tx3, variants: await signVariants(qkp1Tx3, T3) })
    expect(s1.byteLength).toBe(276)
    expect(s3.byteLength).toBe(496)
    expect(q1.byteLength).toBe(360)
    expect(q3.byteLength).toBe(580)
  })
})

describe('transport boundaries (§8.2: qr-ok iff inputSize <= 300 && byteLength <= 950)', () => {
  it('inputSize 300 signed 3-tick (896B) stays single-QR', async () => {
    const identity = await demoIdentity()
    const tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T3_FIRST, inputType: 20811, inputBytes: new Uint8Array(300).fill(9) })
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: tx, targetTicks: T3 })
    expect(u.bundle.ts.length).toBe(3)
    const s = await createSignedBundle({ net: 'm', baseUnsignedTx: tx, variants: await signVariants(tx, T3) })
    expect(s.byteLength).toBe(896)
    expect(s.transport).toBe('qr-ok')
  })

  it('inputSize 301 flips to file-required', async () => {
    const identity = await demoIdentity()
    const tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T1, inputType: 999, inputBytes: new Uint8Array(301).fill(9) })
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: tx, targetTicks: [T1] })
    expect(u.transport).toBe('file-required')
  })

  it('inputSize 400 signed 3-tick exceeds 950B wire cap', async () => {
    const identity = await demoIdentity()
    const tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T3_FIRST, inputType: 999, inputBytes: new Uint8Array(400).fill(9) })
    const s = await createSignedBundle({ net: 'm', baseUnsignedTx: tx, variants: await signVariants(tx, T3) })
    expect(s.byteLength).toBeGreaterThan(950)
    expect(s.transport).toBe('file-required')
  })
})

describe('label hygiene + checksum binding (§2.2)', () => {
  it('lbl is included in chk and emitted in JSON', async () => {
    const { stdTx } = await fixtures()
    const without = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const withLbl = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1], label: 'vacation' })
    expect(withLbl.bundle.chk).not.toBe(without.bundle.chk)
    expect(withLbl.json).toContain('"lbl":"vacation"')
    const parsed = await parseAndVerifyUnsignedBundle(withLbl.json)
    expect(parsed.bundle.lbl).toBe('vacation')
  })

  it('rejects newline, RTL-override, and >48-char labels', async () => {
    const { stdTx } = await fixtures()
    const base = { net: 'm' as const, liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] }
    await expect(createUnsignedBundle({ ...base, label: 'ok\nnewline' })).rejects.toThrow(QAirgapBundleError)
    await expect(createUnsignedBundle({ ...base, label: 'evil\u202E.exe' })).rejects.toThrow(QAirgapBundleError)
    await expect(createUnsignedBundle({ ...base, label: 'x'.repeat(49) })).rejects.toThrow(QAirgapBundleError)
  })
})

describe('cross-kind + sensitive-kit detection', () => {
  it('WRONG_BUNDLE_KIND both directions', async () => {
    const { stdTx } = await fixtures()
    const unsigned = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const signed = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx, variants: await signVariants(stdTx, [T1]) })
    await expect(parseAndVerifyUnsignedBundle(signed.json)).rejects.toThrow(/WRONG_BUNDLE_KIND|expected unsigned/)
    const err = await parseAndVerifySignedBundle(unsigned.json).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(QAirgapBundleError)
    expect((err as QAirgapBundleError).code).toBe('WRONG_BUNDLE_KIND')
  })

  it('detects Heir_Recovery_Kit secrets', () => {
    expect(detectSensitiveRecoveryKitJson('{"saltHex":"abc","heirSeed":"def"}')).toBe(true)
    expect(detectSensitiveRecoveryKitJson('{"wrapKeyHex":"123"}')).toBe(true)
    expect(detectSensitiveRecoveryKitJson('{"offchainClaim":true}')).toBe(true)
    expect(detectSensitiveRecoveryKitJson('{"v":1,"k":"u","net":"m"}')).toBe(false)
  })
})

describe('strict input hygiene (§2.2)', () => {
  it('rejects __proto__ keys', async () => {
    const { stdTx } = await fixtures()
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const poisoned = u.json.replace('{"v":1', '{"__proto__":{"x":1},"v":1')
    const err = await parseAndVerifyUnsignedBundle(poisoned).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(QAirgapBundleError)
    expect((err as QAirgapBundleError).code).toBe('INVALID_STRUCTURE')
  })

  it('rejects >64KB raw JSON', async () => {
    const { stdTx } = await fixtures()
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const huge = u.json.replace('{"v":1', `{"pad":"${'a'.repeat(70000)}","v":1`)
    const err = await parseAndVerifyUnsignedBundle(huge).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('rejects malformed JSON and unsupported versions', async () => {
    await expect(parseAndVerifyUnsignedBundle('not json')).rejects.toThrow(QAirgapBundleError)
    const { stdTx } = await fixtures()
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    const v2 = u.json.replace('"v":1', '"v":2')
    const err = await parseAndVerifyUnsignedBundle(v2).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('UNSUPPORTED_VERSION')
  })

  it('rejects ts/sigs lengths 0|2|4 and non-ascending ticks', async () => {
    const { stdTx } = await fixtures()
    const u = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [T1] })
    for (const ts of ['[]', `[${T1},${T1}]`, `[${T3[2]},${T3[1]},${T3[0]},${T3[0]}]`]) {
      const mutated = u.json.replace(/"ts":\[[^\]]*\]/, `"ts":${ts}`)
      const err = await parseAndVerifyUnsignedBundle(mutated).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(QAirgapBundleError)
    }
    // sigs[0].t must equal base tx tick
    const signed = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx, variants: await signVariants(stdTx, [T1]) })
    const wrongTick = signed.json.replace(`"t":${T1}`, `"t":${T1 + 1}`)
    const err2 = await parseAndVerifySignedBundle(wrongTick).catch((e: unknown) => e)
    expect(err2).toBeInstanceOf(QAirgapBundleError)
  })
})

describe('signed bundle verification', () => {
  it('verifies signatures, session matching, and checksum binding', async () => {
    // Consistent 3-tick fixture: base tx carries the FIRST slot tick (T3_FIRST)
    const identity = await demoIdentity()
    const baseTx3 = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: T3_FIRST, inputType: 0 })
    const sConsistent = await createSignedBundle({ net: 'm', baseUnsignedTx: baseTx3, variants: await signVariants(baseTx3, T3) })

    const parsed = await parseAndVerifySignedBundle(sConsistent.json)
    expect(parsed.bundle.sigs.length).toBe(3)
    expect(parsed.expandedSignedTxs.every((x) => x.decoded.signatureValid)).toBe(true)
    expect(parsed.matchesActiveSession).toBeNull()

    const match = await parseAndVerifySignedBundle(sConsistent.json, sConsistent.bundle.b)
    expect(match.matchesActiveSession).toBe(true)
    const mismatch = await parseAndVerifySignedBundle(sConsistent.json, 'WRONGBASE')
    expect(mismatch.matchesActiveSession).toBe(false)

    // Tampered checksum -> CHECKSUM_MISMATCH
    const tampered = sConsistent.json.replace(/"chk":"[0-9A-F]{8}"/, '"chk":"00000000"')
    const err = await parseAndVerifySignedBundle(tampered).catch((e: unknown) => e)
    expect((err as QAirgapBundleError).code).toBe('CHECKSUM_MISMATCH')
  })

  it('demo bundles round-trip with demo flag', async () => {
    const { buildDemoUnsignedBundle, buildDemoSignedBundle } = await import('../core/practice-demo')
    const demo = await buildDemoUnsignedBundle({ targetTicks: [T1] })
    expect(demo.bundle.demo).toBe(true)
    const parsed = await parseAndVerifyUnsignedBundle(demo.json)
    expect(parsed.bundle.demo).toBe(true)
    const round = await buildDemoSignedBundle({ targetTicks: [T1] })
    const signedParsed = await parseAndVerifySignedBundle(round.signed.json)
    expect(signedParsed.bundle.demo).toBe(true)
    expect(signedParsed.expandedSignedTxs[0]?.decoded.signatureValid).toBe(true)
  })
})