/**
 * QAirgap suite 11 — adversarial review C3 regression tests.
 * One test per finding ID from REVIEW_ANSWER_QAIRGAP_C3.md (neon-high pass,
 * Dec 26 2026). Component-only fixes without a unit-testable boundary are
 * noted inline and covered by manual verification in TESTING.md.
 */
import { describe, expect, it } from 'vitest'
import {
  createSignedBundle,
  createUnsignedBundle,
  parseAndVerifySignedBundle,
} from '../core/bundle-schema'
import { encodeUnsignedTx, cloneUnsignedTxWithTick, signUnsignedTxWithSeed } from '../core/tx-codec'
import { bytesToBase64 } from '../core/encoding'
import {
  DEMO_EPOCH,
  DEMO_LIVE_TICK,
  DEMO_SEED,
  buildDemoHeartbeatPayload,
  demoIdentity,
} from '../core/practice-demo'
import {
  encodeOffchainHeartbeatAnchor,
  tryDecodeOffchainAnchor,
} from '../core/offchain-anchor'
import { evaluateFailoverSafety, evaluateVariantEligibility } from '../core/tick-lead'
import { presetFor } from '../net/standalone-settings'
import {
  checkinReady,
  countdownProgressPct,
  isValidQubicAddress,
} from '../net/rpc-helpers'
import { QairgapRpcClient, type QAirgapNetworkSettings } from '../net/rpc-client'
import {
  clearBroadcastRecord,
  getBroadcastRecord,
  markBroadcastAttempt,
} from '../net/dedup-store'

const T3 = [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360]
// Public, checksum-valid mainnet identity (QKeep vault, kb money ledger) — safe in tests.
const VICTIM = 'BYWHYWRRGPVYTAPSQPJUGZOSKOVCAJOMFVCARFZKAFSMAPJAIBQLYZJGUIYJ'
const ATTACKER = 'A'.repeat(60)

async function demoSignedBundleJson(demo: boolean): Promise<string> {
  const identity = await demoIdentity()
  const baseTx = encodeUnsignedTx({
    sourceIdentity: identity,
    destinationIdentity: identity,
    amountQu: 0n,
    tick: T3[0]!,
    inputType: 20811,
    inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH),
  })
  const variants: Array<{ tick: number; signature64: Uint8Array }> = []
  for (const t of T3) {
    const variant = cloneUnsignedTxWithTick(baseTx, t)
    const signed = await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: variant })
    variants.push({ tick: t, signature64: signed.signature64 })
  }
  const created = await createSignedBundle({
    net: 'm',
    baseUnsignedTx: baseTx,
    variants,
    ...(demo ? { demo: true } : {}),
  })
  return created.json
}

function heartbeatParams(overrides: Partial<Parameters<typeof encodeOffchainHeartbeatAnchor>[0]> = {}) {
  return {
    beneficiaryCommitHash32: new Uint8Array(32).fill(0xaa),
    kitCheckTag4: new Uint8Array(4).fill(0xde),
    vaultNonce: 1n,
    graceEpochs: 4,
    nudgeEpochs: 2,
    challengeEpochs: 2,
    anchorEpochHint: DEMO_EPOCH,
    ...overrides,
  }
}

describe('C3 review regressions', () => {
  // ---- BLOCKER-1: the eligibility gate single-variant broadcast now relies on ----
  it('BLOCKER-1: eligibility classifies ready / too-close-risky / expired at mainnet boundaries', () => {
    const base = 1_000_000
    // mainnet profile: broadcastReadyMinTicks=60, broadcastHardExpireTicks=35
    expect(evaluateVariantEligibility({ targetTick: base + 120, freshLiveTick: base, net: 'm' }).status).toBe('ready')
    expect(evaluateVariantEligibility({ targetTick: base + 60, freshLiveTick: base, net: 'm' }).status).toBe('ready')
    expect(evaluateVariantEligibility({ targetTick: base + 59, freshLiveTick: base, net: 'm' }).status).toBe('too-close-risky')
    expect(evaluateVariantEligibility({ targetTick: base + 35, freshLiveTick: base, net: 'm' }).status).toBe('too-close-risky')
    expect(evaluateVariantEligibility({ targetTick: base + 34, freshLiveTick: base, net: 'm' }).status).toBe('expired')
    expect(evaluateVariantEligibility({ targetTick: base, freshLiveTick: base, net: 'm' }).status).toBe('expired')
  })

  // ---- BLOCKER-2: archive gate fires AT the failed tick (old caller demanded +60) ----
  it('BLOCKER-2: failover fires when archiverTick == failedTick exactly (no +60 offset)', () => {
    const t1 = T3[0]!
    const t2 = T3[1]!
    const t3 = T3[2]!
    const ids = { t1: 'a'.repeat(60), t2: 'b'.repeat(60), t3: 'c'.repeat(60) }
    const decision = evaluateFailoverSafety({
      failedVariantTick: t1,
      archiverProcessedTick: t1, // boundary: the pre-fix caller required t1 + 60
      txRecord: null,
      amountQu: 0n,
      isSelfTransfer: true,
      variants: [
        { tick: t1, txId: ids.t1 },
        { tick: t2, txId: ids.t2 },
        { tick: t3, txId: ids.t3 },
      ],
      attemptedTxIds: new Set([ids.t1]),
      freshLiveTick: t1 + 10,
      net: 'm',
    })
    expect(decision.action).toBe('auto-failover-0qu')
    if (decision.action === 'auto-failover-0qu') {
      expect(decision.nextTick).toBe(t2)
      expect(decision.nextTxId).toBe(ids.t2)
    }
  })

  // ---- BLOCKER-3: canonical preset→URL mapping the draft-sync fix depends on ----
  it('BLOCKER-3: preset→URL mapping is canonical', () => {
    expect(presetFor('mainnet').primaryRpcUrl).toBe('https://rpc.qubic.org')
    expect(presetFor('mainnet').fallbackRpcUrls).toEqual(['https://api.qubic.org'])
    expect(presetFor('local-testnet').primaryRpcUrl).toBe('http://127.0.0.1:50420/qubic')
    expect(presetFor('local-testnet').fallbackRpcUrls).toEqual([
      'http://127.0.0.1:41841',
      'http://127.0.0.1:40420/qubic',
    ])
  })

  // ---- BLOCKER-4: demo flag survives sign+parse (component gates broadcast on it) ----
  it('BLOCKER-4: demo:true is carried through createSignedBundle → parse', async () => {
    const json = await demoSignedBundleJson(true)
    const parsed = await parseAndVerifySignedBundle(json)
    expect(parsed.bundle.demo).toBe(true)
    expect(parsed.expandedSignedTxs).toHaveLength(3)
  })

  // ---- BLOCKER-5: source+destination filters drop attacker-sent incoming QKP1 txs ----
  it('BLOCKER-5: incoming attacker QKP1 tx is filtered out (self-transfer lock)', async () => {
    let capturedBody: Record<string, unknown> | null = null
    const payloadB64 = bytesToBase64(buildDemoHeartbeatPayload(DEMO_EPOCH))
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return {
        ok: true,
        status: 200,
        json: async () => ({
          validForTick: 600,
          hits: { total: 2, from: 0, size: 100 },
          transactions: [
            {
              hash: 'incomingattacker00000000000000000000000000000000000000000000000000',
              source: ATTACKER,
              destination: VICTIM,
              amount: '0',
              tickNumber: 500,
              timestamp: 1798318884000,
              inputType: 20811,
              inputSize: 64,
              inputData: payloadB64,
            },
            {
              hash: 'selfvaultheartbeat0000000000000000000000000000000000000000000000000',
              source: VICTIM,
              destination: VICTIM,
              amount: '0',
              tickNumber: 400,
              timestamp: 1798317868000,
              inputType: 20811,
              inputSize: 64,
              inputData: payloadB64,
            },
          ],
        }),
      }
    }) as unknown as typeof fetch
    const settings: QAirgapNetworkSettings = {
      preset: 'mainnet',
      networkLabel: 'Qubic Mainnet',
      primaryRpcUrl: 'https://rpc.qubic.org',
      fallbackRpcUrls: [],
      tickOffset: 10,
    }
    const client = new QairgapRpcClient(settings, mockFetch)
    const page = await client.getTransactionsForIdentity({
      identity: VICTIM,
      sourceFilter: VICTIM,
      destinationFilter: VICTIM,
      inputTypeFilter: 20811,
      size: 100,
    })
    // Filters were sent server-side…
    const filters = capturedBody?.['filters'] as Record<string, string> | undefined
    expect(filters?.['source']).toBe(VICTIM)
    expect(filters?.['destination']).toBe(VICTIM)
    expect(filters?.['inputType']).toBe('20811')
    // …and the client-side enforcement drops the incoming attacker tx even on the
    // HTTP-400 fallback path (filters stripped → matchesClientSideTxFilters only).
    expect(page.transactions).toHaveLength(1)
    expect(page.transactions[0]!.source).toBe(VICTIM)
    expect(page.transactions[0]!.destination).toBe(VICTIM)
    expect(page.transactions[0]!.amountQu).toBe(0n)
  })

  // ---- MAJOR-1: paid failover requires balance proof (wired by the fix) ----
  it('MAJOR-1: paid failover — unchanged balance → manual confirm; changed → halt; missing baseline → wait', () => {
    const t1 = T3[0]!
    const t2 = T3[1]!
    const t3 = T3[2]!
    const ids = { t1: 'd'.repeat(60), t2: 'e'.repeat(60), t3: 'f'.repeat(60) }
    const variants = [
      { tick: t1, txId: ids.t1 },
      { tick: t2, txId: ids.t2 },
      { tick: t3, txId: ids.t3 },
    ]
    const beforeBal = { tick: t1 - 10, outgoingAmountQu: 100n, numberOfOutgoingTransfers: 5 }
    const afterSame = { tick: t1 + 5, outgoingAmountQu: 100n, numberOfOutgoingTransfers: 5 }
    const afterChanged = { tick: t1 + 5, outgoingAmountQu: 150n, numberOfOutgoingTransfers: 6 }
    const base = {
      failedVariantTick: t1,
      archiverProcessedTick: t1 + 60,
      txRecord: null,
      amountQu: 50n,
      isSelfTransfer: false,
      variants,
      attemptedTxIds: new Set([ids.t1]),
      freshLiveTick: t1 + 70,
      net: 'm' as const,
    }
    const d1 = evaluateFailoverSafety({ ...base, beforeBal, afterBal: afterSame })
    expect(d1.action).toBe('require-manual-confirm')
    const d2 = evaluateFailoverSafety({ ...base, beforeBal, afterBal: afterChanged })
    expect(d2.action).toBe('halt-balance-changed')
    // No baseline at all → conservative wait (this is why the fix wires beforeBal).
    const d3 = evaluateFailoverSafety({ ...base })
    expect(d3.action).toBe('wait-for-archiver')
  })

  // ---- MAJOR-2: countdown progress is monotonic (old formula was inverted) ----
  it('MAJOR-2: countdown progress increases 0→100 monotonically toward the target', () => {
    const build = DEMO_LIVE_TICK
    const target = DEMO_LIVE_TICK + 120
    expect(countdownProgressPct(build, build, target)).toBe(2) // clamped floor at build time
    expect(countdownProgressPct(build, build + 60, target)).toBe(50)
    expect(countdownProgressPct(build, target, target)).toBe(100)
    expect(countdownProgressPct(build, target + 50, target)).toBe(100) // capped past target
    let prev = 0
    for (let t = build; t <= target + 10; t += 10) {
      const pct = countdownProgressPct(build, t, target)
      expect(pct).toBeGreaterThanOrEqual(prev)
      prev = pct
    }
  })

  // ---- MAJOR-3: src/dst identities available for the now-rendered summary ----
  it('MAJOR-3: expanded signed txs carry full source/destination identities', async () => {
    const json = await demoSignedBundleJson(false)
    const parsed = await parseAndVerifySignedBundle(json)
    const identity = await demoIdentity()
    expect(parsed.expandedSignedTxs.length).toBe(3)
    for (const v of parsed.expandedSignedTxs) {
      expect(v.decoded.sourceIdentity).toBe(identity)
      expect(v.decoded.destinationIdentity).toBe(identity)
    }
  })

  // ---- MAJOR-4: flags round-trip + EXTEND_GRACE accepted as a vault anchor ----
  it('MAJOR-4: encoder preserves flags u8; EXTEND_GRACE (0x02) decodes as a vault anchor', () => {
    const payload = encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: 1 }))
    const decoded = tryDecodeOffchainAnchor(payload)
    expect(decoded).not.toBeNull()
    expect(decoded?.flags).toBe(1)

    // EXTEND_GRACE: same 64B layout, opcode byte flipped 0x01 → 0x02, and a
    // valid extraGrace (the decoder enforces the vacation range 1..26).
    const eg = new Uint8Array(payload)
    eg[5] = 0x02
    eg[62] = 0x02 // extraGraceEpochs = 2 (u16LE)
    eg[63] = 0x00
    const egDecoded = tryDecodeOffchainAnchor(eg)
    expect(egDecoded).not.toBeNull()
    expect(egDecoded?.opcode).toBe(0x02)
    if (egDecoded?.opcode === 0x02) {
      expect(egDecoded.vaultNonce).toBe(1n)
      expect(egDecoded.graceEpochs).toBe(4)
      expect(egDecoded.flags).toBe(1)
    }
  })

  // ---- MAJOR-6: check-in readiness threshold is 1 Qu (atomic), not 1 million ----
  it('MAJOR-6: checkinReady uses the atomic 1-Qu threshold', () => {
    expect(checkinReady(0n)).toBe(false)
    expect(checkinReady(1n)).toBe(true)
    // The old 1_000_000n bug amber-flagged every funded wallet below 1M Qu:
    expect(checkinReady(500_000n)).toBe(true)
    expect(checkinReady(999_999n)).toBe(true)
  })

  // ---- MINOR-1: dedup store survives array-corrupt + blocked storage ----
  describe('MINOR-1: dedup-store resilience', () => {
    function mockStorage(
      initial: Record<string, string> = {},
      opts: { throwOnGet?: boolean; throwOnSet?: boolean } = {},
    ): Record<string, string> {
      const store: Record<string, string> = { ...initial }
      const storage = {
        getItem: (k: string) => {
          if (opts.throwOnGet) throw new Error('SecurityError')
          return store[k] ?? null
        },
        setItem: (k: string, v: string) => {
          if (opts.throwOnSet) throw new Error('QuotaExceededError')
          store[k] = v
        },
        removeItem: (k: string) => {
          delete store[k]
        },
      }
      ;(globalThis as { localStorage?: unknown }).localStorage = storage
      return store
    }

    it('enforces the 24h TTL on read (run first: module fallback still null)', () => {
      const now = Date.now()
      mockStorage({
        'qairgap.broadcast.dedup.v1': JSON.stringify({
          'tx-old': {
            txId: 'tx-old',
            firstBroadcastMs: now - 26 * 3600_000,
            lastBroadcastMs: now - 25 * 3600_000,
            attempts: 1,
            targetTick: 100,
            amountQu: '0',
          },
        }),
      })
      expect(getBroadcastRecord('tx-old')).toBeNull()
    })

    it('recovers writes when storage holds a corrupt array', () => {
      mockStorage({ 'qairgap.broadcast.dedup.v1': '[]' })
      const rec = markBroadcastAttempt('tx-array', 100, 0n)
      expect(rec.attempts).toBe(1)
      // The write survived: a later read returns the record (array was rejected).
      expect(getBroadcastRecord('tx-array')?.attempts).toBe(1)
      clearBroadcastRecord()
    })

    it('falls back to memory when localStorage throws on set', () => {
      mockStorage({}, { throwOnSet: true, throwOnGet: true })
      const rec = markBroadcastAttempt('tx-blocked', 100, 0n)
      expect(rec.attempts).toBe(1)
      expect(getBroadcastRecord('tx-blocked')?.txId).toBe('tx-blocked')
      clearBroadcastRecord()
    })
  })

  // ---- MINOR-2: encoder validates flags as a u8 ----
  it('MINOR-2: encoder rejects non-u8 flags instead of wrapping mod 256', () => {
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: 256 }))).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: -1 }))).toThrow(RangeError)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: 1.5 as any }))).toThrow(RangeError)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: NaN as any }))).toThrow(RangeError)
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: 0 }))).not.toThrow()
    expect(() => encodeOffchainHeartbeatAnchor(heartbeatParams({ flags: 255 }))).not.toThrow()
  })

  // ---- MINOR-4: live address validation runs the K12 checksum ----
  it('MINOR-4: isValidQubicAddress rejects checksum-invalid 60-char strings', () => {
    expect(isValidQubicAddress('A'.repeat(60))).toBe(false)
    expect(isValidQubicAddress(VICTIM)).toBe(true)
    expect(isValidQubicAddress(VICTIM.slice(0, 59))).toBe(false)
    // Single-char typo in an otherwise-valid address:
    const flip = VICTIM[10] === 'A' ? 'B' : 'A'
    expect(isValidQubicAddress(VICTIM.slice(0, 10) + flip + VICTIM.slice(11))).toBe(false)
  })

  // ---- Sanity: the demo unsigned bundle still builds + parses end-to-end ----
  it('sanity: demo unsigned bundle round-trips (createUnsignedBundle path)', async () => {
    const identity = await demoIdentity()
    const baseTx = encodeUnsignedTx({
      sourceIdentity: identity,
      destinationIdentity: identity,
      amountQu: 0n,
      tick: T3[0]!,
      inputType: 20811,
      inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH),
    })
    const created = await createUnsignedBundle({
      net: 'm',
      liveTick: DEMO_LIVE_TICK,
      epoch: DEMO_EPOCH,
      baseUnsignedTx: baseTx,
      targetTicks: T3,
      demo: true,
    })
    expect(created.bundle.demo).toBe(true)
    expect(created.transport).toBe('qr-ok')
  })
})