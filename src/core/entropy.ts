/**
 * QAirgap — seed generator & dice entropy (spec §2.4, §6).
 *
 * Mixing order (§6.2):
 *   1. csprng64 = 64 random bytes (or zeros in dice-only-deterministic mode)
 *   2. diceHash64 = K12("QAIRGAP-DICE-V1|" + normalizedDice + "|" + extraUserEntropy, 64)
 *      (zeros in csprng-only mode)
 *   3. mixed64[i] = csprng64[i] XOR diceHash64[i]  — independent X/Y => H_min >= max(H_min(X), H_min(Y)):
 *      a completely broken/zeroed CSPRNG still leaves the full min-entropy of physical dice.
 *   4. K12 counter stream: blockInput = "QAIRGAP-SEED55-V1|" || mixed64 || u32le(counter) (86B),
 *      block64 = K12(blockInput, 64); per byte: b < 234 => emit 'a' + (b % 26), else reject (8.59% discard,
 *      zero modulo bias — exact match to qubic-keys rejection threshold).
 */
import { identityFromPublicKey, publicKeyFromSeed } from '@qubic-labs/core'
import { REJECTION_THRESHOLD, SEED55_LENGTH } from './constants.js'
import { bytesToHex, zeroize } from './encoding.js'
import { dicePreimageBytes, k12Hash, seed55BlockInputBytes, seedFingerprintHex } from './k12.js'
import { groupSeed55 } from './qubic-keys.js'

export type DiceEntropyMode = 'hybrid-csprng-xor-dice' | 'csprng-only' | 'dice-only-deterministic'

export interface DiceQualityCheck {
  valid: boolean
  rollCount: number
  distinctFaces: number
  shannonBitsPerRoll: number
  maxRun: number
  maxPeriodMatchRatio: number
  rejectionReason: string | null
}

export interface GenerateSeedWithDiceParams {
  mode: DiceEntropyMode
  diceRolls?: string
  extraUserEntropy?: string
  getRandomValues?: (buf: Uint8Array) => Uint8Array
}

export interface GeneratedSeedResult {
  seed55: string
  groupedSeed55: string // "abcde fghij ..." (11 space-separated 5-char blocks)
  identity: string
  publicKeyHex: string
  mode: DiceEntropyMode
  diceRollCount: number
  estimatedDiceBits: number
  rejectionCount: number
  k12FingerprintHex: string // First 8 uppercase hex chars of K12("QAIRGAP-FP-V1|" || publicKey32, 4)
}

/** Strip whitespace/hyphens; only digits 1..6 survive. */
export function normalizeDiceRolls(raw: string): string {
  return raw.replace(/[\s\-]+/g, '')
}

function shannonBits(symbols: string): number {
  if (symbols.length === 0) return 0
  const freq = new Map<string, number>()
  for (const ch of symbols) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let h = 0
  for (const count of freq.values()) {
    const p = count / symbols.length
    h -= p * Math.log2(p)
  }
  return h
}

function maxConsecutiveRun(symbols: string): number {
  let best = 0
  let cur = 0
  let prev = ''
  for (const ch of symbols) {
    cur = ch === prev ? cur + 1 : 1
    prev = ch
    if (cur > best) best = cur
  }
  return best
}

/** Max over p in 1..16 of matching fraction over i = p..len-1 divided by (len - p).
 *  MAJOR-10: p extended to 16 — human-typed patterns with period >= 7 (e.g. "1234562"
 *  repeated) slip past a 1..6 window; FPR at threshold 0.60 stays < 1e-7 for 50+ fair d6 rolls. */
function maxPeriodMatchRatio(symbols: string): number {
  const len = symbols.length
  let worst = 0
  for (let p = 1; p <= 16; p++) {
    if (len <= p) continue
    let matches = 0
    for (let i = p; i < len; i++) {
      if (symbols[i] === symbols[i - p]) matches++
    }
    const ratio = matches / (len - p)
    if (ratio > worst) worst = ratio
  }
  return worst
}

/** MAJOR-10: fraction of adjacent transitions that are exactly +/-1 (ascending/descending
 *  thumb-oscillation waves like "123456654321" repeat). Fair d6 expectation = 10/36 = 27.8%;
 *  >= 70% => patterned. */
function stepDiffFraction(symbols: string): number {
  if (symbols.length < 2) return 0
  let steps = 0
  for (let i = 1; i < symbols.length; i++) {
    if (Math.abs((symbols.charCodeAt(i) - symbols.charCodeAt(i - 1))) === 1) steps++
  }
  return steps / (symbols.length - 1)
}

/**
 * Pre-K12 dice validation (defeats the K12 whitening trap, P1-6): rejects patterned /
 * low-entropy / too-short roll strings BEFORE hashing.
 */
export function validateDiceQuality(normalizedDice: string, minRolls: number): DiceQualityCheck {
  const dice = normalizedDice
  const rollCount = dice.length
  const base: DiceQualityCheck = {
    valid: false,
    rollCount,
    distinctFaces: 0,
    shannonBitsPerRoll: 0,
    maxRun: 0,
    maxPeriodMatchRatio: 0,
    rejectionReason: null,
  }
  if (rollCount === 0) return { ...base, rejectionReason: 'no dice rolls recorded' }
  for (const ch of dice) {
    if (ch < '1' || ch > '6') {
      return { ...base, rejectionReason: `invalid roll character "${ch}" — only digits 1..6 allowed` }
    }
  }
  const faces = new Set(dice)
  const distinctFaces = faces.size
  const bits = shannonBits(dice)
  const maxRun = maxConsecutiveRun(dice)
  const periodRatio = maxPeriodMatchRatio(dice)
  const filled = { ...base, distinctFaces, shannonBitsPerRoll: bits, maxRun, maxPeriodMatchRatio: periodRatio }

  if (rollCount < minRolls) {
    return { ...filled, rejectionReason: `only ${rollCount} rolls — need >= ${minRolls} (${minRolls === 50 ? '50 rolls = ~129 bits minimum' : '100 rolls = ~258 bits recommended'})` }
  }
  if (distinctFaces < 5) {
    return { ...filled, rejectionReason: `only ${distinctFaces} distinct faces — need all but at most 1 of {1..6} present (P(fair <=4 faces in 50 rolls) ~ 2.4e-8)` }
  }
  if (bits < 2.0) {
    return { ...filled, rejectionReason: `dice Shannon entropy ${bits.toFixed(3)} bits/roll < 2.00 — heavily biased or patterned entry (fair d6 = 2.585)` }
  }
  if (maxRun >= 10) {
    return { ...filled, rejectionReason: `${maxRun} consecutive identical rolls (max allowed 9) — patterned entry` }
  }
  if (periodRatio >= 0.6) {
    return { ...filled, rejectionReason: `repeating period detected (match ratio ${periodRatio.toFixed(3)} >= 0.60) — patterned entry` }
  }
  const stepFrac = stepDiffFraction(dice)
  if (stepFrac >= 0.7) {
    return { ...filled, rejectionReason: `wave pattern detected (${(stepFrac * 100).toFixed(1)}% of adjacent rolls step by exactly +/-1, fair-d6 expectation 27.8%) — patterned entry` }
  }
  return { ...filled, valid: true, rejectionReason: null }
}

export async function generateSeedWithDice(params: GenerateSeedWithDiceParams): Promise<GeneratedSeedResult> {
  const mode = params.mode
  const getRV = params.getRandomValues ?? ((buf: Uint8Array) => crypto.getRandomValues(buf))
  const minRolls = mode === 'dice-only-deterministic' ? 100 : 50

  let diceHash64: Uint8Array | null = null
  let csprng64: Uint8Array | null = null
  let mixed64: Uint8Array | null = null
  let dicePreimage: Uint8Array | null = null
  let rejectionCount = 0
  let diceRollCount = 0
  let estimatedDiceBits = 0

  try {
    // 1. CSPRNG component (MINOR-1: dice-only-deterministic never touches getRandomValues)
    csprng64 = mode === 'dice-only-deterministic' ? new Uint8Array(64) : getRV(new Uint8Array(64))
    if (csprng64.length !== 64) throw new Error('getRandomValues returned a mis-sized buffer (expected 64 bytes)')

    // 2. Dice component via K12 XOF
    if (mode === 'csprng-only') {
      diceHash64 = new Uint8Array(64)
    } else {
      const rawDice = params.diceRolls ?? ''
      const normalized = normalizeDiceRolls(rawDice)
      const quality = validateDiceQuality(normalized, minRolls)
      if (!quality.valid) {
        throw new Error(`dice quality check failed: ${quality.rejectionReason ?? 'unknown'}`)
      }
      diceRollCount = quality.rollCount
      estimatedDiceBits = quality.rollCount * Math.log2(6)
      dicePreimage = dicePreimageBytes(normalized, params.extraUserEntropy)
      diceHash64 = await k12Hash(dicePreimage, 64)
    }

    // 3. Independent XOR combine
    mixed64 = new Uint8Array(64)
    for (let i = 0; i < 64; i++) mixed64[i] = (csprng64[i] as number) ^ (diceHash64[i] as number)

    // 4. K12 counter stream + unbiased rejection sampling (< 234)
    let seed = ''
    let counter = 0
    while (seed.length < SEED55_LENGTH) {
      const blockInput = seed55BlockInputBytes(mixed64, counter)
      let block64: Uint8Array | null = null
      try {
        block64 = await k12Hash(blockInput, 64)
        for (let i = 0; i < block64.length && seed.length < SEED55_LENGTH; i++) {
          const b = block64[i] as number
          if (b < REJECTION_THRESHOLD) {
            seed += String.fromCharCode(97 + (b % 26))
          } else {
            rejectionCount++
          }
        }
      } finally {
        // MINOR-2: zeroize even if k12Hash throws mid-loop
        zeroize(blockInput)
        if (block64) zeroize(block64)
      }
      counter++
    }

    // MINOR-2: ONE privateKey derivation (identityFromSeed + publicKeyFromSeed would run it twice)
    const publicKey32 = await publicKeyFromSeed(seed)
    const identity = await identityFromPublicKey(publicKey32)
    const k12FingerprintHex = await seedFingerprintHex(publicKey32)

    return {
      seed55: seed,
      groupedSeed55: groupSeed55(seed),
      identity,
      publicKeyHex: bytesToHex(publicKey32, true),
      mode,
      diceRollCount,
      estimatedDiceBits,
      rejectionCount,
      k12FingerprintHex,
    }
  } finally {
    if (csprng64) zeroize(csprng64)
    if (mixed64) zeroize(mixed64)
    if (diceHash64) zeroize(diceHash64)
    if (dicePreimage) zeroize(dicePreimage)
  }
}