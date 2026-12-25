/**
 * QAirgap suite 5 (spec §11.5): offline weak-seed auditor — exact FAILs on dev seeds /
 * QWERTY walks / repeating periods / watchlist hits, plus non-flaky random corpus tests
 * (fixed-seed PRNG => deterministic: qubic55 0% FAIL + warnRate < 0.02; hex64 failRate < 0.002).
 */
import { describe, expect, it } from 'vitest'
import {
  auditSeedOffline,
  checkIdentityAgainstWatchlist,
  parseWatchlistSnapshot,
  type LoadedWatchlist,
} from '../core/seed-auditor'
import { watchlistHashHex } from '../core/k12'
import { DEMO_SEED, demoIdentity } from '../core/practice-demo'
import { identityFromSeed } from '@qubic-labs/core'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomQubic55(rand: () => number): string {
  let out = ''
  for (let i = 0; i < 55; i++) out += String.fromCharCode(97 + Math.floor(rand() * 26))
  return out
}

function randomHex64(rand: () => number): string {
  let out = ''
  for (let i = 0; i < 64; i++) out += '0123456789abcdef'[Math.floor(rand() * 16)] as string
  return out
}

describe('exact FAIL cases (§7.1 enumerated)', () => {
  it('FAILs QKeep test + devnet seeds', async () => {
    const r1 = await auditSeedOffline({ seedInput: 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc' })
    expect(r1.verdict).toBe('FAIL')
    expect(r1.findings.some((f) => f.code === 'KNOWN_TEST_OR_KEYBOARD_SEED')).toBe(true)
    const r2 = await auditSeedOffline({ seedInput: 'qkeepdevseeddonotuseonmainnetxxxxxxxxxxxxxxxxxxxxxxxxxx' })
    expect(r2.verdict).toBe('FAIL')
  })

  it('FAILs constant seeds a*55..z*55 and hex 0*64..f*64', async () => {
    for (const c of ['a', 'm', 'z']) {
      const r = await auditSeedOffline({ seedInput: c.repeat(55) })
      expect(r.verdict).toBe('FAIL')
    }
    for (const c of ['0', 'a', 'f']) {
      const r = await auditSeedOffline({ seedInput: c.repeat(64) })
      expect(r.verdict).toBe('FAIL')
    }
  })

  it('FAILs QWERTY-row walk seeds', async () => {
    const walkSeed = 'qwertyuiop' + 'mnbvcxzlkjhgfdsapoiuytrewqdlkjh' // 41 chars, contains 'qwertyuiop' + reversed row
    expect(walkSeed.length).toBe(41)
    const padded = (walkSeed + 'aaaaaaaaaaaaaaaaaa').slice(0, 55)
    const r = await auditSeedOffline({ seedInput: padded })
    expect(r.verdict).toBe('FAIL')
    expect(r.findings.some((f) => f.code === 'KNOWN_TEST_OR_KEYBOARD_SEED')).toBe(true)
  })

  it('FAILs repeating-period seeds', async () => {
    const periodic = 'ab'.repeat(27) + 'c' // 55 chars, period-2 ratio ~1.0
    expect(periodic.length).toBe(55)
    const r = await auditSeedOffline({ seedInput: periodic })
    expect(r.verdict).toBe('FAIL')
    expect(r.findings.some((f) => f.code === 'REPEATING_PERIOD')).toBe(true)
  })

  it('demo seed audits FAIL by design (28-char x-run) — Practice Mode fixture, never real funds', async () => {
    const r = await auditSeedOffline({ seedInput: DEMO_SEED })
    expect(r.verdict).toBe('FAIL')
    expect(r.findings.some((f) => f.code === 'LONG_CHAR_RUN')).toBe(true)
    expect(r.provenanceDisclaimer).toContain('weak-seed-reclaim.qubic.org')
  })
})

describe('watchlist integration (§7.2)', () => {
  it('identities-format hit => WATCHLIST_MATCH FAIL', async () => {
    const identity = await demoIdentity()
    const wl = parseWatchlistSnapshot(JSON.stringify({
      schema: 'qairgap-watchlist-v1',
      label: 'test-watchlist',
      updatedAt: '2026-12-25T00:00:00Z',
      format: 'identities',
      entries: [identity],
    }))
    expect(await checkIdentityAgainstWatchlist(identity, wl)).toBe(true)
    expect(await checkIdentityAgainstWatchlist('A'.repeat(60), wl)).toBe(false)
    const r = await auditSeedOffline({ seedInput: DEMO_SEED, watchlist: wl })
    expect(r.verdict).toBe('FAIL')
    expect(r.findings.some((f) => f.code === 'WATCHLIST_MATCH')).toBe(true)
    expect(r.watchlistChecked).toBe('test-watchlist')
  })

  it('k12-hashes-format hit works too', async () => {
    const identity = await demoIdentity()
    const hash = await watchlistHashHex(identity)
    const wl = parseWatchlistSnapshot(JSON.stringify({
      schema: 'qairgap-watchlist-v1',
      label: 'hash-watchlist',
      updatedAt: '2026-12-25T00:00:00Z',
      format: 'k12-hashes',
      entries: [hash.toUpperCase()], // normalization must lowercase it
    }))
    expect(await checkIdentityAgainstWatchlist(identity, wl)).toBe(true)
  })

  it('rejects malformed snapshots', () => {
    expect(() => parseWatchlistSnapshot(JSON.stringify({ schema: 'wrong', label: 'x', updatedAt: 'y', format: 'identities', entries: [] }))).toThrow(/schema/)
    expect(() => parseWatchlistSnapshot(JSON.stringify({ schema: 'qairgap-watchlist-v1', label: 'x', updatedAt: 'y', format: 'identities', entries: ['not-an-identity'] }))).toThrow(/identity/)
    expect(() => parseWatchlistSnapshot(JSON.stringify({ schema: 'qairgap-watchlist-v1', label: 'x', updatedAt: 'y', format: 'k12-hashes', entries: ['zz'] }))).toThrow(/K12 hash/)
  })
})

describe('random corpus (fixed-seed PRNG => deterministic, non-flaky)', () => {
  it('qubic55: 2,000 random seeds => 0% FAIL, warnRate < 0.02', async () => {
    const rand = mulberry32(555000)
    let fails = 0
    let warns = 0
    const N = 2_000
    for (let i = 0; i < N; i++) {
      const r = await auditSeedOffline({ seedInput: randomQubic55(rand) })
      if (r.verdict === 'FAIL') fails++
      else if (r.verdict === 'WARN') warns++
    }
    expect(fails).toBe(0)
    expect(warns / N).toBeLessThan(0.02)
  }, 300_000)

  it('hex64: 2,000 random keys => failRate < 0.002, warnRate < 0.02', async () => {
    const rand = mulberry32(646464)
    let fails = 0
    let warns = 0
    const N = 2_000
    for (let i = 0; i < N; i++) {
      const r = await auditSeedOffline({ seedInput: randomHex64(rand) })
      if (r.verdict === 'FAIL') fails++
      else if (r.verdict === 'WARN') warns++
    }
    expect(fails / N).toBeLessThan(0.002)
    expect(warns / N).toBeLessThan(0.02)
  }, 300_000)

  it('metrics sanity: random qubic55 has high unique-char count', async () => {
    const rand = mulberry32(777)
    const r = await auditSeedOffline({ seedInput: randomQubic55(rand) })
    expect(r.uniqueCharCount).toBeGreaterThanOrEqual(17)
    expect(r.shannonEntropyBitsPerChar).toBeGreaterThan(3.9)
    expect(r.derivedIdentity).toMatch(/^[A-Z0-9]{60}$/)
  }, 60_000)
})

void identityFromSeed
void (0 as unknown as LoadedWatchlist)