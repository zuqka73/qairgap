/**
 * QAirgap — network helpers for the OFFLINE apps (spec §15 Commit 2: `src/core/qubic-net-import.ts`).
 *
 * The Signer bundle must contain ZERO src/net/ modules (§13.1 assertion 3). This module gives
 * the UI layers a net-flavored API surface built purely from core constants — no RPC client,
 * no fetch, no URLs. The Watch app (Commit 3) owns the real src/net/ stack.
 */
import { MAINNET_PROFILE, TESTNET_PROFILE, type NetworkTickProfile, type QAirgapNetworkCode } from './constants.js'

export type { QAirgapNetworkCode, NetworkTickProfile }

export interface NetworkInfo {
  code: QAirgapNetworkCode
  label: string
  profile: NetworkTickProfile
}

/** Human labels for the network pill / review banners (§12.3). */
export function networkInfo(code: QAirgapNetworkCode, rpcUrl?: string): NetworkInfo {
  if (code === 'm') return { code, label: 'Mainnet', profile: MAINNET_PROFILE }
  if (code === 't') return { code, label: 'Local Testnet', profile: TESTNET_PROFILE }
  // MAJOR-9: hostname parsing, not substring matching (evil-localhost.attacker.com is remote)
  let isLocal = false
  if (rpcUrl) {
    try {
      const host = new URL(rpcUrl).hostname
      isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    } catch {
      isLocal = false
    }
  }
  return {
    code,
    label: isLocal ? 'Custom (local testnet)' : 'Custom',
    profile: isLocal ? TESTNET_PROFILE : MAINNET_PROFILE,
  }
}

/**
 * The Signer renders the non-mainnet replay warning whenever the user-chosen net is not 'm'
 * (P0-4: Qubic signatures are NOT chain-bound — a Testnet signature is valid on Mainnet).
 */
export function signerNeedsReplayWarning(code: QAirgapNetworkCode): boolean {
  return code !== 'm'
}