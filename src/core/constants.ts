/**
 * QAirgap — single source of truth constants (spec §5.1, harmonized Dec 25 post-probe).
 *
 * Probe verdicts Dec 25 (mainnet re-probe): +120/+240/+360/+480 ALL INCLUDED at exact
 * target tick (moneyFlew=true); halt-era set DROPPED x4 (mempool wipe during 7h stall).
 * maxIncludedDelta = 480 -> maxRecommendedLeadTicks = 420 (480 - 60).
 */

/** Untrusted UI hint. NOT bound to the Qubic 80B tx header (no chain ID — P0-4). */
export type QAirgapNetworkCode = 'm' | 't' | 'c'

export interface NetworkTickProfile {
  minBuildLeadTicks: number
  defaultSingleLeadTicks: number
  safetyNetOffsets: readonly [number, number, number]
  maxRecommendedLeadTicks: number
  broadcastReadyMinTicks: number
  broadcastHardExpireTicks: number
  tickSnapshotMaxAgeMs: number
  archiverLagWarnTicks: number
}

/** Mainnet profile (also used for remote custom RPCs). */
export const MAINNET_PROFILE: NetworkTickProfile = Object.freeze({
  minBuildLeadTicks: 60,
  defaultSingleLeadTicks: 240,
  safetyNetOffsets: Object.freeze([120, 240, 360]) as readonly [number, number, number],
  maxRecommendedLeadTicks: 420,
  broadcastReadyMinTicks: 60,
  broadcastHardExpireTicks: 35,
  tickSnapshotMaxAgeMs: 15_000,
  archiverLagWarnTicks: 60,
})

/** Local testnet profile (also used for localhost custom RPCs). */
export const TESTNET_PROFILE: NetworkTickProfile = Object.freeze({
  minBuildLeadTicks: 10,
  defaultSingleLeadTicks: 30,
  safetyNetOffsets: Object.freeze([30, 60, 90]) as readonly [number, number, number],
  maxRecommendedLeadTicks: 240,
  broadcastReadyMinTicks: 10,
  broadcastHardExpireTicks: 5,
  tickSnapshotMaxAgeMs: 5_000,
  archiverLagWarnTicks: 15,
})

export const MAX_U32 = 0xffffffff
export const MAX_INPUT_SIZE = 880
export const SIGNATURE_LENGTH = 64
export const TRANSACTION_HEADER_SIZE = 80

/** Single-QR payload cap (v0.1): inputSize and total JSON wire bytes. QR V25-M ceiling = 997B. */
export const MAX_QR_INPUT_SIZE = 300
export const MAX_QR_WIRE_BYTES = 950

/** QKeep QKP1 offchain anchor inputType (0x514B). */
export const QKP1_INPUT_TYPE = 20811

/** K12 domain-separation tags — trailing '|' on ALL tags (spec §2.2 unified convention). */
export const DOMAIN_TAGS = Object.freeze({
  unsignedBundle: 'QAIRGAP-UB-V1|',
  signedBundle: 'QAIRGAP-SB-V1|',
  seedFingerprint: 'QAIRGAP-FP-V1|',
  watchlist: 'QAIRGAP-WL-V1|',
  dice: 'QAIRGAP-DICE-V1|',
  seed55: 'QAIRGAP-SEED55-V1|',
})

/** Unbiased rejection-sampling threshold for 26-letter alphabet: 9*26 = 234 (zero modulo bias). */
export const REJECTION_THRESHOLD = 234
export const SEED55_LENGTH = 55

/** Practice Mode marker — present ONLY in demo bundles; real signing/broadcast hard-blocked when true. */
export const DEMO_BUNDLE_KIND = 'u' as const