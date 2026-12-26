/**
 * Suite 9 — QKP1 HEARTBEAT encoder round-trip + validation (Commit 3, Watch Tab B).
 *
 * The encoder is the mirror of the mainnet-proven decoder: every encoded payload
 * must survive `tryDecodeOffchainAnchor` with identical fields, and with demo-
 * equivalent parameters it must be byte-identical to `buildDemoHeartbeatPayload`.
 */
import { describe, expect, it } from 'vitest'
import {
  encodeOffchainHeartbeatAnchor,
  tryDecodeOffchainAnchor,
} from '../core/offchain-anchor'
import { buildDemoHeartbeatPayload, DEMO_EPOCH, DEMO_VAULT_NONCE } from '../core/practice-demo'

function demoParams() {
  return {
    beneficiaryCommitHash32: new Uint8Array(32).fill(0xaa),
    kitCheckTag4: new Uint8Array(4).fill(0xde),
    vaultNonce: DEMO_VAULT_NONCE,
    graceEpochs: 4,
    nudgeEpochs: 2,
    challengeEpochs: 2,
    anchorEpochHint: DEMO_EPOCH,
    flags: 1,
  }
}

describe('encodeOffchainHeartbeatAnchor — round-trip', () => {
  it('is byte-identical to the mainnet-proven demo builder', () => {
    const encoded = encodeOffchainHeartbeatAnchor(demoParams())
    const demo = buildDemoHeartbeatPayload(DEMO_EPOCH)
    expect(encoded.length).toBe(demo.length)
    expect(Buffer.from(encoded).equals(Buffer.from(demo))).toBe(true)
  })

  it('round-trips every field through the decoder', () => {
    const params = demoParams()
    const encoded = encodeOffchainHeartbeatAnchor(params)
    const decoded = tryDecodeOffchainAnchor(encoded)
    expect(decoded).not.toBeNull()
    if (!decoded || decoded.opcode !== 0x01) return // narrow to DecodedHeartbeatAnchor
    expect(decoded.opcode).toBe(0x01) // HEARTBEAT
    expect(Buffer.from(decoded.beneficiaryCommitHash32).equals(Buffer.from(params.beneficiaryCommitHash32))).toBe(true)
    expect(Buffer.from(decoded.kitCheckTag4).equals(Buffer.from(params.kitCheckTag4))).toBe(true)
    expect(decoded.vaultNonce).toBe(params.vaultNonce)
    expect(decoded.graceEpochs).toBe(params.graceEpochs)
    expect(decoded.nudgeEpochs).toBe(params.nudgeEpochs)
    expect(decoded.challengeEpochs).toBe(params.challengeEpochs)
  })

  it('round-trips boundary timer values', () => {
    for (const [grace, nudge, challenge] of [
      [2, 1, 1],
      [52, 12, 12],
      [17, 6, 9],
    ] as const) {
      const encoded = encodeOffchainHeartbeatAnchor({
        ...demoParams(),
        graceEpochs: grace,
        nudgeEpochs: nudge,
        challengeEpochs: challenge,
      })
      const decoded = tryDecodeOffchainAnchor(encoded)
      expect(decoded).not.toBeNull()
      if (!decoded || decoded.opcode !== 0x01) continue
      expect(decoded.graceEpochs).toBe(grace)
      expect(decoded?.nudgeEpochs).toBe(nudge)
      expect(decoded?.challengeEpochs).toBe(challenge)
    }
  })

  it('round-trips a large nonce and epoch hint', () => {
    const encoded = encodeOffchainHeartbeatAnchor({
      ...demoParams(),
      vaultNonce: 0xdeadbeefcafebaben,
      anchorEpochHint: 9999,
    })
    const decoded = tryDecodeOffchainAnchor(encoded)
    if (!decoded || decoded.opcode !== 0x01) throw new Error('not a heartbeat anchor')
    expect(decoded.vaultNonce).toBe(0xdeadbeefcafebaben)
  })
})

describe('encodeOffchainHeartbeatAnchor — validation (decoder mirror)', () => {
  const base = demoParams()

  it('rejects zero-length or wrong-length beneficiary', () => {
    expect(() =>
      encodeOffchainHeartbeatAnchor({ ...base, beneficiaryCommitHash32: new Uint8Array(31) }),
    ).toThrow(RangeError)
    expect(() =>
      encodeOffchainHeartbeatAnchor({ ...base, beneficiaryCommitHash32: new Uint8Array(32) }),
    ).toThrow(/non-zero/)
  })

  it('rejects wrong-length kit check tag', () => {
    expect(() =>
      encodeOffchainHeartbeatAnchor({ ...base, kitCheckTag4: new Uint8Array(3) }),
    ).toThrow(RangeError)
  })

  it('rejects zero nonce', () => {
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, vaultNonce: 0n })).toThrow(/positive u64/)
  })

  it('rejects out-of-range timers', () => {
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, graceEpochs: 1 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, graceEpochs: 53 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, nudgeEpochs: 0 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, nudgeEpochs: 13 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, challengeEpochs: 0 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, challengeEpochs: 13 })).toThrow(RangeError)
  })

  it('rejects out-of-range epoch hint', () => {
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, anchorEpochHint: -1 })).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor({ ...base, anchorEpochHint: 10000 })).toThrow(RangeError)
  })
})