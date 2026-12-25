/**
 * QAirgap suite 7 (spec §11.7): plain-English review decoder — standard transfer, all 6
 * QKP1 opcodes, danger escalation, watchlist alert, non-mainnet replay warning.
 */
import { describe, expect, it } from 'vitest'
import { buildPlainEnglishReview } from '../core/review-decoder'
import { decodeUnsignedTx, encodeUnsignedTx } from '../core/tx-codec'
import { parseWatchlistSnapshot } from '../core/seed-auditor'
import { DEMO_EPOCH, DEMO_LIVE_TICK, buildDemoHeartbeatPayload, demoIdentity } from '../core/practice-demo'

const T1 = DEMO_LIVE_TICK + 240
const T3 = [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360]

function qkp1Header(opcode: number, epochHint = DEMO_EPOCH, flags = 0): Uint8Array {
  const buf = new Uint8Array(12)
  const dv = new DataView(buf.buffer)
  dv.setUint32(0, 0x31504b51, true) // "QKP1"
  buf[4] = 1 // wire version
  buf[5] = opcode
  buf[6] = flags
  dv.setUint16(8, epochHint, true)
  return buf
}

function withFields(header: Uint8Array, fields: Array<[number, Uint8Array | bigint]>): Uint8Array {
  // fields: [offset, 32B bytes | bigint nonce (u64LE)]
  let total = 12
  for (const [off, val] of fields) total = Math.max(total, off + (typeof val === 'bigint' ? 8 : val.length))
  const buf = new Uint8Array(total)
  buf.set(header, 0)
  for (const [off, val] of fields) {
    if (typeof val === 'bigint') new DataView(buf.buffer).setBigUint64(off, val, true)
    else buf.set(val, off)
  }
  return buf
}

const COMMIT32 = new Uint8Array(32).fill(0xaa)
const PUB32 = new Uint8Array(32).fill(0xbb)
const DIGEST32 = new Uint8Array(32).fill(0xcc)
const SALT32 = new Uint8Array(32).fill(0x11)
const KITTAG4 = new Uint8Array([0xde, 0xad, 0xbe, 0xef])

function heartbeatPayload(): Uint8Array {
  return withFields(qkp1Header(0x01), [
    [12, COMMIT32], [44, KITTAG4], [48, 7n], [56, new Uint8Array([4, 0])], [58, new Uint8Array([2, 0])], [60, new Uint8Array([2, 0])], [62, new Uint8Array([0, 0])],
  ])
}
function extendGracePayload(): Uint8Array {
  return withFields(qkp1Header(0x02), [
    [12, COMMIT32], [44, KITTAG4], [48, 7n], [56, new Uint8Array([4, 0])], [58, new Uint8Array([2, 0])], [60, new Uint8Array([2, 0])], [62, new Uint8Array([3, 0])],
  ])
}
function updateBeneficiaryPayload(): Uint8Array {
  return withFields(qkp1Header(0x03), [[12, COMMIT32], [44, KITTAG4], [48, 9n]])
}
function claimInitiatePayload(): Uint8Array {
  return withFields(qkp1Header(0x04), [[12, PUB32], [44, SALT32], [76, 11n]])
}
function claimFinalizePayload(): Uint8Array {
  return withFields(qkp1Header(0x05), [[12, DIGEST32], [44, 13n]])
}
function cancelWithdrawPayload(): Uint8Array {
  return withFields(qkp1Header(0x06), [[12, 15n]])
}

describe('standard transfer (§4.2)', () => {
  it('classifies + risks correctly', async () => {
    const me = await demoIdentity()
    const { deriveIdentity } = await import('../core/qubic-keys')
    const other = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: other, amountQu: 1_000_000_000n, tick: T1, inputType: 0 })
    const baseTx = decodeUnsignedTx(raw)
    const review = await buildPlainEnglishReview({ baseTx, targetTicks: [T1], net: 'm' })
    expect(review.classification).toBe('standard-transfer')
    expect(review.riskLevel).toBe('normal')
    expect(review.headline).toBe('Send Qu')
    expect(review.isSelfTransfer).toBe(false)
    expect(review.summaryRows.some((r) => r.label === 'Amount' && r.value.includes('1,000,000,000'))).toBe(true)

    const zeroRaw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 0 })
    const zeroReview = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(zeroRaw), targetTicks: [T1], net: 'm' })
    expect(zeroReview.riskLevel).toBe('caution')
    expect(zeroReview.isSelfTransfer).toBe(true)
    expect(zeroReview.warnings.join(' ')).toMatch(/check-in/i)
  })
})

describe('all 6 QKP1 opcodes (§4.3)', () => {
  async function reviewFor(payload: Uint8Array, amountQu = 0n, selfDest = true) {
    const me = await demoIdentity()
    const { deriveIdentity } = await import('../core/qubic-keys')
    const dest = selfDest ? me : await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: dest, amountQu, tick: T1, inputType: 20811, inputBytes: payload })
    return buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm' })
  }

  it('0x01 HEARTBEAT: check-in headline, no danger for 0-Qu self', async () => {
    const r = await reviewFor(heartbeatPayload())
    expect(r.classification).toBe('qkp1-anchor')
    expect(r.headline).toBe('QKeep Check-In ("I\'m Alive" Proof)')
    expect(r.riskLevel).toBe('normal')
    expect(r.requiresExplicitDangerAck).toBe(false)
    expect(r.payloadRows.some((row) => row.label === 'Vault Instance (#nonce)' && row.value === '7')).toBe(true)
    expect(r.payloadRows.some((row) => row.label === 'Heir Kit Code')).toBe(true)
    expect(r.payloadRows.some((row) => row.label === 'Kit Security' && row.value === 'Bearer')).toBe(true)
  })

  it('0x02 EXTEND_GRACE: vacation pause with extra time row', async () => {
    const r = await reviewFor(extendGracePayload())
    expect(r.headline).toBe('QKeep Vacation Pause (+N Weeks)')
    expect(r.payloadRows.some((row) => row.label === 'Extra Pause Time:' && row.value.includes('+3'))).toBe(true)
  })

  it('0x03 UPDATE_BENEFICIARY: change-heir headline', async () => {
    const r = await reviewFor(updateBeneficiaryPayload())
    expect(r.headline).toBe('QKeep Change Heir (Rotate Beneficiary)')
    expect(r.payloadRows.some((row) => row.label === 'New Heir Kit Code')).toBe(true)
  })

  it('0x04 CLAIM_INITIATE: reveals heir address', async () => {
    const r = await reviewFor(claimInitiatePayload())
    expect(r.headline).toBe('QKeep Start Inheritance Claim')
    expect(r.payloadRows.some((row) => row.label === 'Revealed Heir Address:' && row.value.length > 60)).toBe(true)
    expect(r.payloadRows.some((row) => row.label === 'Commitment Salt')).toBe(true)
  })

  it('0x05 CLAIM_FINALIZE: sweep amount row', async () => {
    const r = await reviewFor(claimFinalizePayload())
    expect(r.headline).toBe('QKeep Finalize Inheritance Sweep')
    expect(r.payloadRows.some((row) => row.label === 'Linked Claim Tx')).toBe(true)
  })

  it('0x06 CANCEL_WITHDRAW: deactivate headline', async () => {
    const r = await reviewFor(cancelWithdrawPayload())
    expect(r.headline).toBe('QKeep Close / Deactivate Vault')
    expect(r.payloadRows.some((row) => row.label === 'Action:' && row.value.includes('Deactivate in place'))).toBe(true)
  })

  it('danger escalation: amount > 0 on QKP1 => danger + ack', async () => {
    const r = await reviewFor(heartbeatPayload(), 500n)
    expect(r.riskLevel).toBe('danger')
    expect(r.requiresExplicitDangerAck).toBe(true)
  })

  it('danger escalation: non-self destination on QKP1 => danger + ack', async () => {
    const r = await reviewFor(heartbeatPayload(), 0n, false)
    expect(r.riskLevel).toBe('danger')
    expect(r.requiresExplicitDangerAck).toBe(true)
    expect(r.warnings.join(' ')).toMatch(/DIFFERENT wallet/i)
  })
})

describe('unknown / malformed payloads (§4.4)', () => {
  it('inputType 20819 => UNRECOGNIZED danger + ack + hex dump', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 20819, inputBytes: new Uint8Array([1, 2, 3]) })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm' })
    expect(r.classification).toBe('unknown-custom')
    expect(r.riskLevel).toBe('danger')
    expect(r.requiresExplicitDangerAck).toBe(true)
    expect(r.headline).toBe('UNRECOGNIZED CUSTOM ACTION')
    expect(r.payloadRows.some((row) => row.label === 'inputType' && row.value.includes('20819'))).toBe(true)
  })

  it('inputType 999 => danger', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 999 })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm' })
    expect(r.classification).toBe('unknown-custom')
    expect(r.riskLevel).toBe('danger')
  })

  it('malformed 20811 (bad magic) => unknown-custom danger', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 20811, inputBytes: new Uint8Array(64).fill(0x51) })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm' })
    expect(r.classification).toBe('unknown-custom')
    expect(r.warnings.join(' ')).toMatch(/does not decode as a valid anchor/)
  })
})

describe('banners: watchlist, non-mainnet replay, 3-tick window, demo (§4.1)', () => {
  it('watchlist hit => alert + danger', async () => {
    const me = await demoIdentity()
    const wl = parseWatchlistSnapshot(JSON.stringify({
      schema: 'qairgap-watchlist-v1', label: 'leak-suspects', updatedAt: '2026-12-25T00:00:00Z',
      format: 'identities', entries: [me],
    }))
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 0 })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm', watchlist: wl })
    expect(r.watchlistAlert).toMatch(/WATCHLIST MATCH — leak-suspects/)
    expect(r.riskLevel).toBe('danger')
    expect(r.requiresExplicitDangerAck).toBe(true)
  })

  it('non-mainnet replay warning present for t/c, null for m', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 0 })
    const baseTx = decodeUnsignedTx(raw)
    const rm = await buildPlainEnglishReview({ baseTx, targetTicks: [T1], net: 'm' })
    const rt = await buildPlainEnglishReview({ baseTx, targetTicks: [T1], net: 't' })
    expect(rm.nonMainnetReplayWarning).toBeNull()
    expect(rt.nonMainnetReplayWarning).toMatch(/NOT locked to Testnet/)
  })

  it('3-tick window renders Auto-Retry Safety Window copy', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T3[0] as number, inputType: 0 })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: T3, net: 'm', liveTickHint: DEMO_LIVE_TICK })
    expect(r.summaryRows.some((row) => row.value.includes('Auto-Retry Safety Window (3 Time Slots)'))).toBe(true)
    expect(r.summaryRows.some((row) => row.value.includes('only ONE slot is ever sent'))).toBe(true)
  })

  it('demo review leads with Practice Mode banner row', async () => {
    const me = await demoIdentity()
    const raw = encodeUnsignedTx({ sourceIdentity: me, destinationIdentity: me, amountQu: 0n, tick: T1, inputType: 0 })
    const r = await buildPlainEnglishReview({ baseTx: decodeUnsignedTx(raw), targetTicks: [T1], net: 'm', isDemo: true })
    expect(r.summaryRows[0]?.value).toMatch(/PRACTICE MODE — FAKE TEST TRANSACTION/)
  })
})