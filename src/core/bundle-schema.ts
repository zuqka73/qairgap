/**
 * QAirgap — QR & file bundle schemas + unified K12 domain-separated checksums (spec §2.2).
 *
 * Strict input hygiene: <=64KB raw JSON, allowlist keys (no __proto__/constructor/prototype),
 * canonical Base64 only, lbl printable-ASCII <=48 (blocks RTL-override spoofing),
 * ts/sigs length 1|3 strictly ascending, ts[0] === baseTx.tick, sigs[0].t === baseTx.tick.
 */
import {
  MAX_QR_INPUT_SIZE,
  MAX_QR_WIRE_BYTES,
  MAX_U32,
  SIGNATURE_LENGTH,
  TRANSACTION_HEADER_SIZE,
  type QAirgapNetworkCode,
} from './constants.js'
import { base64ToBytes, bytesToBase64, utf8ToBytes } from './encoding.js'
import { seedFingerprintHex, signedBundleChecksum, unsignedBundleChecksum } from './k12.js'
import {
  assembleSignedTx,
  cloneUnsignedTxWithTick,
  decodeUnsignedTx,
  type DecodedSignedTx,
  type DecodedUnsignedTx,
} from './tx-codec.js'
import { transactionId } from '@qubic-labs/core'

export type { QAirgapNetworkCode }

export interface UnsignedBundleV1 {
  v: 1
  k: 'u'
  net: QAirgapNetworkCode
  lt: number // Watch liveTick snapshot (uint32)
  ep: number // Watch epoch snapshot (uint16)
  b: string // Canonical Base64 of base unsigned tx; header tick === ts[0]
  ts: number[] // Strictly ascending targetTicks: length 1 OR 3
  lbl?: string // Optional printable ASCII note, included in chk, NOT signed on-chain
  demo?: true // Present ONLY in Practice Mode; real signing/broadcast hard-blocked when true
  chk: string // 8 uppercase hex chars (4B K12)
}

export interface SignedTickVariantV1 {
  t: number // uint32 targetTick
  s: string // Canonical Base64 of 64-byte SchnorrQ signature (88 chars)
}

export interface SignedBundleV1 {
  v: 1
  k: 's'
  net: QAirgapNetworkCode
  b: string // Echoed verbatim from UnsignedBundleV1.b
  sigs: SignedTickVariantV1[] // length 1 OR 3; strictly ascending t; sigs[0].t === baseTx.tick
  demo?: true // Present ONLY in Practice Mode; Watch NEVER broadcasts demo bundles
  chk: string // 8 uppercase hex chars (4B K12)
}

export type TransportRecommendation = 'qr-ok' | 'file-required'

export type BundleParseErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_JSON'
  | 'WRONG_BUNDLE_KIND'
  | 'SENSITIVE_KIT_DETECTED'
  | 'UNSUPPORTED_VERSION'
  | 'CHECKSUM_MISMATCH'
  | 'INVALID_STRUCTURE'
  | 'INVALID_SIGNATURE'

export class QAirgapBundleError extends Error {
  readonly code: BundleParseErrorCode
  constructor(code: BundleParseErrorCode, message: string) {
    super(message)
    this.name = 'QAirgapBundleError'
    this.code = code
  }
}

const MAX_RAW_JSON_BYTES = 65_536
const NETWORK_CODES: readonly string[] = ['m', 't', 'c']
const UNSIGNED_KEYS = ['v', 'k', 'net', 'lt', 'ep', 'b', 'ts', 'lbl', 'demo', 'chk'] as const
const SIGNED_KEYS = ['v', 'k', 'net', 'b', 'sigs', 'demo', 'chk'] as const
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SENSITIVE_KIT_KEYS = new Set(['saltHex', 'heirSeed', 'wrapKeyHex', 'offchainClaim'])
// lbl present => 1..48 printable ASCII chars (empty string would collide with omitted-lbl chk, BLOCKER-1)
const LBL_RE = /^[\x20-\x7E]{1,48}$/

/** True when the pasted JSON looks like a QKeep Heir_Recovery_Kit (contains private secrets — P0-3).
 *  Recursive walk catches nested/unicode-escaped keys after JSON.parse unescapes them (MINOR-6). */
export function detectSensitiveRecoveryKitJson(rawText: string): boolean {
  if (/"(saltHex|heirSeed|wrapKeyHex|offchainClaim)"\s*:/.test(rawText)) return true
  try {
    const parsed: unknown = JSON.parse(rawText)
    const walk = (node: unknown, depth: number): boolean => {
      if (depth > 8 || node === null || typeof node !== 'object') return false
      if (Array.isArray(node)) return node.some((child) => walk(child, depth + 1))
      for (const [key, value] of Object.entries(node)) {
        if (SENSITIVE_KIT_KEYS.has(key)) return true
        if (walk(value, depth + 1)) return true
      }
      return false
    }
    return walk(parsed, 0)
  } catch {
    // malformed JSON — regex already had its shot
  }
  return false
}

function assertNoDangerousKeys(obj: unknown, depth = 0): void {
  if (depth > 4 || obj === null || typeof obj !== 'object') return
  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key)) throw new QAirgapBundleError('INVALID_STRUCTURE', `forbidden key "${key}" in bundle JSON`)
    assertNoDangerousKeys((obj as Record<string, unknown>)[key], depth + 1)
  }
}

function parseRawJson(rawText: string): Record<string, unknown> {
  // Fast path: UTF-8 byte length >= UTF-16 length, so an over-long string short-circuits
  // without allocating a huge buffer (NIT-7 DoS guard).
  if (rawText.length > MAX_RAW_JSON_BYTES) {
    throw new QAirgapBundleError('PAYLOAD_TOO_LARGE', `raw JSON > ${MAX_RAW_JSON_BYTES}B cap`)
  }
  if (utf8ToBytes(rawText).length > MAX_RAW_JSON_BYTES) {
    throw new QAirgapBundleError('PAYLOAD_TOO_LARGE', `raw JSON ${utf8ToBytes(rawText).length}B > ${MAX_RAW_JSON_BYTES}B cap`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new QAirgapBundleError('INVALID_JSON', 'bundle JSON failed to parse')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QAirgapBundleError('INVALID_JSON', 'bundle JSON must be a flat object')
  }
  const obj = parsed as Record<string, unknown>
  assertNoDangerousKeys(obj)
  return obj
}

function requireKnownKeys(obj: Record<string, unknown>, allowed: readonly string[], kindLabel: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new QAirgapBundleError('INVALID_STRUCTURE', `unknown key "${key}" in ${kindLabel} bundle`)
    }
  }
}

function requireVersion(obj: Record<string, unknown>): void {
  if (obj['v'] !== 1) throw new QAirgapBundleError('UNSUPPORTED_VERSION', `unsupported bundle version ${JSON.stringify(obj['v'])}`)
}

function requireNetwork(obj: Record<string, unknown>): QAirgapNetworkCode {
  const net = obj['net']
  if (typeof net !== 'string' || !NETWORK_CODES.includes(net)) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `invalid net code ${JSON.stringify(net)}`)
  }
  return net as QAirgapNetworkCode
}

function assertStrictlyAscendingU32(values: readonly unknown[], field: string): void {
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_U32) {
      throw new QAirgapBundleError('INVALID_STRUCTURE', `${field}[${i}] is not a uint32 tick`)
    }
    if (i > 0 && v <= (values[i - 1] as number)) {
      throw new QAirgapBundleError('INVALID_STRUCTURE', `${field} must be strictly ascending (${field}[${i - 1}]=${values[i - 1]}, ${field}[${i}]=${v})`)
    }
  }
}

function decodeBaseTx(b: unknown): { bytes: Uint8Array; decoded: DecodedUnsignedTx } {
  if (typeof b !== 'string') throw new QAirgapBundleError('INVALID_STRUCTURE', 'bundle.b must be a canonical Base64 string')
  let bytes: Uint8Array
  try {
    bytes = base64ToBytes(b)
  } catch (e) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `bundle.b is not canonical Base64: ${(e as Error).message}`)
  }
  if (bytes.length < TRANSACTION_HEADER_SIZE) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'bundle.b decodes to fewer than 80 header bytes')
  }
  try {
    return { bytes, decoded: decodeUnsignedTx(bytes) }
  } catch (e) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `bundle.b header invalid: ${(e as Error).message}`)
  }
}

export interface CreateUnsignedResult {
  bundle: UnsignedBundleV1
  json: string
  byteLength: number
  transport: TransportRecommendation
}

export async function createUnsignedBundle(params: {
  net: QAirgapNetworkCode
  liveTick: number
  epoch: number
  baseUnsignedTx: Uint8Array
  targetTicks: number[]
  label?: string
  demo?: boolean
}): Promise<CreateUnsignedResult> {
  const { bytes, decoded } = decodeBaseTx(bytesToBase64(params.baseUnsignedTx))
  const ts = [...params.targetTicks]
  if (ts.length !== 1 && ts.length !== 3) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'targetTicks must be length 1 or 3')
  }
  assertStrictlyAscendingU32(ts, 'targetTicks')
  if (ts[0] !== decoded.tick) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `targetTicks[0] (${ts[0]}) must equal base tx header tick (${decoded.tick})`)
  }
  if (!Number.isInteger(params.liveTick) || params.liveTick < 0 || params.liveTick > MAX_U32) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'liveTick snapshot out of range')
  }
  if (!Number.isInteger(params.epoch) || params.epoch < 0 || params.epoch > 0xffff) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'epoch snapshot out of uint16 range')
  }
  const lbl = params.label
  if (lbl !== undefined && !LBL_RE.test(lbl)) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'label must be 0-48 printable ASCII chars (no newlines/Unicode)')
  }

  const b64 = bytesToBase64(bytes)
  const chk = await unsignedBundleChecksum({
    net: params.net,
    liveTick: params.liveTick,
    epoch: params.epoch,
    baseB64: b64,
    targetTicks: ts,
    label: lbl,
    demo: params.demo === true,
  })
  const bundle: UnsignedBundleV1 = {
    v: 1,
    k: 'u',
    net: params.net,
    lt: params.liveTick,
    ep: params.epoch,
    b: b64,
    ts,
    ...(lbl !== undefined ? { lbl } : {}),
    ...(params.demo === true ? { demo: true as const } : {}),
    chk,
  }
  const json = canonicalJson(bundle)
  const byteLength = utf8ToBytes(json).length
  const transport: TransportRecommendation =
    decoded.inputSize <= MAX_QR_INPUT_SIZE && byteLength <= MAX_QR_WIRE_BYTES ? 'qr-ok' : 'file-required'
  return { bundle, json, byteLength, transport }
}

export interface ParseUnsignedResult {
  bundle: UnsignedBundleV1
  baseTx: DecodedUnsignedTx
  expandedTxs: DecodedUnsignedTx[]
}

export async function parseAndVerifyUnsignedBundle(rawText: string): Promise<ParseUnsignedResult> {
  const obj = parseRawJson(rawText)
  // Sensitive-kit detection BEFORE kind dispatch (P0-3 / MAJOR-4): a pasted Heir_Recovery_Kit.json
  // must surface SENSITIVE_KIT_DETECTED, never a misleading WRONG_BUNDLE_KIND.
  if (detectSensitiveRecoveryKitJson(rawText)) {
    throw new QAirgapBundleError('SENSITIVE_KIT_DETECTED', 'pasted JSON looks like a QKeep Heir_Recovery_Kit (contains saltHex/heirSeed/wrapKeyHex/offchainClaim) — paste the unsigned-bundle QR/file instead')
  }
  if (obj['k'] === 's') throw new QAirgapBundleError('WRONG_BUNDLE_KIND', 'expected unsigned bundle (k:"u"), got signed bundle (k:"s") — scan it on your Online PC')
  if (obj['k'] !== 'u') throw new QAirgapBundleError('INVALID_STRUCTURE', `bundle k field missing or invalid: ${JSON.stringify(obj['k'])}`)
  requireKnownKeys(obj, UNSIGNED_KEYS, 'unsigned')
  requireVersion(obj)
  const net = requireNetwork(obj)
  const lt = obj['lt']
  const ep = obj['ep']
  if (typeof lt !== 'number' || !Number.isInteger(lt) || lt < 0 || lt > MAX_U32) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'lt must be a uint32 tick snapshot')
  }
  if (typeof ep !== 'number' || !Number.isInteger(ep) || ep < 0 || ep > 0xffff) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'ep must be a uint16 epoch snapshot')
  }
  if (obj['lbl'] !== undefined && (typeof obj['lbl'] !== 'string' || !LBL_RE.test(obj['lbl']))) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'lbl must be 0-48 printable ASCII chars')
  }
  if (obj['demo'] !== undefined && obj['demo'] !== true) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'demo must be true when present')
  }
  const tsRaw = obj['ts']
  if (!Array.isArray(tsRaw)) throw new QAirgapBundleError('INVALID_STRUCTURE', 'ts must be an array')
  const ts = tsRaw as unknown[]
  if (ts.length !== 1 && ts.length !== 3) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'ts must be length 1 or 3')
  }
  assertStrictlyAscendingU32(ts, 'ts')
  const tsNums = ts as number[]

  const { bytes, decoded } = decodeBaseTx(obj['b'])
  if (decoded.tick !== tsNums[0]) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `ts[0] (${tsNums[0]}) != base tx header tick (${decoded.tick})`)
  }

  const bundle: UnsignedBundleV1 = {
    v: 1,
    k: 'u',
    net,
    lt,
    ep,
    b: obj['b'] as string,
    ts: tsNums,
    ...(typeof obj['lbl'] === 'string' ? { lbl: obj['lbl'] } : {}),
    ...(obj['demo'] === true ? { demo: true as const } : {}),
    chk: typeof obj['chk'] === 'string' ? (obj['chk'] as string) : '',
  }
  // Full checksum verification inlined (K12 is async — spec's sync signature predates the
  // async sponge; every caller awaits this function). Demo flag is part of the chk preimage.
  const expected = await unsignedBundleChecksum({
    net: bundle.net,
    liveTick: bundle.lt,
    epoch: bundle.ep,
    baseB64: bundle.b,
    targetTicks: bundle.ts,
    label: bundle.lbl,
    demo: bundle.demo === true,
  })
  if (expected !== bundle.chk) {
    throw new QAirgapBundleError('CHECKSUM_MISMATCH', `bundle chk ${bundle.chk} != computed ${expected}`)
  }
  const expandedTxs = tsNums.map((t) => {
    const cloneBytes = cloneUnsignedTxWithTick(bytes, t)
    return decodeUnsignedTx(cloneBytes)
  })
  return { bundle, baseTx: decoded, expandedTxs }
}

export interface CreateSignedResult {
  bundle: SignedBundleV1
  json: string
  byteLength: number
  transport: TransportRecommendation
}

export async function createSignedBundle(params: {
  net: QAirgapNetworkCode
  baseUnsignedTx: Uint8Array
  variants: Array<{ tick: number; signature64: Uint8Array }>
  demo?: boolean
}): Promise<CreateSignedResult> {
  const { bytes, decoded } = decodeBaseTx(bytesToBase64(params.baseUnsignedTx))
  const variants = params.variants
  if (variants.length !== 1 && variants.length !== 3) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'variants must be length 1 or 3')
  }
  assertStrictlyAscendingU32(variants.map((v) => v.tick), 'variants.tick')
  if (variants[0] && (variants[0] as { tick: number }).tick !== decoded.tick) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'variants[0].tick must equal base tx header tick')
  }
  const sigs: SignedTickVariantV1[] = variants.map((v) => {
    if (v.signature64.length !== SIGNATURE_LENGTH) {
      throw new QAirgapBundleError('INVALID_STRUCTURE', `signature for tick ${v.tick} must be ${SIGNATURE_LENGTH} bytes`)
    }
    return { t: v.tick, s: bytesToBase64(v.signature64) }
  })
  const b64 = bytesToBase64(bytes)
  const chk = await signedBundleChecksum({ net: params.net, baseB64: b64, sigs, demo: params.demo === true })
  const bundle: SignedBundleV1 = {
    v: 1,
    k: 's',
    net: params.net,
    b: b64,
    sigs,
    ...(params.demo === true ? { demo: true as const } : {}),
    chk,
  }
  const json = canonicalJson(bundle)
  const byteLength = utf8ToBytes(json).length
  const transport: TransportRecommendation =
    decoded.inputSize <= MAX_QR_INPUT_SIZE && byteLength <= MAX_QR_WIRE_BYTES ? 'qr-ok' : 'file-required'
  return { bundle, json, byteLength, transport }
}

export interface ExpandedSignedTx {
  tick: number
  txId: string
  decoded: DecodedSignedTx
}

export interface ParseSignedResult {
  bundle: SignedBundleV1
  matchesActiveSession: boolean | null
  expandedSignedTxs: ExpandedSignedTx[]
}

export async function parseAndVerifySignedBundle(
  rawText: string,
  expectedBaseB64?: string,
): Promise<ParseSignedResult> {
  const obj = parseRawJson(rawText)
  // Sensitive-kit detection BEFORE kind dispatch (P0-3 / MAJOR-4)
  if (detectSensitiveRecoveryKitJson(rawText)) {
    throw new QAirgapBundleError('SENSITIVE_KIT_DETECTED', 'pasted JSON looks like a QKeep Heir_Recovery_Kit (contains saltHex/heirSeed/wrapKeyHex/offchainClaim) — paste the signed-bundle QR/file instead')
  }
  if (obj['k'] === 'u') throw new QAirgapBundleError('WRONG_BUNDLE_KIND', 'expected signed bundle (k:"s"), got unsigned bundle (k:"u") — scan it on your offline phone')
  if (obj['k'] !== 's') throw new QAirgapBundleError('INVALID_STRUCTURE', `bundle k field missing or invalid: ${JSON.stringify(obj['k'])}`)
  requireKnownKeys(obj, SIGNED_KEYS, 'signed')
  requireVersion(obj)
  const net = requireNetwork(obj)
  if (obj['demo'] !== undefined && obj['demo'] !== true) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'demo must be true when present')
  }
  const sigsRaw = obj['sigs']
  if (!Array.isArray(sigsRaw)) throw new QAirgapBundleError('INVALID_STRUCTURE', 'sigs must be an array')
  if (sigsRaw.length !== 1 && sigsRaw.length !== 3) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', 'sigs must be length 1 or 3')
  }
  for (const entry of sigsRaw) {
    if (entry === null || typeof entry !== 'object') throw new QAirgapBundleError('INVALID_STRUCTURE', 'sigs entries must be objects')
    const keys = Object.keys(entry as object)
    if (keys.length !== 2 || !keys.includes('t') || !keys.includes('s')) {
      throw new QAirgapBundleError('INVALID_STRUCTURE', 'sigs entries must have exactly {t, s}')
    }
    // MAJOR-3: enforce string type — String() coercion allowed array bypass of the checksum
    if (typeof (entry as Record<string, unknown>)['s'] !== 'string') {
      throw new QAirgapBundleError('INVALID_STRUCTURE', 'sigs[i].s must be a canonical Base64 string')
    }
  }
  const ticks = sigsRaw.map((e) => (e as { t: unknown }).t)
  assertStrictlyAscendingU32(ticks, 'sigs.t')

  const { bytes, decoded } = decodeBaseTx(obj['b'])
  const baseBytes = bytes
  // MAJOR-5: validate sigs[0].t === baseTx.tick BEFORE checksum + SchnorrQ crypto work
  if ((ticks[0] as number) !== decoded.tick) {
    throw new QAirgapBundleError('INVALID_STRUCTURE', `sigs[0].t (${ticks[0]}) must equal base tx header tick (${decoded.tick})`)
  }
  const bundle: SignedBundleV1 = {
    v: 1,
    k: 's',
    net,
    b: obj['b'] as string,
    sigs: sigsRaw.map((e) => ({ t: (e as { t: number }).t, s: (e as { s: string }).s })),
    ...(obj['demo'] === true ? { demo: true as const } : {}),
    chk: typeof obj['chk'] === 'string' ? (obj['chk'] as string) : '',
  }
  const expected = await signedBundleChecksum({ net, baseB64: bundle.b, sigs: bundle.sigs, demo: bundle.demo === true })
  if (expected !== bundle.chk) {
    throw new QAirgapBundleError('CHECKSUM_MISMATCH', `bundle chk ${bundle.chk} != computed ${expected}`)
  }

  const isDemo = obj['demo'] === true
  const expandedSignedTxs: ExpandedSignedTx[] = []
  for (const sig of bundle.sigs) {
    let sigBytes: Uint8Array
    try {
      sigBytes = base64ToBytes(sig.s)
    } catch {
      throw new QAirgapBundleError('INVALID_STRUCTURE', `signature for tick ${sig.t} is not canonical Base64`)
    }
    if (sigBytes.length !== SIGNATURE_LENGTH) {
      throw new QAirgapBundleError('INVALID_SIGNATURE', `signature for tick ${sig.t} must be ${SIGNATURE_LENGTH} bytes`)
    }
    const variantUnsigned = cloneUnsignedTxWithTick(baseBytes, sig.t)
    const signedVariant = assembleSignedTx(variantUnsigned, sigBytes)
    const { decodeSignedTx } = await import('./tx-codec.js')
    const decodedSigned = await decodeSignedTx(signedVariant)
    if (!decodedSigned.signatureValid && !isDemo) {
      throw new QAirgapBundleError('INVALID_SIGNATURE', `SchnorrQ signature invalid for tick ${sig.t}`)
    }
    const txId = await transactionId(signedVariant)
    expandedSignedTxs.push({ tick: sig.t, txId, decoded: decodedSigned })
  }
  const matchesActiveSession = expectedBaseB64 !== undefined ? bundle.b === expectedBaseB64 : null
  return { bundle, matchesActiveSession, expandedSignedTxs }
}

/** Canonical JSON: interface key order, no extra whitespace, undefined omitted. */
function canonicalJson(bundle: UnsignedBundleV1 | SignedBundleV1): string {
  return JSON.stringify(bundle)
}

export { seedFingerprintHex }