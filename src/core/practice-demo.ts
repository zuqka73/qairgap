/**
 * QAirgap — Practice Mode demo fixtures (spec §15, §12 purple banner).
 *
 * A FIXED, clearly-fake seed + demo QKP1 heartbeat bundle so users can dry-run the entire
 * Watch -> Signer -> Watch flow offline. Demo bundles carry `demo: true`; the Signer blocks
 * real signing semantics and the Watch NEVER broadcasts them.
 */
import { identityFromSeed } from '@qubic-labs/core'
import { base64ToBytes, writeU16LE, writeU32LE } from './encoding.js'
import { QKP1_INPUT_TYPE } from './constants.js'
import {
  createSignedBundle,
  createUnsignedBundle,
  parseAndVerifyUnsignedBundle,
  type CreateSignedResult,
  type CreateUnsignedResult,
} from './bundle-schema.js'
import { cloneUnsignedTxWithTick, encodeUnsignedTx, signUnsignedTxWithSeed } from './tx-codec.js'
import { groupSeed55 } from './qubic-keys.js'

/** Fixed demo seed: 'qairgap'+'demo'+'practice'+'mode'+'only' (27) + 28 x's = 55 chars. */
export const DEMO_SEED = 'qairgapdemopracticemodeonly' + 'x'.repeat(28)
if (DEMO_SEED.length !== 55) throw new Error('DEMO_SEED must be exactly 55 chars')
export const DEMO_SEED_GROUPED = groupSeed55(DEMO_SEED)

export const DEMO_LIVE_TICK = 86_000_000
export const DEMO_EPOCH = 232
export const DEMO_VAULT_NONCE = 1n
export const DEMO_DEFAULT_TARGETS: readonly [number, number, number] = [
  DEMO_LIVE_TICK + 120,
  DEMO_LIVE_TICK + 240,
  DEMO_LIVE_TICK + 360,
]

let demoIdentityCache: string | null = null

/** The demo wallet's 60-char identity (derived once, cached). */
export async function demoIdentity(): Promise<string> {
  if (demoIdentityCache === null) demoIdentityCache = await identityFromSeed(DEMO_SEED)
  return demoIdentityCache
}

/**
 * Build a valid 64-byte QKP1 HEARTBEAT payload for the demo vault.
 * Field ranges validated by tryDecodeOffchainAnchor (grace 2..52, nudge 1..12, challenge 1..12).
 */
export function buildDemoHeartbeatPayload(anchorEpochHint = DEMO_EPOCH): Uint8Array {
  const buf = new Uint8Array(64)
  // Header: magic "QKP1" u32LE, version 1, opcode 0x01 (HEARTBEAT), flags 0, reserved, epochHint u16LE
  const magic = writeU32LE(0x31504b51)
  buf.set(magic, 0)
  buf[4] = 1 // wire version
  buf[5] = 0x01 // HEARTBEAT
  buf[6] = 0x01 // flags: HAS_KIT_PASSPHRASE (demo kit is passphrase-locked, per §12.1 label map)
  // buf[7] reserved
  buf.set(writeU16LE(anchorEpochHint), 8)
  // buf[10..11] reserved
  // 12..43: beneficiary commitment (fixed non-zero demo bytes 0xAA)
  buf.fill(0xaa, 12, 44)
  // 44..47: kit check tag (fixed demo bytes 0xDE)
  buf.fill(0xde, 44, 48)
  // 48..55: vault nonce u64LE
  new DataView(buf.buffer).setBigUint64(48, DEMO_VAULT_NONCE, true)
  // 56..57 grace (4), 58..59 nudge (2), 60..61 challenge (2), 62..63 extraGrace (0 = heartbeat)
  buf.set(writeU16LE(4), 56)
  buf.set(writeU16LE(2), 58)
  buf.set(writeU16LE(2), 60)
  buf.set(writeU16LE(0), 62)
  return buf
}

/** Full demo unsigned bundle: self-transfer 0-Qu QKP1 check-in with demo:true. */
export async function buildDemoUnsignedBundle(params?: {
  net?: 'm' | 't' | 'c'
  liveTick?: number
  epoch?: number
  targetTicks?: number[]
}): Promise<CreateUnsignedResult> {
  const net = params?.net ?? 'm'
  const liveTick = params?.liveTick ?? DEMO_LIVE_TICK
  const epoch = params?.epoch ?? DEMO_EPOCH
  const identity = await demoIdentity()
  const provided = params?.targetTicks
  const targetTicks = provided && provided.length > 0 ? [...provided] : [DEMO_LIVE_TICK + 240]
  const baseTx = encodeUnsignedTx({
    sourceIdentity: identity,
    destinationIdentity: identity, // self-transfer
    amountQu: 0n,
    tick: targetTicks[0] as number,
    inputType: QKP1_INPUT_TYPE,
    inputBytes: buildDemoHeartbeatPayload(epoch),
  })
  return createUnsignedBundle({
    net,
    liveTick,
    epoch,
    baseUnsignedTx: baseTx,
    targetTicks,
    label: 'Practice Mode',
    demo: true,
  })
}

/** Full demo round-trip: unsigned -> sign with DEMO_SEED -> signed bundle (demo:true, never broadcast). */
export async function buildDemoSignedBundle(params?: {
  net?: 'm' | 't' | 'c'
  liveTick?: number
  epoch?: number
  targetTicks?: number[]
}): Promise<{ unsigned: CreateUnsignedResult; signed: CreateSignedResult }> {
  const unsigned = await buildDemoUnsignedBundle(params)
  // End-to-end parse verification (throws on any structural/checksum issue)
  await parseAndVerifyUnsignedBundle(unsigned.json)
  const rawUnsigned = base64ToBytes(unsigned.bundle.b)
  const variants: Array<{ tick: number; signature64: Uint8Array }> = []
  for (const t of unsigned.bundle.ts) {
    const variantUnsigned = cloneUnsignedTxWithTick(rawUnsigned, t)
    const signedVariant = await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: variantUnsigned })
    variants.push({ tick: t, signature64: signedVariant.signature64 })
  }
  const signed = await createSignedBundle({
    net: unsigned.bundle.net,
    baseUnsignedTx: rawUnsigned,
    variants,
    demo: true,
  })
  return { unsigned, signed }
}