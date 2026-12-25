/**
 * QAirgap suite 4 (spec §11.4): dice entropy — 5,000-seed uniformity (chi2 < 44.31),
 * zero-modulo-bias rejection band, broken-CSPRNG survival, determinism, patterned-dice rejection.
 * All dice strings are PRNG-generated (deterministic seeds) — no hand-counted literals.
 */
import { describe, expect, it } from 'vitest'
import {
  generateSeedWithDice,
  normalizeDiceRolls,
  validateDiceQuality,
} from '../core/entropy'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function prngDice(seed: number, rolls: number): string {
  const rand = mulberry32(seed)
  let out = ''
  for (let i = 0; i < rolls; i++) out += String(1 + Math.floor(rand() * 6))
  return out
}

describe('dice quality validation (§6.1)', () => {
  it('normalizeDiceRolls strips whitespace and hyphens', () => {
    expect(normalizeDiceRolls('12 34-56 78')).toBe('12345678')
    expect(normalizeDiceRolls('1 2\n3\t4')).toBe('1234')
  })

  it('accepts fair PRNG dice (100 rolls, deterministic)', () => {
    const dice = prngDice(42, 100)
    expect(dice.length).toBe(100)
    const check = validateDiceQuality(dice, 50)
    expect(check.valid).toBe(true)
    expect(check.rollCount).toBe(100)
    expect(check.distinctFaces).toBeGreaterThanOrEqual(5)
    expect(check.shannonBitsPerRoll).toBeGreaterThanOrEqual(2.0)
    expect(check.maxRun).toBeLessThan(10)
    expect(check.maxPeriodMatchRatio).toBeLessThan(0.6)
  })

  it('rejects all-same-face run (distinct-faces gate fires first)', () => {
    const check = validateDiceQuality('1'.repeat(100), 50)
    expect(check.valid).toBe(false)
    expect(check.rejectionReason).toMatch(/distinct faces/)
  })

  it('rejects a >=10 identical run inside otherwise-fair dice', () => {
    // 15x '123456' (fair) + 10x '1' tail -> run gate fires (entropy still >= 2.0, faces = 6)
    const dice = '123456'.repeat(15) + '1'.repeat(10)
    expect(dice.length).toBe(100)
    const check = validateDiceQuality(dice, 50)
    expect(check.valid).toBe(false)
    expect(check.maxRun).toBeGreaterThanOrEqual(10)
    expect(check.rejectionReason).toMatch(/consecutive identical/)
  })

  it('rejects repeating 123456 period', () => {
    const check = validateDiceQuality('123456'.repeat(17), 50)
    expect(check.valid).toBe(false)
    expect(check.rejectionReason).toMatch(/repeating period/)
  })

  it('rejects fewer than 5 distinct faces', () => {
    const check = validateDiceQuality('1234'.repeat(25), 50)
    expect(check.valid).toBe(false)
    expect(check.rejectionReason).toMatch(/distinct faces/)
  })

  it('rejects too few rolls (49 hybrid / 99 dice-only)', () => {
    const dice49 = prngDice(7, 49)
    const c49 = validateDiceQuality(dice49, 50)
    expect(c49.valid).toBe(false)
    expect(c49.rejectionReason).toMatch(/rolls/)
    const dice99 = prngDice(8, 99)
    const c99 = validateDiceQuality(dice99, 100)
    expect(c99.valid).toBe(false)
    expect(c99.rejectionReason).toMatch(/rolls/)
  })

  it('rejects invalid characters', () => {
    const check = validateDiceQuality('1234567890', 5)
    expect(check.valid).toBe(false)
    expect(check.rejectionReason).toMatch(/invalid roll character/)
  })
})

describe('generateSeedWithDice (§6.2)', () => {
  it('dice-only-deterministic mode is repeatable', async () => {
    const dice = prngDice(101, 100)
    const a = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: dice })
    const b = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: dice })
    expect(a.seed55).toBe(b.seed55)
    expect(a.identity).toBe(b.identity)
    expect(a.groupedSeed55.split(' ')).toHaveLength(11)
    expect(a.seed55).toMatch(/^[a-z]{55}$/)
    expect(a.k12FingerprintHex).toMatch(/^[0-9A-F]{8}$/)
    expect(a.diceRollCount).toBe(100)
    expect(a.estimatedDiceBits).toBeCloseTo(100 * Math.log2(6), 6)
  })

  it('different dice produce different seeds', async () => {
    const a = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: prngDice(201, 100) })
    const b = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: prngDice(202, 100) })
    expect(a.seed55).not.toBe(b.seed55)
  })

  it('broken all-zero CSPRNG survives: seed still derives fully from dice entropy', async () => {
    const zeroRV = (buf: Uint8Array) => buf.fill(0)
    const dice = prngDice(301, 100)
    const a = await generateSeedWithDice({ mode: 'hybrid-csprng-xor-dice', diceRolls: dice, getRandomValues: zeroRV })
    const b = await generateSeedWithDice({ mode: 'hybrid-csprng-xor-dice', diceRolls: dice, getRandomValues: zeroRV })
    expect(a.seed55).toBe(b.seed55) // deterministic given identical dice + zeroed CSPRNG
    expect(a.seed55).toMatch(/^[a-z]{55}$/)
    // Different dice still diverge even with a fully broken CSPRNG
    const c = await generateSeedWithDice({ mode: 'hybrid-csprng-xor-dice', diceRolls: prngDice(302, 100), getRandomValues: zeroRV })
    expect(c.seed55).not.toBe(a.seed55)
  })

  it('csprng-only mode ignores dice entirely', async () => {
    const rand = mulberry32(7)
    const rv = (buf: Uint8Array) => {
      for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(rand() * 256)
      return buf
    }
    const a = await generateSeedWithDice({ mode: 'csprng-only', getRandomValues: rv })
    const b = await generateSeedWithDice({ mode: 'csprng-only', getRandomValues: rv })
    expect(a.seed55).not.toBe(b.seed55)
    expect(a.seed55).toMatch(/^[a-z]{55}$/)
    // Garbage dice string does not throw in csprng-only mode
    const c = await generateSeedWithDice({ mode: 'csprng-only', diceRolls: 'not-dice-at-all!!!', getRandomValues: rv })
    expect(c.seed55).toMatch(/^[a-z]{55}$/)
  })

  it('hybrid mode rejects patterned dice before hashing', async () => {
    await expect(
      generateSeedWithDice({ mode: 'hybrid-csprng-xor-dice', diceRolls: '1'.repeat(100) }),
    ).rejects.toThrow(/dice quality check failed/)
  })
}, 60_000)

describe('5,000-seed uniformity (§11.4: chi2 < 44.31, zero modulo bias)', () => {
  it('char distribution across 275,000 generated chars is uniform; rejection rate ~8.6%', async () => {
    const N = 5_000
    const freq = new Array(26).fill(0)
    let totalRejected = 0
    let totalAccepted = 0
    for (let i = 0; i < N; i++) {
      const dice = prngDice(1000 + i, 100)
      const result = await generateSeedWithDice({ mode: 'dice-only-deterministic', diceRolls: dice })
      for (const ch of result.seed55) {
        const idx = ch.charCodeAt(0) - 97
        expect(idx).toBeGreaterThanOrEqual(0)
        expect(idx).toBeLessThan(26)
        freq[idx]++
      }
      totalRejected += result.rejectionCount
      totalAccepted += result.seed55.length
    }
    const expected = (N * 55) / 26
    let chi2 = 0
    for (const observed of freq) chi2 += ((observed - expected) ** 2) / expected
    expect(chi2).toBeLessThan(44.31) // df=25, p=0.01 critical value

    // Unbiased rejection sampling: expected discard = 22/256 = 8.59%
    const rejectionRate = totalRejected / (totalRejected + totalAccepted)
    expect(rejectionRate).toBeGreaterThan(0.06)
    expect(rejectionRate).toBeLessThan(0.11)
  }, 300_000)
})