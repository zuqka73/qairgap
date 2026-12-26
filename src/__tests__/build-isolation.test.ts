/**
 * QAirgap suite 8 (spec §11.8, §13.1): build isolation — runs the single-file bundler and
 * verifies dist/QAirgap_Signer.html: CSP connect-src/media-src 'none', exactly 1 </script>,
 * icon data:, zero src/net/ modules (asserted inside the bundler), zero network tells.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const signerPath = resolve(repoRoot, 'dist/QAirgap_Signer.html')

describe('build isolation (§13.1)', () => {
  it('bundler emits a self-contained Signer HTML passing every assertion', () => {
    // The bundler itself hard-asserts §13.1 (single </script>, CSP, module graph, forbidden strings)
    const out = execFileSync('node', ['scripts/build-airgap.mjs', 'signer'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'production' },
    })
    expect(out).toMatch(/single-file standalone, all §13\.1 assertions passed/)
  }, 200_000)

  it('output HTML passes independent re-verification', () => {
    const html = readFileSync(signerPath, 'utf8')

    // Assertion 1: self-containment
    expect(html.match(/<script\b[^>]*\bsrc=/gi) ?? []).toHaveLength(0)
    expect(html.match(/<link\b[^>]*rel=["']stylesheet["']/gi) ?? []).toHaveLength(0)
    expect(html.match(/<\/script>/gi) ?? []).toHaveLength(1)
    expect(html).toMatch(/<link\b[^>]*rel=["']icon["'][^>]*href=["']data:,["']/)

    // Assertion 2: CSP (content value contains single quotes — capture to closing DOUBLE quote)
    const cspMatch = html.match(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]+)"/i)
    expect(cspMatch).not.toBeNull()
    const csp = (cspMatch as RegExpMatchArray)[1] as string
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("media-src 'none'")
    expect(csp).toContain("default-src 'none'")

    // Assertion 4: zero network tells (independent of the bundler's own check)
    for (const needle of [
      'rpc.qubic.org',
      'api.qubic.org',
      'broadcast-transaction',
      'getTransactionsForIdentity',
      'XMLHttpRequest',
      'WebSocket',
      'sendBeacon',
      'window.open',
      'href="http',
    ]) {
      expect(html.includes(needle), `bundle must not contain "${needle}"`).toBe(false)
    }

    // Sanity: the bundle actually contains the app (react root + core markers)
    expect(html).toContain('QAirgap')
    expect(html).toMatch(/<div id="root">/)
  }, 60_000)
})

const watchPath = resolve(repoRoot, 'dist/QAirgap_Watch.html')

describe('build isolation — Watch target (§13.1, §13.2)', () => {
  it('bundler emits a self-contained Watch HTML passing every assertion', () => {
    const out = execFileSync('node', ['scripts/build-airgap.mjs', 'watch'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'production' },
    })
    expect(out).toMatch(/single-file standalone, all §13\.1 assertions passed/)
  }, 200_000)

  it('Watch output passes independent re-verification (inverse of Signer)', () => {
    const html = readFileSync(watchPath, 'utf8')

    // Assertion 1: self-containment (same as Signer)
    expect(html.match(/<script\b[^>]*\bsrc=/gi) ?? []).toHaveLength(0)
    expect(html.match(/<link\b[^>]*rel=["']stylesheet["']/gi) ?? []).toHaveLength(0)
    expect(html.match(/<\/script>/gi) ?? []).toHaveLength(1)
    expect(html).toMatch(/<link\b[^>]*rel=["']icon["'][^>]*href=["']data:,["']/)

    // Assertion 2: CSP — Watch must ALLOW HTTPS RPC endpoints + loopback (spec §10.2
    // option A) and block form actions (inverse of Signer's connect-src 'none')
    const cspMatch = html.match(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]+)"/i)
    expect(cspMatch).not.toBeNull()
    const csp = (cspMatch as RegExpMatchArray)[1] as string
    expect(csp).toContain('connect-src https:')
    expect(csp).toContain('http://127.0.0.1:*')
    expect(csp).toContain("media-src 'none'")
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("form-action 'none'")

    // Assertion 4 (inverse): the network tells MUST be present — Watch is the online app
    for (const needle of ['rpc.qubic.org', 'broadcast-transaction', 'getTransactionsForIdentity']) {
      expect(html.includes(needle), `Watch bundle must contain "${needle}"`).toBe(true)
    }

    // Sanity: the bundle actually contains the app
    expect(html).toContain('QAirgap')
    expect(html).toMatch(/<div id="root">/)
  }, 60_000)
})