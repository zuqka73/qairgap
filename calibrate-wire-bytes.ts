// Calibration: build all 8 §8.2 scenarios, print actual wire byte counts vs table.
import {
  buildDemoHeartbeatPayload,
  buildDemoUnsignedBundle,
  DEMO_EPOCH,
  DEMO_LIVE_TICK,
  DEMO_SEED,
  demoIdentity,
} from './src/core/practice-demo'
import { encodeUnsignedTx, signUnsignedTxWithSeed, cloneUnsignedTxWithTick } from './src/core/tx-codec'
import { createSignedBundle, createUnsignedBundle } from './src/core/bundle-schema'
import { bytesToBase64 } from './src/core/encoding'
import { identityFromSeed } from '@qubic-labs/core'

const TABLE: Record<string, number> = {
  'unsigned-std-1tick': 196,
  'unsigned-std-3tick': 214,
  'unsigned-qkp1-1tick': 280,
  'unsigned-qkp1-3tick': 298,
  'signed-std-1tick': 276,
  'signed-std-3tick': 496,
  'signed-qkp1-1tick': 360,
  'signed-qkp1-3tick': 580,
}

async function main() {
  const identity = await demoIdentity()
  const t1 = DEMO_LIVE_TICK + 240
  const t3First = DEMO_LIVE_TICK + 120
  const t3 = [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360]

  // Base tx must carry the FIRST target tick (ts[0] === baseTx.tick); higher slots are clones
  const stdTx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: t1, inputType: 0 })
  const stdTx3 = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: t3First, inputType: 0 })
  const qkp1Tx = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: t1, inputType: 20811, inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH) })
  const qkp1Tx3 = encodeUnsignedTx({ sourceIdentity: identity, destinationIdentity: identity, amountQu: 0n, tick: t3First, inputType: 20811, inputBytes: buildDemoHeartbeatPayload(DEMO_EPOCH) })

  const uStd1 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx, targetTicks: [t1] })
  const uStd3 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: stdTx3, targetTicks: t3 })
  const uQkp1 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: qkp1Tx, targetTicks: [t1] })
  const uQkp3 = await createUnsignedBundle({ net: 'm', liveTick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, baseUnsignedTx: qkp1Tx3, targetTicks: t3 })

  async function signAll(unsignedJson: string, baseB64: string): Promise<{ sigs: Array<{ tick: number; signature64: Uint8Array }> }> {
    const raw = (await import('./src/core/encoding')).base64ToBytes(baseB64)
    void unsignedJson
    const ticks = JSON.parse(unsignedJson).ts as number[]
    const sigs = []
    for (const t of ticks) {
      const variant = cloneUnsignedTxWithTick(raw, t)
      const signed = await signUnsignedTxWithSeed({ seedInput: DEMO_SEED, rawUnsignedBytes: variant })
      sigs.push({ tick: t, signature64: signed.signature64 })
    }
    return { sigs }
  }

  const sStd1 = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx, variants: (await signAll(uStd1.json, uStd1.bundle.b)).sigs })
  const sStd3 = await createSignedBundle({ net: 'm', baseUnsignedTx: stdTx3, variants: (await signAll(uStd3.json, uStd3.bundle.b)).sigs })
  const sQkp1 = await createSignedBundle({ net: 'm', baseUnsignedTx: qkp1Tx, variants: (await signAll(uQkp1.json, uQkp1.bundle.b)).sigs })
  const sQkp3 = await createSignedBundle({ net: 'm', baseUnsignedTx: qkp1Tx3, variants: (await signAll(uQkp3.json, uQkp3.bundle.b)).sigs })

  const actual: Record<string, number> = {
    'unsigned-std-1tick': uStd1.byteLength,
    'unsigned-std-3tick': uStd3.byteLength,
    'unsigned-qkp1-1tick': uQkp1.byteLength,
    'unsigned-qkp1-3tick': uQkp3.byteLength,
    'signed-std-1tick': sStd1.byteLength,
    'signed-std-3tick': sStd3.byteLength,
    'signed-qkp1-1tick': sQkp1.byteLength,
    'signed-qkp1-3tick': sQkp3.byteLength,
  }
  console.log('scenario | table | actual | delta')
  for (const k of Object.keys(TABLE)) {
    console.log(`${k} | ${TABLE[k]} | ${actual[k]} | ${(actual[k] as number) - (TABLE[k] as number)}`)
  }
  console.log('\nsample unsigned-std-1tick JSON:')
  console.log(uStd1.json)
  console.log('\nsample signed-qkp1-3tick JSON (first 300):')
  console.log(sQkp3.json.slice(0, 300))
  void bytesToBase64
  void identityFromSeed
}

main().catch((e) => { console.error(e); process.exit(1) })