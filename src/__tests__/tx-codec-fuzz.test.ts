/**
 * QAirgap suite 2 (spec §11.2): 10,000-combo deterministic PRNG fuzzing of the tx codec.
 * Asserts lossless round-trip, clone-mutates-only-72..75, and rejection of
 * tick=0, inputSize=881, NULL_ID, negative amount.
 */
import { describe, expect, it } from 'vitest'
import { MAX_I64 } from '@qubic-labs/core'
import {
  cloneUnsignedTxWithTick,
  decodeUnsignedTx,
  encodeUnsignedTx,
} from '../core/tx-codec'
import { deriveIdentity } from '../core/qubic-keys'
import { bytesEqual } from '../core/encoding'

/** Deterministic PRNG (mulberry32) — fixed seed, reproducible across runs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('tx-codec fuzz (10,000 combos, deterministic PRNG)', () => {
  let sourceIdentity = ''
  let destIdentity = ''

  // Derive two valid identities once (sync via core's sync path not available — use await in beforeAll)
  it('derives fuzz identities', async () => {
    sourceIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
    destIdentity = await deriveIdentity('qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', 'qubic55')
    expect(sourceIdentity).toHaveLength(60)
    expect(destIdentity).toHaveLength(60)
  })

  it('round-trips 10,000 random combos losslessly', async () => {
    // Ensure identities derived (test order guarantee within file)
    if (!sourceIdentity) {
      sourceIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
      destIdentity = await deriveIdentity('qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', 'qubic55')
    }
    const rand = mulberry32(20261225)
    for (let i = 0; i < 10_000; i++) {
      const amountQu = BigInt(Math.floor(rand() * Number.MAX_SAFE_INTEGER)) // 0..~2^53 (subset of i64)
      const tick = 1 + Math.floor(rand() * 0xffffffff)
      const inputType = Math.floor(rand() * 65536)
      const inputSize = Math.floor(rand() * 881) // 0..880
      const inputBytes = new Uint8Array(inputSize)
      for (let j = 0; j < inputSize; j++) inputBytes[j] = Math.floor(rand() * 256)

      const raw = encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu, tick, inputType, inputBytes })
      expect(raw.length).toBe(80 + inputSize)

      const decoded = decodeUnsignedTx(raw)
      expect(decoded.amountQu).toBe(amountQu)
      expect(decoded.tick).toBe(tick)
      expect(decoded.inputType).toBe(inputType)
      expect(decoded.inputSize).toBe(inputSize)
      expect(decoded.sourceIdentity).toBe(sourceIdentity)
      expect(decoded.destinationIdentity).toBe(destIdentity)
      expect(bytesEqual(decoded.inputBytes, inputBytes)).toBe(true)
      expect(bytesEqual(decoded.rawUnsignedBytes, raw)).toBe(true)
    }
  })

  it('exercises the full i64 amount range and uint32 tick edges', async () => {
    if (!sourceIdentity) {
      sourceIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
      destIdentity = await deriveIdentity('qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', 'qubic55')
    }
    const edges: bigint[] = [0n, 1n, 880n, MAX_I64, MAX_I64 - 1n, 123456789n]
    for (const amountQu of edges) {
      const raw = encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu, tick: 1, inputType: 0 })
      expect(decodeUnsignedTx(raw).amountQu).toBe(amountQu)
    }
    const tickEdges = [1, 2, 0x7fffffff, 0xfffffffe, 0xffffffff]
    for (const tick of tickEdges) {
      const raw = encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 0n, tick, inputType: 0 })
      expect(decodeUnsignedTx(raw).tick).toBe(tick)
    }
  })

  it('cloneUnsignedTxWithTick mutates ONLY bytes 72..75', async () => {
    if (!sourceIdentity) {
      sourceIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
      destIdentity = await deriveIdentity('qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', 'qubic55')
    }
    const raw = encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 42n, tick: 1000, inputType: 20811, inputBytes: new Uint8Array(64).fill(7) })
    const original = raw.slice()
    const newTick = 5000
    const clone = cloneUnsignedTxWithTick(raw, newTick)
    expect(clone.length).toBe(raw.length)
    for (let i = 0; i < raw.length; i++) {
      if (i >= 72 && i <= 75) continue
      expect(clone[i]).toBe(original[i])
    }
    expect(decodeUnsignedTx(clone).tick).toBe(newTick)
    expect(decodeUnsignedTx(clone).amountQu).toBe(42n)
  })

  it('rejects tick=0, inputSize=881, NULL_ID, negative amount', async () => {
    if (!sourceIdentity) {
      sourceIdentity = await deriveIdentity('abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', 'qubic55')
      destIdentity = await deriveIdentity('qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', 'qubic55')
    }
    expect(() => encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 0n, tick: 0, inputType: 0 })).toThrow()
    expect(() => encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 0n, tick: 0x100000000, inputType: 0 })).toThrow()
    expect(() => encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: -1n, tick: 100, inputType: 0 })).toThrow()
    expect(() => encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: MAX_I64 + 1n, tick: 100, inputType: 0 })).toThrow()
    expect(() => encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 0n, tick: 100, inputType: 0, inputBytes: new Uint8Array(881) })).toThrow()

    // Raw-byte level rejections
    const valid = encodeUnsignedTx({ sourceIdentity, destinationIdentity: destIdentity, amountQu: 5n, tick: 100, inputType: 0 })
    const nullDest = valid.slice()
    nullDest.fill(0, 32, 64)
    expect(() => decodeUnsignedTx(nullDest)).toThrow(/NULL destination/)
    const nullSrc = valid.slice()
    nullSrc.fill(0, 0, 32)
    expect(() => decodeUnsignedTx(nullSrc)).toThrow(/NULL source/)
    const negAmount = valid.slice()
    new DataView(negAmount.buffer, negAmount.byteOffset + 64, 8).setBigInt64(0, -1n, true)
    expect(() => decodeUnsignedTx(negAmount)).toThrow(/amount/)
    const badLen = new Uint8Array(valid.length + 1) // 81B with header claiming inputSize 0
    badLen.set(valid)
    expect(() => decodeUnsignedTx(badLen)).toThrow(/inputSize/)
  })
})