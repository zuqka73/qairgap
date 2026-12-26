/**
 * QAirgap — offline weak-seed auditor (spec §2.5, §7).
 *
 * Thresholds verified by Monte Carlo (§7.1): combined true-random any_warn rate ~0.3% (qubic55)
 * and < 0.5% (hex64). Catches human-typed / repetitive / biased seeds — NOT a hidden browser
 * CSPRNG bug (provenance disclaimer always displayed).
 */
import { verifyIdentity } from '@qubic-labs/core'
import { watchlistHashHex } from './k12.js'
import { parseAndValidateSeedInput, type SeedKind } from './qubic-keys.js'

export type AuditVerdict = 'PASS' | 'WARN' | 'FAIL'

export interface WatchlistSnapshotV1 {
  schema: 'qairgap-watchlist-v1'
  label: string
  updatedAt: string
  /** Raw 60-char identities (normalized uppercase) OR 64-hex K12("QAIRGAP-WL-V1|" || identityUpperUtf8, 32). */
  format: 'identities' | 'k12-hashes'
  entries: string[]
}

export interface LoadedWatchlist {
  label: string
  updatedAt: string
  format: 'identities' | 'k12-hashes'
  lookupSet: Set<string> // Normalized: uppercase for 'identities', lowercase hex for 'k12-hashes'
}

export interface SeedAuditFinding {
  code:
    | 'LOW_SHANNON_ENTROPY'
    | 'LOW_UNIQUE_CHARS'
    | 'LONG_CHAR_RUN'
    | 'REPEATING_PERIOD'
    | 'ALPHABET_SEQUENCE'
    | 'KNOWN_TEST_OR_KEYBOARD_SEED'
    | 'SKEWED_CHAR_DISTRIBUTION'
    | 'WATCHLIST_MATCH'
  severity: 'warn' | 'fail'
  message: string
  metricValue: string
}

export interface SeedAuditReport {
  verdict: AuditVerdict
  plainLabel: 'Strong' | 'Caution' | 'Weak — Do Not Use'
  seedKind: SeedKind
  derivedIdentity: string
  shannonEntropyBitsPerChar: number
  uniqueCharCount: number
  maxConsecutiveRun: number
  maxCharFrequency: number
  chiSquaredStat: number
  findings: SeedAuditFinding[]
  watchlistChecked: string | null
  provenanceDisclaimer: string
}

const PROVENANCE_DISCLAIMER =
  'This randomness check catches human-typed, repetitive, or biased seeds — NOT a hidden browser bug like Oct 2026\'s Math.random(). If this wallet was created on Safari/iPhone/iPad before Oct 18, 2026, move to a fresh QAirgap dice seed and check your public address (never your seed!) at https://weak-seed-reclaim.qubic.org (deadline May 1, 2027).'

const QUBIC55_ALPHABET = 'abcdefghijklmnopqrstuvwxyz'
const HEX64_ALPHABET = '0123456789abcdef'
const QWERTY_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']

const KNOWN_DEV_SEEDS_QUBIC55: readonly string[] = [
  'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc', // QKeep test seed
  'qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx', // QKeep devnet seed
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i).repeat(55)), // 'a'*55 .. 'z'*55
]
const KNOWN_DEV_SEEDS_HEX64: readonly string[] = Array.from(
  { length: 16 },
  (_, i) => i.toString(16).repeat(64), // '0'*64 .. 'f'*64
)

/** All forward+reversed contiguous substrings of the QWERTY rows, length >= 8 — EXCEPT short
 *  rows like 'zxcvbnm' (7 chars) which are included whole (MAJOR-7; FPR ~1.2e-8 preserved). */
const QWERTY_WALKS: readonly string[] = (() => {
  const walks: string[] = []
  for (const row of QWERTY_ROWS) {
    const reversed = row.split('').reverse().join('')
    for (const source of [row, reversed]) {
      const minLen = Math.min(8, source.length)
      for (let len = minLen; len <= source.length; len++) {
        for (let start = 0; start + len <= source.length; start++) {
          walks.push(source.slice(start, start + len))
        }
      }
    }
  }
  return [...new Set(walks)]
})()

export function parseWatchlistSnapshot(rawJson: string): LoadedWatchlist {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('watchlist JSON failed to parse')
  }
  if (parsed === null || typeof parsed !== 'object') throw new Error('watchlist snapshot must be a JSON object')
  const obj = parsed as Record<string, unknown>
  if (obj['schema'] !== 'qairgap-watchlist-v1') {
    throw new Error(`unsupported watchlist schema ${JSON.stringify(obj['schema'])}`)
  }
  if (typeof obj['label'] !== 'string' || obj['label'].length === 0) throw new Error('watchlist label required')
  if (typeof obj['updatedAt'] !== 'string') throw new Error('watchlist updatedAt required')
  const format = obj['format']
  if (format !== 'identities' && format !== 'k12-hashes') {
    throw new Error(`watchlist format must be 'identities' or 'k12-hashes', got ${JSON.stringify(format)}`)
  }
  if (!Array.isArray(obj['entries'])) throw new Error('watchlist entries must be an array')
  const lookupSet = new Set<string>()
  for (const entry of obj['entries'] as unknown[]) {
    if (typeof entry !== 'string') throw new Error('watchlist entries must be strings')
    if (format === 'identities') {
      const normalized = entry.trim().toUpperCase()
      if (!verifyIdentity(normalized)) throw new Error(`watchlist entry not a valid 60-char identity: ${entry.slice(0, 16)}...`)
      lookupSet.add(normalized)
    } else {
      const normalized = entry.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(normalized)) throw new Error(`watchlist entry not a 64-hex K12 hash: ${entry.slice(0, 16)}...`)
      lookupSet.add(normalized)
    }
  }
  return { label: obj['label'] as string, updatedAt: obj['updatedAt'] as string, format, lookupSet }
}

/**
 * Watchlist membership check. NOTE: async (Promise) — the spec's sync signature predates
 * the async K12 sponge; 'k12-hashes' format requires hashing the candidate identity.
 */
export async function checkIdentityAgainstWatchlist(
  identity: string,
  watchlist: LoadedWatchlist,
): Promise<boolean> {
  if (watchlist.format === 'identities') {
    return watchlist.lookupSet.has(identity.trim().toUpperCase())
  }
  const hash = await watchlistHashHex(identity.trim().toUpperCase())
  return watchlist.lookupSet.has(hash)
}

function shannonBitsPerChar(seed: string): number {
  const freq = new Map<string, number>()
  for (const ch of seed) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let h = 0
  for (const count of freq.values()) {
    const p = count / seed.length
    h -= p * Math.log2(p)
  }
  return h
}

function maxConsecutiveRun(seed: string): number {
  let best = 0
  let cur = 0
  let prev = ''
  for (const ch of seed) {
    cur = ch === prev ? cur + 1 : 1
    prev = ch
    if (cur > best) best = cur
  }
  return best
}

function maxCharFrequency(seed: string): number {
  const freq = new Map<string, number>()
  for (const ch of seed) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let max = 0
  for (const count of freq.values()) if (count > max) max = count
  return max
}

function chiSquared(seed: string, alphabet: string): number {
  const freq = new Map<string, number>()
  for (const ch of seed) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  const expected = seed.length / alphabet.length
  let chi2 = 0
  for (const ch of alphabet) {
    const observed = freq.get(ch) ?? 0
    chi2 += ((observed - expected) ** 2) / expected
  }
  return chi2
}

/** Max over p in 1..11 of count(s[i]===s[i-p], i=p..len-1) / (len-p). */
function repeatingPeriodRatio(seed: string): number {
  const len = seed.length
  let worst = 0
  for (let p = 1; p <= 11; p++) {
    if (len <= p) continue
    let matches = 0
    for (let i = p; i < len; i++) {
      if (seed[i] === seed[i - p]) matches++
    }
    const ratio = matches / (len - p)
    if (ratio > worst) worst = ratio
  }
  return worst
}

/** Longest contiguous +1/-1 run in alphabet order (a..z or 0..9a..f).
 *  MAJOR-6: direction-aware — zig-zags like 'ababab' or 'efgfe' reset the run on every
 *  direction change (previously counted, inflating true-random FPR 16-32x). */
function longestAlphabetSequence(seed: string, alphabet: string): number {
  const order = new Map<string, number>()
  for (let i = 0; i < alphabet.length; i++) order.set(alphabet[i] as string, i)
  let best = seed.length > 0 ? 1 : 0
  let cur = 1
  let prevDir = 0
  for (let i = 1; i < seed.length; i++) {
    const prevIdx = order.get(seed[i - 1] as string)
    const idx = order.get(seed[i] as string)
    if (prevIdx === undefined || idx === undefined) {
      cur = 1
      prevDir = 0
      continue
    }
    const diff = idx - prevIdx
    if (diff === 1 || diff === -1) {
      if (diff !== prevDir) {
        cur = 2 // direction change (or run start) => new run of 2
        prevDir = diff
      } else {
        cur++
      }
    } else {
      cur = 1
      prevDir = 0
    }
    if (cur > best) best = cur
  }
  return best
}

function containsKnownKeyboardWalk(seed: string): boolean {
  const lower = seed.toLowerCase()
  for (const walk of QWERTY_WALKS) {
    if (lower.includes(walk)) return true
  }
  return false
}

export async function auditSeedOffline(params: {
  seedInput: string
  watchlist?: LoadedWatchlist | null
}): Promise<SeedAuditReport> {
  const parsed = parseAndValidateSeedInput(params.seedInput)
  const seed = parsed.normalized
  const kind = parsed.kind
  const alphabet = kind === 'qubic55' ? QUBIC55_ALPHABET : HEX64_ALPHABET

  // hex64 = raw hex key (not a Qubic seed): identity derivation only applies to qubic55
  const derivedIdentity = kind === 'qubic55' ? await (await import('@qubic-labs/core')).identityFromSeed(seed) : ''

  const shannon = shannonBitsPerChar(seed)
  const uniqueChars = new Set(seed).size
  const maxRun = maxConsecutiveRun(seed)
  const maxFreq = maxCharFrequency(seed)
  const chi2 = chiSquared(seed, alphabet)
  const periodRatio = repeatingPeriodRatio(seed)
  const alphaSeq = longestAlphabetSequence(seed, alphabet)

  const findings: SeedAuditFinding[] = []
  const add = (code: SeedAuditFinding['code'], severity: 'warn' | 'fail', message: string, metricValue: string) =>
    findings.push({ code, severity, message, metricValue })

  // Threshold table (§7.1), per seed kind
  if (kind === 'qubic55') {
    if (shannon < 3.5) add('LOW_SHANNON_ENTROPY', 'fail', `Shannon entropy ${shannon.toFixed(2)} bits/char < 3.50 — too repetitive for a 26-letter alphabet`, shannon.toFixed(3))
    else if (shannon < 3.9) add('LOW_SHANNON_ENTROPY', 'warn', `Shannon entropy ${shannon.toFixed(2)} bits/char < 3.90 — borderline for true-random qubic55`, shannon.toFixed(3))

    if (uniqueChars < 14) add('LOW_UNIQUE_CHARS', 'fail', `only ${uniqueChars} distinct characters (need >= 14)`, String(uniqueChars))
    else if (uniqueChars <= 16) add('LOW_UNIQUE_CHARS', 'warn', `only ${uniqueChars} distinct characters (true-random qubic55 typically >= 17)`, String(uniqueChars))

    if (maxRun >= 5) add('LONG_CHAR_RUN', 'fail', `${maxRun} consecutive identical characters (max 4)`, String(maxRun))
    else if (maxRun === 4) add('LONG_CHAR_RUN', 'warn', `4 consecutive identical characters`, String(maxRun))

    if (periodRatio >= 0.6) add('REPEATING_PERIOD', 'fail', `repeating period detected (match ratio ${periodRatio.toFixed(3)} >= 0.60)`, periodRatio.toFixed(4))
    else if (periodRatio >= 0.45) add('REPEATING_PERIOD', 'warn', `partial repeating period (match ratio ${periodRatio.toFixed(3)} >= 0.45)`, periodRatio.toFixed(4))

    if (alphaSeq >= 6) add('ALPHABET_SEQUENCE', 'fail', `${alphaSeq}-character contiguous alphabet sequence (max 5) — keyboard-walk pattern`, String(alphaSeq))
    else if (alphaSeq === 5) add('ALPHABET_SEQUENCE', 'warn', `5-character contiguous alphabet sequence`, String(alphaSeq))

    const known = KNOWN_DEV_SEEDS_QUBIC55.includes(seed)
    const keyboard = containsKnownKeyboardWalk(seed)
    if (known || keyboard) {
      add('KNOWN_TEST_OR_KEYBOARD_SEED', 'fail', known ? 'exact match against a built-in known dev/test seed' : 'contains a >= 8-char contiguous QWERTY row walk', known ? 'known-seed' : 'keyboard-walk')
    }

    if (maxFreq >= 12) add('SKEWED_CHAR_DISTRIBUTION', 'fail', `one character appears ${maxFreq} times (max 11)`, String(maxFreq))
    else if (maxFreq >= 10 || chi2 > 52.62) add('SKEWED_CHAR_DISTRIBUTION', 'warn', `skewed distribution (maxFreq ${maxFreq} >= 10 or chi2 ${chi2.toFixed(1)} > 52.62)`, `maxFreq=${maxFreq}, chi2=${chi2.toFixed(2)}`)
  } else {
    if (shannon < 3.0) add('LOW_SHANNON_ENTROPY', 'fail', `Shannon entropy ${shannon.toFixed(2)} bits/char < 3.00 — too repetitive for a 16-symbol alphabet`, shannon.toFixed(3))
    else if (shannon < 3.4) add('LOW_SHANNON_ENTROPY', 'warn', `Shannon entropy ${shannon.toFixed(2)} bits/char < 3.40 — borderline for true-random hex64`, shannon.toFixed(3))

    if (uniqueChars < 10) add('LOW_UNIQUE_CHARS', 'fail', `only ${uniqueChars} distinct characters (need >= 10)`, String(uniqueChars))
    else if (uniqueChars <= 12) add('LOW_UNIQUE_CHARS', 'warn', `only ${uniqueChars} distinct characters (true-random hex64 typically >= 13)`, String(uniqueChars))

    if (maxRun >= 6) add('LONG_CHAR_RUN', 'fail', `${maxRun} consecutive identical characters (max 5)`, String(maxRun))
    else if (maxRun === 5) add('LONG_CHAR_RUN', 'warn', `5 consecutive identical characters`, String(maxRun))

    if (periodRatio >= 0.6) add('REPEATING_PERIOD', 'fail', `repeating period detected (match ratio ${periodRatio.toFixed(3)} >= 0.60)`, periodRatio.toFixed(4))
    else if (periodRatio >= 0.45) add('REPEATING_PERIOD', 'warn', `partial repeating period (match ratio ${periodRatio.toFixed(3)} >= 0.45)`, periodRatio.toFixed(4))

    if (alphaSeq >= 7) add('ALPHABET_SEQUENCE', 'fail', `${alphaSeq}-character contiguous alphabet sequence (max 6) — walk pattern`, String(alphaSeq))
    else if (alphaSeq === 6) add('ALPHABET_SEQUENCE', 'warn', `6-character contiguous alphabet sequence`, String(alphaSeq))

    const known = KNOWN_DEV_SEEDS_HEX64.includes(seed.toLowerCase())
    if (known) {
      add('KNOWN_TEST_OR_KEYBOARD_SEED', 'fail', 'exact match against a built-in constant hex seed', 'known-seed')
    }

    if (maxFreq >= 16) add('SKEWED_CHAR_DISTRIBUTION', 'fail', `one character appears ${maxFreq} times (max 15)`, String(maxFreq))
    else if (maxFreq >= 12 || chi2 > 37.7) add('SKEWED_CHAR_DISTRIBUTION', 'warn', `skewed distribution (maxFreq ${maxFreq} >= 12 or chi2 ${chi2.toFixed(1)} > 37.70)`, `maxFreq=${maxFreq}, chi2=${chi2.toFixed(2)}`)
  }

  let watchlistChecked: string | null = null
  // MAJOR-8: hex64 raw keys have no Qubic identity — don't hash "" and falsely claim a check
  if (params.watchlist && derivedIdentity.length > 0) {
    watchlistChecked = params.watchlist.label
    const hit = await checkIdentityAgainstWatchlist(derivedIdentity, params.watchlist)
    if (hit) {
      add('WATCHLIST_MATCH', 'fail', `derived identity matches watchlist "${params.watchlist.label}" — known-weak or monitored seed`, derivedIdentity.slice(0, 12) + '...')
    }
  }

  const hasFail = findings.some((f) => f.severity === 'fail')
  const hasWarn = findings.some((f) => f.severity === 'warn')
  const verdict: AuditVerdict = hasFail ? 'FAIL' : hasWarn ? 'WARN' : 'PASS'
  const plainLabel: SeedAuditReport['plainLabel'] = verdict === 'FAIL' ? 'Weak — Do Not Use' : verdict === 'WARN' ? 'Caution' : 'Strong'

  return {
    verdict,
    plainLabel,
    seedKind: kind,
    derivedIdentity,
    shannonEntropyBitsPerChar: shannon,
    uniqueCharCount: uniqueChars,
    maxConsecutiveRun: maxRun,
    maxCharFrequency: maxFreq,
    chiSquaredStat: chi2,
    findings,
    watchlistChecked,
    provenanceDisclaimer: PROVENANCE_DISCLAIMER,
  }
}