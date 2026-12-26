/**
 * QAirgap — QKP1 anchor decoder (standalone port of QKeep's mainnet-proven tryDecodeOffchainAnchor).
 *
 * Returns `null` (never throws) on non-QKeep bytes, unknown magic, unsupported wire version,
 * truncated length, or out-of-range fields. Used by the review decoder to render plain-English
 * QKeep vault actions (spec §4.3) — the Signer never trusts Watch-supplied helper fields.
 *
 * Also hosts the HEARTBEAT encoder (`encodeOffchainHeartbeatAnchor`, port of QKeep's
 * mainnet-proven encoder) so the Watch app can build fresh check-in payloads from a
 * loaded vault state (spec §12.3 Tab B).
 */
import { identityFromPublicKey, readU64LE } from '@qubic-labs/core'
import { readU16LE, readU32LE, writeU16LE, writeU32LE } from './encoding.js'
import { bytesToHex } from './encoding.js'
import {
  MAX_CHALLENGE_EPOCHS,
  MAX_GRACE_EPOCHS,
  MAX_NUDGE_EPOCHS,
  MAX_VACATION_EPOCHS,
  MIN_CHALLENGE_EPOCHS,
  MIN_GRACE_EPOCHS,
  MIN_NUDGE_EPOCHS,
  OffchainAnchorOpcode,
  QKEEP_MAX_EPOCH,
  QKEEP_OFFCHAIN_MAGIC,
  QKEEP_OFFCHAIN_WIRE_VERSION,
  SIZEOF_OFFCHAIN_CANCEL_WITHDRAW,
  SIZEOF_OFFCHAIN_CLAIM_FINALIZE,
  SIZEOF_OFFCHAIN_CLAIM_INITIATE,
  SIZEOF_OFFCHAIN_HEADER,
  SIZEOF_OFFCHAIN_HEARTBEAT,
  SIZEOF_OFFCHAIN_UPDATE_BENEFICIARY,
  type DecodedOffchainAnchor,
} from './offchain-types.js'

function isNullBytes32(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.length; i++) if (buf[i] !== 0) return false
  return true
}

/**
 * Decodes a `"QKP1"` payload. Returns `null` (never throws) on non-QKeep bytes,
 * unknown magic, unsupported major wire version, truncated length, or out-of-range fields.
 */
export function tryDecodeOffchainAnchor(inputBytes: Uint8Array): DecodedOffchainAnchor | null {
  if (!(inputBytes instanceof Uint8Array) || inputBytes.byteLength < SIZEOF_OFFCHAIN_HEADER) {
    return null
  }
  const magic = readU32LE(inputBytes, 0)
  if (magic !== QKEEP_OFFCHAIN_MAGIC) {
    return null
  }
  const version = inputBytes[4] ?? 0
  if (version !== QKEEP_OFFCHAIN_WIRE_VERSION) {
    return null
  }
  const opcode = inputBytes[5] ?? 0
  const flags = inputBytes[6] ?? 0
  const anchorEpochHint = readU16LE(inputBytes, 8)
  if (anchorEpochHint > QKEEP_MAX_EPOCH) {
    return null
  }

  switch (opcode) {
    case OffchainAnchorOpcode.HEARTBEAT:
    case OffchainAnchorOpcode.EXTEND_GRACE: {
      if (inputBytes.byteLength !== SIZEOF_OFFCHAIN_HEARTBEAT) return null
      const beneficiaryCommitHash32 = inputBytes.slice(12, 44)
      if (isNullBytes32(beneficiaryCommitHash32)) return null
      const kitCheckTag4 = inputBytes.slice(44, 48)
      const vaultNonce = readU64LE(inputBytes, 48)
      if (vaultNonce < 1n) return null
      const graceEpochs = readU16LE(inputBytes, 56)
      const nudgeEpochs = readU16LE(inputBytes, 58)
      const challengeEpochs = readU16LE(inputBytes, 60)
      const extraGraceEpochs = readU16LE(inputBytes, 62)

      if (graceEpochs < MIN_GRACE_EPOCHS || graceEpochs > MAX_GRACE_EPOCHS) return null
      if (nudgeEpochs < MIN_NUDGE_EPOCHS || nudgeEpochs > MAX_NUDGE_EPOCHS) return null
      if (challengeEpochs < MIN_CHALLENGE_EPOCHS || challengeEpochs > MAX_CHALLENGE_EPOCHS) return null
      if (opcode === OffchainAnchorOpcode.HEARTBEAT && extraGraceEpochs !== 0) return null
      if (
        opcode === OffchainAnchorOpcode.EXTEND_GRACE &&
        (extraGraceEpochs < 1 || extraGraceEpochs > MAX_VACATION_EPOCHS)
      ) {
        return null
      }

      return {
        magic,
        version,
        opcode,
        flags,
        anchorEpochHint,
        beneficiaryCommitHash32,
        beneficiaryCommitHex: bytesToHex(beneficiaryCommitHash32, true),
        kitCheckTag4,
        kitCheckTagHex: bytesToHex(kitCheckTag4, true),
        vaultNonce,
        graceEpochs,
        nudgeEpochs,
        challengeEpochs,
        extraGraceEpochs,
      }
    }

    case OffchainAnchorOpcode.UPDATE_BENEFICIARY: {
      if (inputBytes.byteLength !== SIZEOF_OFFCHAIN_UPDATE_BENEFICIARY) return null
      const newBeneficiaryCommitHash32 = inputBytes.slice(12, 44)
      if (isNullBytes32(newBeneficiaryCommitHash32)) return null
      const newKitCheckTag4 = inputBytes.slice(44, 48)
      const vaultNonce = readU64LE(inputBytes, 48)
      if (vaultNonce < 1n) return null

      return {
        magic,
        version,
        opcode,
        flags,
        anchorEpochHint,
        newBeneficiaryCommitHash32,
        newBeneficiaryCommitHex: bytesToHex(newBeneficiaryCommitHash32, true),
        newKitCheckTag4,
        newKitCheckTagHex: bytesToHex(newKitCheckTag4, true),
        vaultNonce,
      }
    }

    case OffchainAnchorOpcode.CLAIM_INITIATE: {
      if (inputBytes.byteLength !== SIZEOF_OFFCHAIN_CLAIM_INITIATE) return null
      const beneficiaryPublicKey32 = inputBytes.slice(12, 44)
      if (isNullBytes32(beneficiaryPublicKey32)) return null
      const salt32 = inputBytes.slice(44, 76)
      const vaultNonce = readU64LE(inputBytes, 76)
      if (vaultNonce < 1n) return null

      return {
        magic,
        version,
        opcode,
        flags,
        anchorEpochHint,
        beneficiaryPublicKey32,
        beneficiaryIdentity: identityFromPublicKey(beneficiaryPublicKey32),
        salt32,
        saltHex: bytesToHex(salt32, true),
        vaultNonce,
      }
    }

    case OffchainAnchorOpcode.CLAIM_FINALIZE: {
      if (inputBytes.byteLength !== SIZEOF_OFFCHAIN_CLAIM_FINALIZE) return null
      const claimInitiateTxDigest32 = inputBytes.slice(12, 44)
      if (isNullBytes32(claimInitiateTxDigest32)) return null
      const vaultNonce = readU64LE(inputBytes, 44)
      if (vaultNonce < 1n) return null

      return {
        magic,
        version,
        opcode,
        flags,
        anchorEpochHint,
        claimInitiateTxDigest32,
        claimInitiateTxId: identityFromPublicKey(claimInitiateTxDigest32, { lowerCase: true }),
        vaultNonce,
      }
    }

    case OffchainAnchorOpcode.CANCEL_WITHDRAW: {
      if (inputBytes.byteLength !== SIZEOF_OFFCHAIN_CANCEL_WITHDRAW) return null
      const vaultNonce = readU64LE(inputBytes, 12)
      if (vaultNonce < 1n) return null

      return {
        magic,
        version,
        opcode,
        flags,
        anchorEpochHint,
        vaultNonce,
      }
    }

    default:
      return null
  }
}

export interface EncodeHeartbeatAnchorParams {
  /** 32-byte beneficiary commitment, non-zero (decoder rejects all-zero). */
  beneficiaryCommitHash32: Uint8Array
  /** 4-byte kit check tag K12("QKEEP-KIT-CHK-V1" || commitHash32 || salt32, 4). */
  kitCheckTag4: Uint8Array
  /** Vault nonce u64, >= 1 (decoder rejects 0). */
  vaultNonce: bigint
  /** 2..52 (MIN/MAX_GRACE_EPOCHS). */
  graceEpochs: number
  /** 1..12 (MIN/MAX_NUDGE_EPOCHS). */
  nudgeEpochs: number
  /** 1..12 (MIN/MAX_CHALLENGE_EPOCHS). */
  challengeEpochs: number
  /** Epoch hint anchored in the header (0..QKEEP_MAX_EPOCH). */
  anchorEpochHint: number
  /** Anchor flags (default: none). */
  flags?: number
}

/**
 * Encodes a 64-byte QKP1 HEARTBEAT payload (port of QKeep's mainnet-proven
 * `encodeOffchainHeartbeatAnchor`). Validation mirrors the decoder's HEARTBEAT
 * branch exactly, so every encoded payload round-trips through
 * `tryDecodeOffchainAnchor` with identical field values.
 */
export function encodeOffchainHeartbeatAnchor(params: EncodeHeartbeatAnchorParams): Uint8Array {
  if (params.beneficiaryCommitHash32.length !== 32) {
    throw new RangeError('beneficiaryCommitHash32 must be 32 bytes')
  }
  if (isNullBytes32(params.beneficiaryCommitHash32)) {
    throw new RangeError('beneficiaryCommitHash32 must be non-zero')
  }
  if (params.kitCheckTag4.length !== 4) {
    throw new RangeError('kitCheckTag4 must be 4 bytes')
  }
  if (params.vaultNonce < 1n || params.vaultNonce > 0xffffffffffffffffn) {
    throw new RangeError('vaultNonce must be a positive u64')
  }
  if (
    !Number.isInteger(params.graceEpochs) ||
    params.graceEpochs < MIN_GRACE_EPOCHS ||
    params.graceEpochs > MAX_GRACE_EPOCHS
  ) {
    throw new RangeError(`graceEpochs must be ${MIN_GRACE_EPOCHS}..${MAX_GRACE_EPOCHS}`)
  }
  if (
    !Number.isInteger(params.nudgeEpochs) ||
    params.nudgeEpochs < MIN_NUDGE_EPOCHS ||
    params.nudgeEpochs > MAX_NUDGE_EPOCHS
  ) {
    throw new RangeError(`nudgeEpochs must be ${MIN_NUDGE_EPOCHS}..${MAX_NUDGE_EPOCHS}`)
  }
  if (
    !Number.isInteger(params.challengeEpochs) ||
    params.challengeEpochs < MIN_CHALLENGE_EPOCHS ||
    params.challengeEpochs > MAX_CHALLENGE_EPOCHS
  ) {
    throw new RangeError(
      `challengeEpochs must be ${MIN_CHALLENGE_EPOCHS}..${MAX_CHALLENGE_EPOCHS}`,
    )
  }
  if (
    !Number.isInteger(params.anchorEpochHint) ||
    params.anchorEpochHint < 0 ||
    params.anchorEpochHint > QKEEP_MAX_EPOCH
  ) {
    throw new RangeError(`anchorEpochHint must be 0..${QKEEP_MAX_EPOCH}`)
  }
  // MINOR-2: validate flags as a u8 like every other field (no silent modulo-256 wrap).
  const flags = params.flags ?? 0
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
    throw new RangeError('flags must be an integer 0..255')
  }

  const buf = new Uint8Array(SIZEOF_OFFCHAIN_HEARTBEAT)
  buf.set(writeU32LE(QKEEP_OFFCHAIN_MAGIC), 0)
  buf[4] = QKEEP_OFFCHAIN_WIRE_VERSION
  buf[5] = OffchainAnchorOpcode.HEARTBEAT
  buf[6] = flags
  // buf[7] reserved (0)
  buf.set(writeU16LE(params.anchorEpochHint), 8)
  // buf[10..11] reserved (0)
  buf.set(params.beneficiaryCommitHash32, 12)
  buf.set(params.kitCheckTag4, 44)
  new DataView(buf.buffer).setBigUint64(48, params.vaultNonce, true)
  buf.set(writeU16LE(params.graceEpochs), 56)
  buf.set(writeU16LE(params.nudgeEpochs), 58)
  buf.set(writeU16LE(params.challengeEpochs), 60)
  buf.set(writeU16LE(0), 62) // HEARTBEAT: extraGraceEpochs = 0
  return buf
}
