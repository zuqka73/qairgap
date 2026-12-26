/**
 * QAirgap — raw Qubic transaction serializer/deserializer (spec §2.1).
 *
 * Binary layout (@qubic-labs/core@1.0.3 verified):
 *   0..31   sourcePublicKey32 (32B FourQ, non-zero)
 *   32..63  destinationPublicKey32 (32B, non-zero)
 *   64..71  amount (int64 LE, 0..MAX_I64)
 *   72..75  tick/targetTick (uint32 LE, 1..0xffffffff)
 *   76..77  inputType (uint16 LE)
 *   78..79  inputSize (uint16 LE, 0..880; MUST equal len-80 unsigned / len-144 signed)
 *   80..    inputBytes (exact inputSize)
 *   +64B    signature (signed only), valid over K12(raw[0..80+inputSize-1], 32)
 */
import {
  MAX_I64,
  SIGNATURE_LENGTH,
  TRANSACTION_HEADER_SIZE,
  buildUnsignedTransaction,
  identityFromPublicKey,
  privateKeyFromSeed,
  publicKeyFromIdentity,
  signTransaction,
  transactionId,
  unsignedTransactionDigest,
} from '@qubic-labs/core'
import { generatePublicKey, verify as schnorrqVerify } from '@qubic-labs/schnorrq'
import {
  MAX_INPUT_SIZE,
  MAX_QR_INPUT_SIZE,
  MAX_QR_WIRE_BYTES,
  MAX_U32,
} from './constants.js'
import { bytesEqual, readU16LE, readU32LE, writeU32LE, zeroize } from './encoding.js'
import { parseAndValidateSeedInput, type SeedKind } from './qubic-keys.js'

export const QAIRGAP_HEADER_SIZE = TRANSACTION_HEADER_SIZE // 80
export const QAIRGAP_SIGNATURE_SIZE = SIGNATURE_LENGTH // 64
export const QAIRGAP_MAX_INPUT_SIZE = MAX_INPUT_SIZE // 880
export const QAIRGAP_MAX_QR_INPUT_SIZE = MAX_QR_INPUT_SIZE // 300
export { MAX_QR_WIRE_BYTES as QAIRGAP_MAX_QR_WIRE_BYTES } from './constants.js'

export interface DecodedUnsignedTx {
  sourcePublicKey32: Uint8Array
  sourceIdentity: string
  destinationPublicKey32: Uint8Array
  destinationIdentity: string
  amountQu: bigint
  tick: number
  inputType: number
  inputSize: number
  inputBytes: Uint8Array
  rawUnsignedBytes: Uint8Array
}

export interface DecodedSignedTx extends DecodedUnsignedTx {
  signature64: Uint8Array
  rawSignedBytes: Uint8Array
  signatureValid: boolean
}

export interface EncodeUnsignedTxParams {
  sourceIdentity: string
  destinationIdentity: string
  amountQu: bigint
  tick: number
  inputType: number
  inputBytes?: Uint8Array
}

export interface ParsedSeedInput {
  normalized: string
  kind: SeedKind
  hadWhitespace: boolean
  /** Diagnostic hints (uppercase letters, non-ASCII homoglyphs) — spec §2.1 doc comment. */
  hints: string[]
}

/**
 * Accepts QAirgap's own 11x5 grouped paper format ("abcde fghij ...") by stripping
 * internal spaces/tabs/newlines before delegating to `parseAndValidateSeedInput`.
 */
export function parseAirgapSeedInput(rawInput: string): ParsedSeedInput {
  const parsed = parseAndValidateSeedInput(rawInput)
  return {
    normalized: parsed.normalized,
    kind: parsed.kind,
    hadWhitespace: parsed.hadWhitespace,
    hints: parsed.hints,
  }
}

function assertIdentity60(identity: string): void {
  // Qubic identities are 60 chars, uppercase A-Z only (no digits — verified against mainnet
  // vault addresses); a 60-A identity maps to a NULL public key otherwise (MAJOR-2).
  if (!/^[A-Z]{60}$/.test(identity)) throw new Error(`encodeUnsignedTx: invalid identity "${identity.slice(0, 12)}..."`)
}

export function encodeUnsignedTx(params: EncodeUnsignedTxParams): Uint8Array {
  assertIdentity60(params.sourceIdentity)
  assertIdentity60(params.destinationIdentity)
  if (params.amountQu < 0n || params.amountQu > MAX_I64) throw new Error('encodeUnsignedTx: amount out of i64 range')
  if (!Number.isInteger(params.tick) || params.tick < 1 || params.tick > MAX_U32) {
    throw new Error(`encodeUnsignedTx: tick ${params.tick} out of uint32 range (>=1)`)
  }
  const inputBytes = params.inputBytes ?? new Uint8Array(0)
  if (inputBytes.length > MAX_INPUT_SIZE) throw new Error(`encodeUnsignedTx: inputSize ${inputBytes.length} > ${MAX_INPUT_SIZE}`)
  if (!Number.isInteger(params.inputType) || params.inputType < 0 || params.inputType > 0xffff) {
    throw new Error('encodeUnsignedTx: inputType out of uint16 range')
  }
  // MAJOR-2: reject NULL public keys (the 60-A identity decodes to an all-zero 32-byte key)
  const sourcePk = publicKeyFromIdentity(params.sourceIdentity)
  const destPk = publicKeyFromIdentity(params.destinationIdentity)
  if (isNullPublicKey32(sourcePk)) throw new Error('encodeUnsignedTx: source identity maps to NULL public key')
  if (isNullPublicKey32(destPk)) throw new Error('encodeUnsignedTx: destination identity maps to NULL public key')
  return buildUnsignedTransaction({
    sourcePublicKey32: sourcePk,
    destinationPublicKey32: destPk,
    amount: params.amountQu,
    tick: params.tick,
    inputType: params.inputType,
    inputBytes,
  })
}

function isNullPublicKey32(pk: Uint8Array): boolean {
  for (let i = 0; i < pk.length; i++) if (pk[i] !== 0) return false
  return true
}

export function decodeUnsignedTx(rawBytes: Uint8Array): DecodedUnsignedTx {
  if (rawBytes.length < TRANSACTION_HEADER_SIZE) throw new Error('decodeUnsignedTx: shorter than 80B header')
  const sourcePublicKey32 = rawBytes.slice(0, 32)
  const destinationPublicKey32 = rawBytes.slice(32, 64)
  if (isNullPublicKey32(sourcePublicKey32)) throw new Error('decodeUnsignedTx: NULL source public key')
  if (isNullPublicKey32(destinationPublicKey32)) throw new Error('decodeUnsignedTx: NULL destination public key')

  // amount int64 LE (core readI64LE on an 8-byte slice)
  const amountView = new DataView(rawBytes.buffer, rawBytes.byteOffset + 64, 8)
  const amountQu = amountView.getBigInt64(0, true)
  if (amountQu < 0n || amountQu > MAX_I64) throw new Error(`decodeUnsignedTx: amount ${amountQu} out of range`)

  const tick = readU32LE(rawBytes, 72)
  if (tick < 1 || tick > MAX_U32) throw new Error(`decodeUnsignedTx: tick ${tick} out of range`)
  const inputType = readU16LE(rawBytes, 76)
  const inputSize = readU16LE(rawBytes, 78)
  if (inputSize > MAX_INPUT_SIZE) throw new Error(`decodeUnsignedTx: inputSize ${inputSize} > ${MAX_INPUT_SIZE}`)
  if (inputSize !== rawBytes.length - TRANSACTION_HEADER_SIZE) {
    throw new Error(`decodeUnsignedTx: inputSize ${inputSize} != actual payload ${rawBytes.length - TRANSACTION_HEADER_SIZE}`)
  }
  const inputBytes = rawBytes.slice(TRANSACTION_HEADER_SIZE, TRANSACTION_HEADER_SIZE + inputSize)

  return {
    sourcePublicKey32,
    sourceIdentity: identityFromPublicKey(sourcePublicKey32),
    destinationPublicKey32,
    destinationIdentity: identityFromPublicKey(destinationPublicKey32),
    amountQu,
    tick,
    inputType,
    inputSize,
    inputBytes,
    rawUnsignedBytes: rawBytes.slice(),
  }
}

export async function decodeSignedTx(rawBytes: Uint8Array): Promise<DecodedSignedTx> {
  const expectedMin = TRANSACTION_HEADER_SIZE + SIGNATURE_LENGTH
  if (rawBytes.length < expectedMin) throw new Error('decodeSignedTx: shorter than header+signature')
  const inputSize = readU16LE(rawBytes, 78)
  const expectedLen = TRANSACTION_HEADER_SIZE + inputSize + SIGNATURE_LENGTH
  if (rawBytes.length !== expectedLen) {
    throw new Error(`decodeSignedTx: length ${rawBytes.length} != expected ${expectedLen} (inputSize ${inputSize})`)
  }
  const rawUnsigned = rawBytes.slice(0, TRANSACTION_HEADER_SIZE + inputSize)
  const signature64 = rawBytes.slice(TRANSACTION_HEADER_SIZE + inputSize, expectedLen)
  const base = decodeUnsignedTx(rawUnsigned)
  let signatureValid = false
  try {
    const digest = await unsignedTransactionDigest(rawUnsigned)
    signatureValid = Boolean(await schnorrqVerify(base.sourcePublicKey32, digest, signature64))
  } catch {
    signatureValid = false
  }
  return { ...base, signature64, rawSignedBytes: rawBytes.slice(), signatureValid }
}

/** Returns a NEW 80+inputSize byte array with ONLY bytes 72..75 replaced (tick). */
export function cloneUnsignedTxWithTick(rawUnsigned: Uint8Array, newTick: number): Uint8Array {
  if (!Number.isInteger(newTick) || newTick < 1 || newTick > MAX_U32) {
    throw new Error(`cloneUnsignedTxWithTick: tick ${newTick} out of uint32 range`)
  }
  // Validate header integrity first
  decodeUnsignedTx(rawUnsigned)
  const out = rawUnsigned.slice()
  const tickBytes = writeU32LE(newTick)
  out[72] = tickBytes[0] as number
  out[73] = tickBytes[1] as number
  out[74] = tickBytes[2] as number
  out[75] = tickBytes[3] as number
  return out
}

export function assembleSignedTx(rawUnsigned: Uint8Array, signature64: Uint8Array): Uint8Array {
  if (signature64.length !== SIGNATURE_LENGTH) throw new Error('assembleSignedTx: signature must be 64 bytes')
  decodeUnsignedTx(rawUnsigned) // integrity check
  const out = new Uint8Array(rawUnsigned.length + SIGNATURE_LENGTH)
  out.set(rawUnsigned, 0)
  out.set(signature64, rawUnsigned.length)
  return out
}

export interface SignUnsignedTxParams {
  seedInput: string
  rawUnsignedBytes: Uint8Array
  /** Derivation index (subseed). Default 0. */
  index?: number
}

/**
 * Signs an unsigned tx via `@qubic-labs/core` `signTransaction` inside the derived-subseed
 * path, enforcing `derivedPublicKey32 === decoded.sourcePublicKey32` (hard wrong-key block).
 * Zeroizes `subSeed32` unconditionally in `finally`.
 */
export async function signUnsignedTxWithSeed(
  params: SignUnsignedTxParams,
): Promise<{
  signedTxBytes: Uint8Array
  signature64: Uint8Array
  txId: string
  sourceIdentity: string
  tick: number
}> {
  const decoded = decodeUnsignedTx(params.rawUnsignedBytes)
  const parsed = parseAndValidateSeedInput(params.seedInput)
  const index = params.index ?? 0
  let secretKey32: Uint8Array | null = null
  try {
    secretKey32 = await privateKeyFromSeed(parsed.normalized, index)
    // MINOR-2: derive the public key from the secret we already hold (publicKeyFromSeed would
    // run privateKeyFromSeed a second time inside @qubic-labs/core and leave it unzeroized)
    const derivedPub = generatePublicKey(secretKey32)
    if (!bytesEqual(derivedPub, decoded.sourcePublicKey32)) {
      throw new Error('WRONG_KEY: seed unlocks a different wallet than the request belongs to')
    }
    const signature64 = await signTransaction(params.rawUnsignedBytes, secretKey32)
    const signedTxBytes = assembleSignedTx(params.rawUnsignedBytes, signature64)
    const txId = await transactionId(signedTxBytes)
    return { signedTxBytes, signature64, txId, sourceIdentity: decoded.sourceIdentity, tick: decoded.tick }
  } finally {
    if (secretKey32) zeroize(secretKey32)
  }
}

/** Convenience: txId-style digest of an unsigned tx bytes (pre-signature identity of the request).
 *  MAJOR-1 fix: transactionDigest() requires the 144B signed length; unsigned txs are 80..944B. */
export async function unsignedTxId(rawUnsigned: Uint8Array): Promise<string> {
  decodeUnsignedTx(rawUnsigned)
  const digest = await unsignedTransactionDigest(rawUnsigned)
  const { bytesToHex } = await import('./encoding.js')
  return bytesToHex(digest, false)
}