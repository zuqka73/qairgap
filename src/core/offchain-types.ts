/**
 * QAirgap — QKP1 offchain anchor types (port of QKeep's mainnet-proven wire format).
 *
 * Wire format (12-byte header + opcode body):
 *   0..3   magic u32LE = 0x31504b51 ("QKP1")
 *   4      wire version u8 = 1
 *   5      opcode u8 (0x01..0x06)
 *   6      flags u8 (bit0 = HAS_KIT_PASSPHRASE)
 *   7      reserved
 *   8..9   anchorEpochHint u16LE (0..9999)
 *   10..11 reserved
 */

export const QKEEP_OFFCHAIN_INPUT_TYPE = 0x514b // 20811 ("QK" in ASCII)
export const QKEEP_OFFCHAIN_MAGIC = 0x31504b51 // "QKP1" u32 LE
export const QKEEP_OFFCHAIN_WIRE_VERSION = 1

export const SIZEOF_OFFCHAIN_HEADER = 12
export const SIZEOF_OFFCHAIN_HEARTBEAT = 64
export const SIZEOF_OFFCHAIN_EXTEND_GRACE = 64
export const SIZEOF_OFFCHAIN_UPDATE_BENEFICIARY = 56
export const SIZEOF_OFFCHAIN_CLAIM_INITIATE = 84
export const SIZEOF_OFFCHAIN_CLAIM_FINALIZE = 52
export const SIZEOF_OFFCHAIN_CANCEL_WITHDRAW = 20

// QKeep vault parameter ranges (validated during decode; out-of-range => not a valid anchor)
export const QKEEP_MAX_EPOCH = 9999
export const MIN_GRACE_EPOCHS = 2
export const MAX_GRACE_EPOCHS = 52
export const MIN_NUDGE_EPOCHS = 1
export const MAX_NUDGE_EPOCHS = 12
export const MIN_CHALLENGE_EPOCHS = 1
export const MAX_CHALLENGE_EPOCHS = 12
export const MAX_VACATION_EPOCHS = 26

export const OffchainAnchorOpcode = {
  HEARTBEAT: 0x01,
  EXTEND_GRACE: 0x02,
  UPDATE_BENEFICIARY: 0x03,
  CLAIM_INITIATE: 0x04,
  CLAIM_FINALIZE: 0x05,
  CANCEL_WITHDRAW: 0x06,
} as const

export type OffchainAnchorOpcodeValue =
  (typeof OffchainAnchorOpcode)[keyof typeof OffchainAnchorOpcode]

export const OffchainAnchorOpcodeNames: Record<number, string> = {
  0x01: 'HEARTBEAT',
  0x02: 'EXTEND_GRACE',
  0x03: 'UPDATE_BENEFICIARY',
  0x04: 'CLAIM_INITIATE',
  0x05: 'CLAIM_FINALIZE',
  0x06: 'CANCEL_WITHDRAW',
}

export const OffchainAnchorFlags = {
  NONE: 0x00,
  HAS_KIT_PASSPHRASE: 0x01,
} as const

export interface OffchainAnchorHeader {
  magic: number
  version: number
  opcode: OffchainAnchorOpcodeValue
  flags: number
  anchorEpochHint: number
}

export interface DecodedHeartbeatAnchor extends OffchainAnchorHeader {
  opcode: typeof OffchainAnchorOpcode.HEARTBEAT | typeof OffchainAnchorOpcode.EXTEND_GRACE
  beneficiaryCommitHash32: Uint8Array
  beneficiaryCommitHex: string
  kitCheckTag4: Uint8Array
  kitCheckTagHex: string
  vaultNonce: bigint
  graceEpochs: number
  nudgeEpochs: number
  challengeEpochs: number
  extraGraceEpochs: number
}

export interface DecodedUpdateBeneficiaryAnchor extends OffchainAnchorHeader {
  opcode: typeof OffchainAnchorOpcode.UPDATE_BENEFICIARY
  newBeneficiaryCommitHash32: Uint8Array
  newBeneficiaryCommitHex: string
  newKitCheckTag4: Uint8Array
  newKitCheckTagHex: string
  vaultNonce: bigint
}

export interface DecodedClaimInitiateAnchor extends OffchainAnchorHeader {
  opcode: typeof OffchainAnchorOpcode.CLAIM_INITIATE
  beneficiaryPublicKey32: Uint8Array
  beneficiaryIdentity: string
  salt32: Uint8Array
  saltHex: string
  vaultNonce: bigint
}

export interface DecodedClaimFinalizeAnchor extends OffchainAnchorHeader {
  opcode: typeof OffchainAnchorOpcode.CLAIM_FINALIZE
  claimInitiateTxDigest32: Uint8Array
  claimInitiateTxId: string
  vaultNonce: bigint
}

export interface DecodedCancelWithdrawAnchor extends OffchainAnchorHeader {
  opcode: typeof OffchainAnchorOpcode.CANCEL_WITHDRAW
  vaultNonce: bigint
}

export type DecodedOffchainAnchor =
  | DecodedHeartbeatAnchor
  | DecodedUpdateBeneficiaryAnchor
  | DecodedClaimInitiateAnchor
  | DecodedClaimFinalizeAnchor
  | DecodedCancelWithdrawAnchor