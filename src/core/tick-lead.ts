/**
 * QAirgap — canonical tick-lead engine (spec §5).
 *
 * Constants harmonized Dec 25 post-probe: mainnet min +60 / default +240 / safety-net
 * [120,240,360] / max recommended 420 (= maxIncludedDelta 480 - 60, [VERIFY #1] resolved).
 */
import {
  MAINNET_PROFILE,
  MAX_U32,
  TESTNET_PROFILE,
  type NetworkTickProfile,
  type QAirgapNetworkCode,
} from './constants.js'

export type TickLeadMode = 'single' | 'safety-net-3'

export type { NetworkTickProfile }

export function resolveTickProfile(net: QAirgapNetworkCode, rpcUrl?: string): NetworkTickProfile {
  if (net === 'm') return MAINNET_PROFILE
  if (net === 't') return TESTNET_PROFILE
  // 'c' custom: localhost-ish HOSTNAMES get the testnet-grade conservative profile.
  // MAJOR-9: parse the URL — substring matching would let evil-localhost.attacker.com in.
  if (rpcUrl) {
    try {
      const host = new URL(rpcUrl).hostname
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
        return TESTNET_PROFILE
      }
    } catch {
      // invalid URL -> conservative mainnet profile
    }
  }
  return MAINNET_PROFILE
}

export interface TickPlan {
  mode: TickLeadMode
  liveTickAtBuild: number
  targetTicks: number[]
  estSecondsRange: Array<{ tick: number; minSec: number; maxSec: number }>
}

/**
 * Compute target ticks from a fresh live-tick snapshot.
 * - single mode: clamp custom/default lead into [minBuildLeadTicks, maxRecommendedLeadTicks]
 * - safety-net-3: the three profile offsets, each clamped the same way
 * Guard: reject any computed targetTick > 0xffffffff (uint32 wraparound).
 */
export function computeTickPlan(params: {
  liveTick: number
  net: QAirgapNetworkCode
  rpcUrl?: string
  mode: TickLeadMode
  customLeadTicks?: number
}): TickPlan {
  const profile = resolveTickProfile(params.net, params.rpcUrl)
  if (!Number.isInteger(params.liveTick) || params.liveTick < 0) {
    throw new Error(`computeTickPlan: invalid liveTick ${params.liveTick}`)
  }
  let leads: number[]
  if (params.mode === 'single') {
    const requested = params.customLeadTicks ?? profile.defaultSingleLeadTicks
    leads = [clampLead(requested, profile)]
  } else {
    leads = profile.safetyNetOffsets.map((o) => clampLead(o, profile))
  }
  const targetTicks = leads.map((lead) => {
    const t = params.liveTick + lead
    if (t > MAX_U32) throw new Error(`computeTickPlan: target tick ${t} overflows uint32 (live ${params.liveTick} + lead ${lead})`)
    return t
  })
  // 1-2s/tick observed band (spec §5.1: ~4-8 min at 1-2s/tick for +240)
  const estSecondsRange = targetTicks.map((t) => {
    const delta = t - params.liveTick
    return { tick: t, minSec: delta * 1, maxSec: delta * 2 }
  })
  return { mode: params.mode, liveTickAtBuild: params.liveTick, targetTicks, estSecondsRange }
}

function clampLead(lead: number, profile: NetworkTickProfile): number {
  if (!Number.isInteger(lead) || lead < 0) throw new Error(`computeTickPlan: invalid lead ${lead}`)
  return Math.min(Math.max(lead, profile.minBuildLeadTicks), profile.maxRecommendedLeadTicks)
}

export type VariantBroadcastEligibility =
  | { status: 'ready'; remainingTicks: number; warning: string | null }
  | { status: 'too-close-risky'; remainingTicks: number; warning: string }
  | { status: 'expired'; remainingTicks: number; reason: string }

/** Broadcast-gate evaluation for one safety-net variant against a FRESH live tick. */
export function evaluateVariantEligibility(params: {
  targetTick: number
  freshLiveTick: number
  net: QAirgapNetworkCode
  rpcUrl?: string | undefined
}): VariantBroadcastEligibility {
  const profile = resolveTickProfile(params.net, params.rpcUrl)
  const remaining = params.targetTick - params.freshLiveTick
  if (remaining < profile.broadcastHardExpireTicks) {
    return {
      status: 'expired',
      remainingTicks: remaining,
      reason:
        remaining < 0
          ? `target tick already passed (${remaining} ticks ago) — rebuild with a fresh live tick`
          : `only ${remaining} ticks remain (< ${profile.broadcastHardExpireTicks} hard-expire margin) — no funds moved, rebuild`,
    }
  }
  if (remaining < profile.broadcastReadyMinTicks) {
    return {
      status: 'too-close-risky',
      remainingTicks: remaining,
      warning: `only ${remaining} ticks remain (>= ${profile.broadcastHardExpireTicks} but < ${profile.broadcastReadyMinTicks} ready margin) — signable but risky; confirm to proceed`,
    }
  }
  return { status: 'ready', remainingTicks: remaining, warning: null }
}

export interface BalanceSpendSnapshot {
  tick: number
  outgoingAmountQu: bigint
  numberOfOutgoingTransfers: number
  latestOutgoingTransferTick?: number
}

/** Minimal archived-transaction record shape the watcher extracts (P1-1: moneyFlew matters). */
export interface ArchivedTransactionRecord {
  tickNumber: number
  moneyFlew: boolean | null
  txId?: string
}

export type FailoverDecision =
  | { action: 'wait-for-archiver'; reason: string }
  | { action: 'auto-failover-0qu'; nextTick: number; nextTxId: string }
  | { action: 'require-manual-confirm'; nextTick: number; nextTxId: string; balanceProofSummary: string }
  | { action: 'halt-balance-changed'; reason: string }
  | { action: 'halt-no-variants'; reason: string }

/**
 * Enforces the P0-1 archive-lag double-spend lock:
 * 1. NEVER permits failover while `archiverProcessedTick < failedVariantTick`
 *    (the tx may still be in flight — a "miss" before the archive passes the target is unproven).
 * 2. Auto-failover ONLY when `amountQu === 0n && isSelfTransfer` (idempotent re-broadcast).
 * 3. For `amountQu > 0n`, requires `afterBal.tick >= failedVariantTick` AND unchanged
 *    outgoing count & amount, and returns `require-manual-confirm` (NEVER auto-broadcasts).
 */
export function evaluateFailoverSafety(params: {
  failedVariantTick: number
  archiverProcessedTick: number
  txRecord: ArchivedTransactionRecord | null
  amountQu: bigint
  isSelfTransfer: boolean
  beforeBal?: BalanceSpendSnapshot | null
  afterBal?: BalanceSpendSnapshot | null
  variants: Array<{ tick: number; txId: string }>
  attemptedTxIds: ReadonlySet<string>
  freshLiveTick: number
  net: QAirgapNetworkCode
  rpcUrl?: string | undefined
}): FailoverDecision {
  const {
    failedVariantTick, archiverProcessedTick, txRecord, amountQu, isSelfTransfer,
    beforeBal, afterBal, variants, attemptedTxIds, freshLiveTick, net, rpcUrl,
  } = params

  // Rule 0 (MINOR-3): reject non-integer/NaN ticks (NaN comparisons silently pass `<`)
  if (!Number.isInteger(archiverProcessedTick) || !Number.isInteger(failedVariantTick)) {
    return { action: 'wait-for-archiver', reason: 'non-integer tick values (NaN guard)' }
  }
  // Rule 1: archive must have provably passed the failed variant's target tick.
  if (archiverProcessedTick < failedVariantTick) {
    return {
      action: 'wait-for-archiver',
      reason: `archive at ${archiverProcessedTick} has not passed failed tick ${failedVariantTick} — tx may still land (P0-1 lock)`,
    }
  }
  if (txRecord !== null) {
    return { action: 'wait-for-archiver', reason: 'transaction found in archive — not a miss' }
  }

  // BLOCKER-2: consider ALL unattempted later variants, not just the first one —
  // under archive lag t2 can be expired/risky while t3 is still ready.
  const candidates = variants
    .filter((v) => v.tick > failedVariantTick && !attemptedTxIds.has(v.txId))
    .sort((a, b) => a.tick - b.tick)
  if (candidates.length === 0) {
    return { action: 'halt-no-variants', reason: 'no viable variants left — rebuild with a fresh live tick' }
  }

  if (amountQu === 0n && isSelfTransfer) {
    // Feeless idempotent re-broadcast: earliest READY candidate. Once the archive has passed
    // the failed tick, waiting only makes remaining slots closer to expiry — never wait again.
    const ready = candidates.find(
      (v) => evaluateVariantEligibility({ targetTick: v.tick, freshLiveTick, net, rpcUrl }).status === 'ready',
    )
    if (!ready) {
      return { action: 'halt-no-variants', reason: 'no ready variant left (all remaining slots expired or too-close-risky)' }
    }
    return { action: 'auto-failover-0qu', nextTick: ready.tick, nextTxId: ready.txId }
  }

  // Value transfer (or non-self 0-Qu): balance proof required, NEVER auto-broadcast.
  // BLOCKER-2: the baseline MUST exist and predate the failed variant (a baseline captured at/
  // after the failure could already include the spend and fake an "unchanged" proof).
  if (!beforeBal) {
    return { action: 'wait-for-archiver', reason: 'pre-failure balance baseline required before value-transfer failover' }
  }
  if (beforeBal.tick >= failedVariantTick) {
    return { action: 'wait-for-archiver', reason: `balance baseline (tick ${beforeBal.tick}) does not predate failed variant ${failedVariantTick}` }
  }
  // Earliest non-expired candidate (ascending order => ready slots come first)
  let chosen: (typeof candidates)[number] | null = null
  for (const v of candidates) {
    const e = evaluateVariantEligibility({ targetTick: v.tick, freshLiveTick, net, rpcUrl })
    if (e.status === 'expired') continue
    chosen = v
    break
  }
  if (!chosen) {
    return { action: 'halt-no-variants', reason: 'all remaining variants expired' }
  }
  if (!afterBal) {
    return { action: 'wait-for-archiver', reason: 'balance snapshot at tick >= failed variant required before failover' }
  }
  if (afterBal.tick < failedVariantTick) {
    return { action: 'wait-for-archiver', reason: `balance snapshot (tick ${afterBal.tick}) older than failed variant ${failedVariantTick}` }
  }
  // BLOCKER-2: an outgoing transfer landing AT/AFTER the failed tick means the "miss" may have landed
  if (
    beforeBal.latestOutgoingTransferTick !== undefined &&
    afterBal.latestOutgoingTransferTick !== undefined &&
    afterBal.latestOutgoingTransferTick >= failedVariantTick
  ) {
    return {
      action: 'halt-balance-changed',
      reason: `an outgoing transfer at tick ${afterBal.latestOutgoingTransferTick} >= failed variant ${failedVariantTick} — the missed tx may have landed; check balance before retrying`,
    }
  }
  const unchanged =
    beforeBal.outgoingAmountQu === afterBal.outgoingAmountQu &&
    beforeBal.numberOfOutgoingTransfers === afterBal.numberOfOutgoingTransfers
  if (!unchanged) {
    return {
      action: 'halt-balance-changed',
      reason: `outgoing changed between snapshots (amount ${beforeBal.outgoingAmountQu}->${afterBal.outgoingAmountQu}, count ${beforeBal.numberOfOutgoingTransfers}->${afterBal.numberOfOutgoingTransfers}) — the missed tx MAY have landed; check balance before retrying`,
    }
  }
  return {
    action: 'require-manual-confirm',
    nextTick: chosen.tick,
    nextTxId: chosen.txId,
    balanceProofSummary: `verified unchanged at tick ${afterBal.tick}: outgoing=${afterBal.outgoingAmountQu} Qu, count=${afterBal.numberOfOutgoingTransfers} (baseline predates failed variant ${failedVariantTick}; snapshot age ${afterBal.tick - failedVariantTick} ticks past it)`,
  }
}

/**
 * Monotonic-tick guard for the Commit-3 poller (MINOR-3): throws on backward jumps or
 * non-integer ticks. The archive/live-tick sources must never regress without a loud error.
 */
export function assertMonotonicTick(observedTick: number, highestObservedTick: number): void {
  if (!Number.isInteger(observedTick) || !Number.isInteger(highestObservedTick)) {
    throw new Error(`assertMonotonicTick: non-integer tick (observed=${observedTick}, highest=${highestObservedTick})`)
  }
  if (observedTick < highestObservedTick) {
    throw new Error(`assertMonotonicTick: backward tick jump ${highestObservedTick} -> ${observedTick} (archive lag or node restart)`)
  }
}

/**
 * Non-blocking amber hint (spec §5): epoch transitions Wednesday 12:00 UTC — ticks briefly
 * pause and pending future-tick queues clear. Returns a hint within ±15 min of that window.
 */
export function epochRolloverHint(now: Date = new Date()): string | null {
  const wed = now.getUTCDay() === 3 // Wednesday
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes()
  const noon = 12 * 60
  if (wed && Math.abs(minutes - noon) <= 15) {
    return 'Weekly Qubic epoch changeover is near — wait a few minutes after 12:00 UTC before signing time-sensitive transactions.'
  }
  return null
}