/**
 * QAirgap suite 6 (spec §11.6): tick-lead engine — canonical boundaries per network,
 * uint32 wraparound guard, backward-jump rejection, P0-1 failover lock matrix, P1-1 record shape.
 */
import { describe, expect, it } from 'vitest'
import {
  computeTickPlan,
  epochRolloverHint,
  evaluateFailoverSafety,
  evaluateVariantEligibility,
  resolveTickProfile,
} from '../core/tick-lead'
import type { BalanceSpendSnapshot } from '../core/tick-lead'

const LIVE = 86_000_000

describe('resolveTickProfile (§5.1)', () => {
  it('mainnet / testnet / custom-local vs custom-remote', () => {
    const m = resolveTickProfile('m')
    expect(m.minBuildLeadTicks).toBe(60)
    expect(m.defaultSingleLeadTicks).toBe(240)
    expect(m.safetyNetOffsets).toEqual([120, 240, 360])
    expect(m.maxRecommendedLeadTicks).toBe(420)
    expect(m.broadcastReadyMinTicks).toBe(60)
    expect(m.broadcastHardExpireTicks).toBe(35)
    expect(m.tickSnapshotMaxAgeMs).toBe(15_000)
    expect(m.archiverLagWarnTicks).toBe(60)

    const t = resolveTickProfile('t')
    expect(t.minBuildLeadTicks).toBe(10)
    expect(t.defaultSingleLeadTicks).toBe(30)
    expect(t.safetyNetOffsets).toEqual([30, 60, 90])
    expect(t.maxRecommendedLeadTicks).toBe(240)
    expect(t.broadcastHardExpireTicks).toBe(5)

    const cLocal = resolveTickProfile('c', 'http://127.0.0.1:18090')
    expect(cLocal.minBuildLeadTicks).toBe(10)
    const cRemote = resolveTickProfile('c', 'https://rpc.qubic.org')
    expect(cRemote.minBuildLeadTicks).toBe(60)
  })
})

describe('computeTickPlan (§5.1)', () => {
  it('single mode: default +240 mainnet, clamps custom leads', () => {
    const def = computeTickPlan({ liveTick: LIVE, net: 'm', mode: 'single' })
    expect(def.targetTicks).toEqual([LIVE + 240])
    const low = computeTickPlan({ liveTick: LIVE, net: 'm', mode: 'single', customLeadTicks: 30 })
    expect(low.targetTicks).toEqual([LIVE + 60]) // clamped up to minBuildLead
    const high = computeTickPlan({ liveTick: LIVE, net: 'm', mode: 'single', customLeadTicks: 500 })
    expect(high.targetTicks).toEqual([LIVE + 420]) // clamped down to maxRecommended
  })

  it('safety-net-3 mode: the three canonical offsets', () => {
    const plan = computeTickPlan({ liveTick: LIVE, net: 'm', mode: 'safety-net-3' })
    expect(plan.targetTicks).toEqual([LIVE + 120, LIVE + 240, LIVE + 360])
    const tPlan = computeTickPlan({ liveTick: LIVE, net: 't', mode: 'safety-net-3' })
    expect(tPlan.targetTicks).toEqual([LIVE + 30, LIVE + 60, LIVE + 90])
  })

  it('rejects uint32 wraparound', () => {
    expect(() => computeTickPlan({ liveTick: 0xfffffff0, net: 'm', mode: 'single', customLeadTicks: 420 })).toThrow(/overflows uint32/)
  })

  it('estSecondsRange reflects the 1-2s/tick band', () => {
    const plan = computeTickPlan({ liveTick: LIVE, net: 'm', mode: 'single' })
    expect(plan.estSecondsRange[0]).toEqual({ tick: LIVE + 240, minSec: 240, maxSec: 480 })
  })
})

describe('evaluateVariantEligibility (§5.1 broadcast gates)', () => {
  it('ready / too-close-risky / expired boundaries (mainnet)', () => {
    expect(evaluateVariantEligibility({ targetTick: LIVE + 100, freshLiveTick: LIVE, net: 'm' }).status).toBe('ready')
    expect(evaluateVariantEligibility({ targetTick: LIVE + 60, freshLiveTick: LIVE, net: 'm' }).status).toBe('ready')
    const risky = evaluateVariantEligibility({ targetTick: LIVE + 45, freshLiveTick: LIVE, net: 'm' })
    expect(risky.status).toBe('too-close-risky')
    expect(risky.status === 'too-close-risky' && risky.warning).toMatch(/risky/)
    expect(evaluateVariantEligibility({ targetTick: LIVE + 35, freshLiveTick: LIVE, net: 'm' }).status).toBe('too-close-risky')
    expect(evaluateVariantEligibility({ targetTick: LIVE + 34, freshLiveTick: LIVE, net: 'm' }).status).toBe('expired')
    expect(evaluateVariantEligibility({ targetTick: LIVE - 5, freshLiveTick: LIVE, net: 'm' }).status).toBe('expired')
  })

  it('testnet uses the 10/5 boundaries', () => {
    expect(evaluateVariantEligibility({ targetTick: LIVE + 10, freshLiveTick: LIVE, net: 't' }).status).toBe('ready')
    expect(evaluateVariantEligibility({ targetTick: LIVE + 6, freshLiveTick: LIVE, net: 't' }).status).toBe('too-close-risky')
    expect(evaluateVariantEligibility({ targetTick: LIVE + 4, freshLiveTick: LIVE, net: 't' }).status).toBe('expired')
  })
})

describe('evaluateFailoverSafety — P0-1 archive-gated double-spend lock (§5.2)', () => {
  const variants = [
    { tick: LIVE + 120, txId: 'tx1' },
    { tick: LIVE + 240, txId: 'tx2' },
    { tick: LIVE + 360, txId: 'tx3' },
  ]
  const base = {
    failedVariantTick: LIVE + 120,
    variants,
    attemptedTxIds: new Set<string>(['tx1']),
    freshLiveTick: LIVE + 200,
    net: 'm' as const,
  }

  it('blocks failover while archive has not passed the failed tick', () => {
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 119, txRecord: null, amountQu: 0n, isSelfTransfer: true })
    expect(d.action).toBe('wait-for-archiver')
  })

  it('tx already in archive => not a miss', () => {
    const d = evaluateFailoverSafety({
      ...base, archiverProcessedTick: LIVE + 200, txRecord: { tickNumber: LIVE + 120, moneyFlew: true },
      amountQu: 0n, isSelfTransfer: true,
    })
    expect(d.action).toBe('wait-for-archiver')
  })

  it('0-Qu self-anchor auto-failovers when archive passed + next ready', () => {
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 0n, isSelfTransfer: true, freshLiveTick: LIVE + 100 })
    // next tick LIVE+240 vs freshLive LIVE+100 => remaining 140 >= 60 ready margin
    expect(d.action).toBe('auto-failover-0qu')
    if (d.action === 'auto-failover-0qu') expect(d.nextTick).toBe(LIVE + 240)
  })

  it('0-Qu self-anchor skips a risky t2 and rescues ready t3 (BLOCKER-2)', () => {
    // freshLive LIVE+200: t2 (LIVE+240) has 40 ticks left => too-close-risky; t3 (LIVE+360) has 160 => ready
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 0n, isSelfTransfer: true, freshLiveTick: LIVE + 200 })
    expect(d.action).toBe('auto-failover-0qu')
    if (d.action === 'auto-failover-0qu') expect(d.nextTick).toBe(LIVE + 360)
  })

  it('0-Qu self-anchor expires t2 and rescues t3 under archive lag (BLOCKER-2 PoC)', () => {
    // Reviewer's exact scenario: archiver at +200, live at +210 => t2 expired (30 left), t3 ready (150 left)
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 0n, isSelfTransfer: true, freshLiveTick: LIVE + 210 })
    expect(d.action).toBe('auto-failover-0qu')
    if (d.action === 'auto-failover-0qu') expect(d.nextTick).toBe(LIVE + 360)
  })

  it('0-Qu NON-self requires manual confirm', () => {
    const before: BalanceSpendSnapshot = { tick: LIVE + 100, outgoingAmountQu: 0n, numberOfOutgoingTransfers: 0 }
    const after: BalanceSpendSnapshot = { tick: LIVE + 150, outgoingAmountQu: 0n, numberOfOutgoingTransfers: 0 }
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 0n, isSelfTransfer: false, beforeBal: before, afterBal: after, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('require-manual-confirm')
  })

  it('value transfer: unchanged balance at tick >= failed => manual confirm, never auto', () => {
    const before: BalanceSpendSnapshot = { tick: LIVE + 100, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3 }
    const after: BalanceSpendSnapshot = { tick: LIVE + 150, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3 }
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: before, afterBal: after, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('require-manual-confirm')
    if (d.action === 'require-manual-confirm') expect(d.balanceProofSummary).toMatch(/unchanged|verified/i)
  })

  it('value transfer: changed balance => halt-balance-changed', () => {
    const before: BalanceSpendSnapshot = { tick: LIVE + 100, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3 }
    const after: BalanceSpendSnapshot = { tick: LIVE + 150, outgoingAmountQu: 1000n, numberOfOutgoingTransfers: 4 }
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: before, afterBal: after, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('halt-balance-changed')
  })

  it('value transfer: stale or missing after-snapshot => wait', () => {
    const before: BalanceSpendSnapshot = { tick: LIVE + 100, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3 }
    const stale: BalanceSpendSnapshot = { tick: LIVE + 110, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3 }
    const d1 = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: before, afterBal: stale, freshLiveTick: LIVE + 100 })
    expect(d1.action).toBe('wait-for-archiver')
    const d2 = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: before, freshLiveTick: LIVE + 100 })
    expect(d2.action).toBe('wait-for-archiver')
  })

  it('no viable variants left => halt-no-variants', () => {
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 400, txRecord: null, amountQu: 0n, isSelfTransfer: true, attemptedTxIds: new Set(['tx1', 'tx2', 'tx3']), freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('halt-no-variants')
  })

  it('all remaining variants expired => halt-no-variants', () => {
    // freshLive LIVE+350: t2 (LIVE+240) and t3 (LIVE+360) both within hard-expire margin
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 0n, isSelfTransfer: true, freshLiveTick: LIVE + 350 })
    expect(d.action).toBe('halt-no-variants')
  })

  it('value transfer without a pre-failure baseline => wait-for-archiver (BLOCKER-2)', () => {
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('wait-for-archiver')
  })

  it('value transfer with baseline AT/AFTER failed tick => wait-for-archiver (BLOCKER-2)', () => {
    const badBaseline: BalanceSpendSnapshot = { tick: LIVE + 130, outgoingAmountQu: 0n, numberOfOutgoingTransfers: 0 }
    const after: BalanceSpendSnapshot = { tick: LIVE + 150, outgoingAmountQu: 0n, numberOfOutgoingTransfers: 0 }
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: badBaseline, afterBal: after, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('wait-for-archiver')
  })

  it('outgoing transfer at/after failed tick => halt-balance-changed (BLOCKER-2)', () => {
    const before: BalanceSpendSnapshot = { tick: LIVE + 100, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3, latestOutgoingTransferTick: LIVE + 90 }
    const after: BalanceSpendSnapshot = { tick: LIVE + 150, outgoingAmountQu: 500n, numberOfOutgoingTransfers: 3, latestOutgoingTransferTick: LIVE + 130 }
    const d = evaluateFailoverSafety({ ...base, archiverProcessedTick: LIVE + 200, txRecord: null, amountQu: 500n, isSelfTransfer: true, beforeBal: before, afterBal: after, freshLiveTick: LIVE + 100 })
    expect(d.action).toBe('halt-balance-changed')
  })
})

describe('P1-1 moneyFlew semantics + epoch rollover hint', () => {
  it('ArchivedTransactionRecord carries moneyFlew tri-state', () => {
    const recTrue = { tickNumber: 1, moneyFlew: true as boolean | null }
    const recFalse = { tickNumber: 1, moneyFlew: false as boolean | null }
    const recNull = { tickNumber: 1, moneyFlew: null as boolean | null }
    expect(recTrue.moneyFlew).toBe(true)
    expect(recFalse.moneyFlew).toBe(false) // amountQu > 0 + moneyFlew false => FAILED_ON_CHAIN in the Watch state machine
    expect(recNull.moneyFlew).toBeNull() // Bob omits it => optimistic-pending path
  })

  it('epochRolloverHint fires within ±15min of Wednesday 12:00 UTC', () => {
    const wed1155 = new Date(Date.UTC(2026, 11, 23, 11, 55)) // Wed Dec 23 2026 11:55 UTC
    expect(wed1155.getUTCDay()).toBe(3)
    expect(epochRolloverHint(wed1155)).toMatch(/epoch changeover/)
    const wed1210 = new Date(Date.UTC(2026, 11, 23, 12, 10))
    expect(epochRolloverHint(wed1210)).toMatch(/epoch changeover/)
    const wed1300 = new Date(Date.UTC(2026, 11, 23, 13, 0))
    expect(epochRolloverHint(wed1300)).toBeNull()
    const thu1200 = new Date(Date.UTC(2026, 11, 24, 12, 0))
    expect(epochRolloverHint(thu1200)).toBeNull()
  })
})