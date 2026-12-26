/**
 * QAirgap Watch app (spec §12.3) — the online companion to the offline Signer.
 *
 * Zero secrets: public addresses + RPC only. Two flows:
 *   Step 1 (this file):  watched address -> balance/readiness -> Send Qu or QKeep
 *                        Check-In -> fresh tick -> unsigned bundle QR + countdown +
 *                        .qubic-unsigned.json download.
 *   Step 3/4 (BroadcastPanel): scan signed QR -> verify -> broadcast -> archive-gated
 *                        tracking -> Confirmed / Failed / safe failover.
 *
 * Default deployment is the read-only HTTPS GitHub Pages copy; the downloadable
 * single-file HTML works offline except for the RPC calls (CSP allows the
 * mainnet + local-testnet endpoints only).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { hexToBytes } from '../core/encoding'
import {
  createUnsignedBundle,
  detectSensitiveRecoveryKitJson,
  type QAirgapNetworkCode,
} from '../core/bundle-schema'
import { QKP1_INPUT_TYPE } from '../core/constants'
import { encodeOffchainHeartbeatAnchor, tryDecodeOffchainAnchor } from '../core/offchain-anchor'
import {
  DEMO_EPOCH,
  DEMO_LIVE_TICK,
  buildDemoHeartbeatPayload,
  demoIdentity,
} from '../core/practice-demo'
import { computeTickPlan } from '../core/tick-lead'
import { encodeUnsignedTx } from '../core/tx-codec'
import {
  QairgapRpcClient,
  type AccountBalanceSnapshot,
  type ChainTickSnapshot,
  type QAirgapNetworkSettings,
  type RpcTransactionRecord,
} from '../net/rpc-client'
import { checkinReady, countdownProgressPct, formatQu, isValidQubicAddress } from '../net/rpc-helpers'
import { loadSettings, saveSettings } from '../net/standalone-settings'
import { QrDisplay } from '../shared-ui/QrDisplay'
import { StepProgressBar } from '../shared-ui/StepProgressBar'
import { BroadcastPanel } from './BroadcastPanel'
import type { DecodedHeartbeatAnchor } from '../core/offchain-types'

interface VaultState {
  identity: string
  nonce: bigint
  grace: number
  nudge: number
  challenge: number
  beneficiaryHex: string
  kitTagHex: string
  /** Anchor flags (MAJOR-4): preserved so check-ins never downgrade HAS_KIT_PASSPHRASE. */
  flags: number
  lastHeartbeatTick: number
  lastHeartbeatMs: number | null
  totalHeartbeats: number
}

interface BuiltBundle {
  json: string
  byteLength: number
  transport: 'qr-ok' | 'file-required'
  baseB64: string
  net: QAirgapNetworkCode
  demo: boolean
  targetTicks: number[]
  estSecondsRange: Array<{ tick: number; minSec: number; maxSec: number }>
  liveTickAtBuild: number
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function parseQuAmount(raw: string): bigint | null {
  const cleaned = raw.replace(/[, _]/g, '')
  if (!/^\d+$/.test(cleaned)) return null
  try {
    return BigInt(cleaned)
  } catch {
    return null
  }
}

const HEX64_RE = /^[0-9a-fA-F]{64}$/
const HEX8_RE = /^[0-9a-fA-F]{8}$/

export function WatchApp() {
  const [settings, setSettings] = useState<QAirgapNetworkSettings>(() => loadSettings())
  const client = useMemo(() => new QairgapRpcClient(settings), [settings])
  const netCode: QAirgapNetworkCode =
    settings.preset === 'local-testnet' ? 't' : settings.preset === 'mainnet' ? 'm' : 'c'

  const [practiceMode, setPracticeMode] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftRpcUrl, setDraftRpcUrl] = useState(settings.primaryRpcUrl)

  // Live tick polling
  const [tickSnap, setTickSnap] = useState<ChainTickSnapshot | null>(null)
  const [tickErr, setTickErr] = useState<string | null>(null)

  // Step 1 — build card
  const [watchedAddr, setWatchedAddr] = useState('')
  const [balance, setBalance] = useState<AccountBalanceSnapshot | null>(null)
  const [balErr, setBalErr] = useState<string | null>(null)
  const [balLoading, setBalLoading] = useState(false)
  const [tab, setTab] = useState<'send' | 'checkin'>('send')
  const [recipient, setRecipient] = useState('')
  const [amountStr, setAmountStr] = useState('')
  const [confirmBigOpen, setConfirmBigOpen] = useState(false)
  const [windowMode, setWindowMode] = useState<'safety' | 'single'>('safety')
  const [built, setBuilt] = useState<BuiltBundle | null>(null)
  const [buildErr, setBuildErr] = useState<string | null>(null)
  const [building, setBuilding] = useState(false)

  // Tab B — vault state (loaded or manual)
  const [vault, setVault] = useState<VaultState | null>(null)
  const [vaultErr, setVaultErr] = useState<string | null>(null)
  const [vaultLoading, setVaultLoading] = useState(false)
  const [manualNonce, setManualNonce] = useState('')
  const [manualBeneficiary, setManualBeneficiary] = useState('')
  const [manualKitTag, setManualKitTag] = useState('')
  const [pastedTxJson, setPastedTxJson] = useState('')
  const [pasteErr, setPasteErr] = useState<string | null>(null)

  const watchedValid = isValidQubicAddress(watchedAddr)
  const recipientValid = recipient.trim() === '' || isValidQubicAddress(recipient)
  const amountQu = parseQuAmount(amountStr)
  const addrClean = watchedAddr.trim()

  // ---- live tick polling (10s) -------------------------------------------------
  const refreshTick = useCallback(async () => {
    try {
      const snap = await client.getTickSnapshot()
      setTickSnap(snap)
      setTickErr(null)
    } catch (e) {
      setTickErr(errMsg(e))
    }
  }, [client])

  useEffect(() => {
    void refreshTick()
    const id = setInterval(() => void refreshTick(), 10_000)
    return () => clearInterval(id)
  }, [refreshTick])

  // ---- balance -----------------------------------------------------------------
  const refreshBalance = useCallback(async () => {
    if (!watchedValid) {
      setBalance(null)
      setBalErr(null)
      return
    }
    setBalLoading(true)
    setBalErr(null)
    try {
      const b = await client.getBalance(addrClean)
      setBalance(b)
    } catch (e) {
      setBalance(null)
      setBalErr(errMsg(e))
    } finally {
      setBalLoading(false)
    }
  }, [addrClean, client, watchedValid])

  useEffect(() => {
    const id = setTimeout(() => void refreshBalance(), 400)
    return () => clearTimeout(id)
  }, [refreshBalance])

  // ---- Tab B: load vault from blockchain ---------------------------------------
  const loadVault = useCallback(async () => {
    if (!watchedValid) return
    setVaultLoading(true)
    setVaultErr(null)
    try {
      // BLOCKER-5: ONLY self-sent 0-Qu QKP1 txs count as vault heartbeats — an
      // attacker-sent incoming QKP1 tx must never seed the beneficiary commitment.
      const PAGE = 100
      const MAX_PAGES = 10
      let offset = 0
      let scanned = 0
      let totalHits = 0
      let ascendingDetected = false
      let latest: RpcTransactionRecord | null = null
      let latestAnchor: DecodedHeartbeatAnchor | null = null
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await client.getTransactionsForIdentity({
          identity: addrClean,
          sourceFilter: addrClean,
          destinationFilter: addrClean,
          inputTypeFilter: QKP1_INPUT_TYPE,
          offset,
          size: PAGE,
        })
        totalHits = res.totalHits
        const txs = res.transactions.filter(
          (tx) => tx.source === addrClean && tx.destination === addrClean && tx.amountQu === 0n,
        )
        scanned += res.transactions.length
        if (page === 0 && res.transactions.length >= 2) {
          ascendingDetected =
            res.transactions[0]!.tickNumber < res.transactions[res.transactions.length - 1]!.tickNumber
        }
        for (const tx of txs) {
          const anchor = tryDecodeOffchainAnchor(tx.inputBytes)
          // MAJOR-4: HEARTBEAT (0x01) AND EXTEND_GRACE (0x02) are both valid vault anchors.
          if (anchor && (anchor.opcode === 0x01 || anchor.opcode === 0x02)) {
            if (!latest || tx.tickNumber > latest.tickNumber) {
              latest = tx
              latestAnchor = anchor
            }
          }
        }
        if (res.transactions.length === 0) break
        if (!ascendingDetected && latest) break // descending archive: newest already scanned
        if (offset + res.transactions.length >= totalHits) break
        offset += res.transactions.length
      }
      if (!latest || !latestAnchor) {
        setVault(null)
        setVaultErr('No QKP1 heartbeat found on-chain for this address yet.')
        return
      }
      setVault({
        identity: addrClean,
        nonce: latestAnchor.vaultNonce,
        grace: latestAnchor.graceEpochs,
        nudge: latestAnchor.nudgeEpochs,
        challenge: latestAnchor.challengeEpochs,
        beneficiaryHex: latestAnchor.beneficiaryCommitHex,
        kitTagHex: latestAnchor.kitCheckTagHex,
        // MAJOR-4: preserve the kit-passphrase flag so check-ins never silently
        // downgrade a passphrase-locked vault to flags=0x00.
        flags: latestAnchor.flags,
        lastHeartbeatTick: latest.tickNumber,
        lastHeartbeatMs: latest.timestampMs,
        totalHeartbeats: scanned, // NIT-2: filtered count, not the unfiltered server total
      })
    } catch (e) {
      setVaultErr(errMsg(e))
      setVault(null)
    } finally {
      setVaultLoading(false)
    }
  }, [addrClean, client, watchedValid])

  const applyPastedTx = useCallback(() => {
    setPasteErr(null)
    const text = pastedTxJson.trim()
    if (!text) return
    // P0-3: hard-reject a pasted Heir_Recovery_Kit immediately.
    if (detectSensitiveRecoveryKitJson(text)) {
      setPasteErr('That looks like a Heir_Recovery_Kit (contains secret fields) — paste the QKP1 transaction JSON instead.')
      setPastedTxJson('')
      return
    }
    try {
      const obj = JSON.parse(text) as { inputBytes?: string; inputData?: string; tickNumber?: number | string; timestamp?: string | number }
      const b64 = String(obj.inputBytes ?? obj.inputData ?? '')
      if (!b64) {
        setPasteErr('No inputBytes/inputData field found in the pasted JSON.')
        return
      }
      const bin = atob(b64.replace(/[^A-Za-z0-9+/]/g, ''))
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const anchor = tryDecodeOffchainAnchor(bytes)
      // MAJOR-4: HEARTBEAT (0x01) AND EXTEND_GRACE (0x02) are both valid vault anchors.
      if (!anchor || (anchor.opcode !== 0x01 && anchor.opcode !== 0x02)) {
        setPasteErr('Pasted payload is not a QKP1 HEARTBEAT/EXTEND_GRACE anchor.')
        return
      }
      setVault({
        identity: addrClean || '(manual)',
        nonce: anchor.vaultNonce,
        grace: anchor.graceEpochs,
        nudge: anchor.nudgeEpochs,
        challenge: anchor.challengeEpochs,
        beneficiaryHex: anchor.beneficiaryCommitHex,
        kitTagHex: anchor.kitCheckTagHex,
        flags: anchor.flags,
        lastHeartbeatTick: Number(obj.tickNumber ?? 0),
        lastHeartbeatMs: null,
        totalHeartbeats: 0,
      })
      setPastedTxJson('')
    } catch {
      setPasteErr('Could not parse the pasted JSON.')
    }
  }, [addrClean, pastedTxJson])

  // ---- build unsigned bundle ----------------------------------------------------
  const doBuild = useCallback(async () => {
    setBuilding(true)
    setBuildErr(null)
    try {
      const snap: ChainTickSnapshot = practiceMode
        ? { tick: DEMO_LIVE_TICK, epoch: DEMO_EPOCH, endpointUsed: 'practice' }
        : await client.getTickSnapshot()

      const plan = computeTickPlan({
        liveTick: snap.tick,
        net: netCode,
        rpcUrl: settings.primaryRpcUrl,
        mode: windowMode === 'single' ? 'single' : 'safety-net-3',
      })
      const firstTarget = plan.targetTicks[0]
      if (firstTarget === undefined) throw new Error('tick plan produced no targets')

      let baseTx: Uint8Array
      let label: string | undefined

      if (practiceMode) {
        const demoId = await demoIdentity()
        baseTx = encodeUnsignedTx({
          sourceIdentity: demoId,
          destinationIdentity: demoId,
          amountQu: 0n,
          tick: firstTarget,
          inputType: QKP1_INPUT_TYPE,
          inputBytes: buildDemoHeartbeatPayload(snap.epoch),
        })
        label = 'Practice Mode'
      } else if (tab === 'send') {
        if (!watchedValid) throw new Error('Enter a valid 60-char watched address first.')
        if (!isValidQubicAddress(recipient)) throw new Error('Recipient must be a valid 60-char address.')
        if (amountQu === null || amountQu <= 0n) throw new Error('Enter an amount in Qu (positive integer).')
        baseTx = encodeUnsignedTx({
          sourceIdentity: addrClean,
          destinationIdentity: recipient.trim(),
          amountQu,
          tick: firstTarget,
          inputType: 0,
        })
        label = 'Send Qu'
      } else {
        // Tab B — QKeep check-in (0-Qu self-transfer, QKP1 heartbeat payload)
        const beneficiaryHex = vault?.beneficiaryHex ?? manualBeneficiary.trim()
        const kitTagHex = vault?.kitTagHex ?? manualKitTag.trim()
        const nonceStr = vault ? String(vault.nonce + 1n) : manualNonce.trim()
        const grace = vault?.grace ?? 4
        const nudge = vault?.nudge ?? 2
        const challenge = vault?.challenge ?? 2
        if (!watchedValid) throw new Error('Enter the vault identity (60-char address) first.')
        // MAJOR-6: spec §3.2 — Qubic silently drops 0-Qu txs from empty wallets; hard-block.
        if (balance !== null && !checkinReady(balance.balanceQu)) {
          throw new Error(
            'Qubic requires at least 1 Qu in the wallet before it accepts a free check-in — fund ≥ 1 Qu first.',
          )
        }
        if (!HEX64_RE.test(beneficiaryHex)) throw new Error('Beneficiary commitment must be 64 hex chars.')
        if (!HEX8_RE.test(kitTagHex)) throw new Error('Kit check tag must be 8 hex chars.')
        const nonce = BigInt(nonceStr === '' ? '1' : nonceStr)
        if (nonce < 1n) throw new Error('Vault nonce must be >= 1.')
        const payload = encodeOffchainHeartbeatAnchor({
          beneficiaryCommitHash32: hexToBytes(beneficiaryHex),
          kitCheckTag4: hexToBytes(kitTagHex),
          vaultNonce: nonce,
          graceEpochs: grace,
          nudgeEpochs: nudge,
          challengeEpochs: challenge,
          // MAJOR-4: preserve the loaded vault's kit-passphrase flag.
          flags: vault?.flags ?? 0,
          anchorEpochHint: snap.epoch,
        })
        baseTx = encodeUnsignedTx({
          sourceIdentity: addrClean,
          destinationIdentity: addrClean,
          amountQu: 0n,
          tick: firstTarget,
          inputType: QKP1_INPUT_TYPE,
          inputBytes: payload,
        })
        label = 'QKeep Check-In'
      }

      const result = await createUnsignedBundle({
        net: netCode,
        liveTick: snap.tick,
        epoch: snap.epoch,
        baseUnsignedTx: baseTx,
        targetTicks: plan.targetTicks,
        ...(label !== undefined ? { label } : {}),
        ...(practiceMode ? { demo: true } : {}),
      })

      setBuilt({
        json: result.json,
        byteLength: result.byteLength,
        transport: result.transport,
        baseB64: result.bundle.b,
        net: netCode,
        demo: practiceMode,
        targetTicks: plan.targetTicks,
        estSecondsRange: plan.estSecondsRange,
        liveTickAtBuild: plan.liveTickAtBuild,
      })
    } catch (e) {
      setBuildErr(errMsg(e))
    } finally {
      setBuilding(false)
    }
  }, [
    addrClean,
    balance,
    client,
    manualBeneficiary,
    manualKitTag,
    manualNonce,
    netCode,
    practiceMode,
    recipient,
    settings.primaryRpcUrl,
    tab,
    vault,
    watchedValid,
    windowMode,
    amountQu,
  ])

  const onBuildClick = useCallback(() => {
    // >= 50% balance confirmation (Tab A, spec §12.3)
    if (
      !practiceMode &&
      tab === 'send' &&
      balance &&
      amountQu !== null &&
      amountQu > 0n &&
      amountQu * 2n >= balance.balanceQu
    ) {
      setConfirmBigOpen(true)
      return
    }
    void doBuild()
  }, [amountQu, balance, doBuild, practiceMode, tab])

  // ---- countdown -----------------------------------------------------------------
  const countdown = useMemo(() => {
    // MAJOR-2: practice-mode bundles target a fixed demo tick — a live-tick countdown
    // would be nonsense (millions of ticks off); suppress it entirely.
    if (!built || !tickSnap || built.demo) return null
    const target = built.targetTicks[0]
    if (target === undefined) return null
    const remaining = target - tickSnap.tick
    if (remaining <= 0) return { remaining: 0, minSec: 0, maxSec: 0, expired: true }
    return {
      remaining,
      // Live estimate that decrements with the tick countdown (Qubic ticks ≈ 1–2s).
      minSec: remaining,
      maxSec: remaining * 2,
      expired: false,
    }
  }, [built, tickSnap])

  const pillColor = balance
    ? checkinReady(balance.balanceQu)
      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
      : 'bg-amber-500/15 text-amber-300 border-amber-500/40'
    : 'bg-slate-800 text-slate-400 border-slate-700'

  return (
    <div className="mx-auto flex min-h-screen max-w-3xl flex-col gap-4 p-4">
      {/* ---- top bar ---- */}
      <header className="flex flex-col gap-2 rounded-2xl border border-slate-800 bg-slate-900 p-4">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-lg font-bold">
            QAirgap <span className="text-emerald-400">Watch</span>
          </h1>
          <div className="flex items-center gap-2">
            <span className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-semibold text-slate-200">
              {settings.networkLabel}
            </span>
            <button
              type="button"
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300 hover:bg-slate-700"
              onClick={() => {
                setDraftRpcUrl(settings.primaryRpcUrl)
                setSettingsOpen((v) => !v)
              }}
            >
              Network
            </button>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="flex items-center gap-2">
            <span
              className={`h-2 w-2 rounded-full ${tickErr ? 'bg-red-500' : 'bg-emerald-400 animate-pulse'}`}
            />
            {tickSnap
              ? `Epoch ${tickSnap.epoch} • Tick ${tickSnap.tick.toLocaleString()}`
              : tickErr
                ? `RPC error: ${tickErr}`
                : 'Connecting to RPC…'}
          </span>
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={practiceMode}
              onChange={(e) => setPracticeMode(e.target.checked)}
              className="h-4 w-4"
            />
            <span className={practiceMode ? 'font-semibold text-purple-300' : 'text-slate-400'}>
              Practice Mode
            </span>
          </label>
        </div>
        {practiceMode && (
          <div className="rounded-lg border border-purple-500/40 bg-purple-500/10 px-3 py-2 text-xs text-purple-200">
            Practice Mode builds fake demo transactions at tick {DEMO_LIVE_TICK.toLocaleString()} —
            great for testing the flow, worthless on-chain.
          </div>
        )}
        {settingsOpen && (
          <div className="flex flex-col gap-2 rounded-lg border border-slate-700 bg-slate-950 p-3">
            <div className="flex gap-2">
              {(['mainnet', 'local-testnet', 'custom'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`rounded-lg border px-3 py-1 text-xs ${
                    settings.preset === p
                      ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                  }`}
                  onClick={() => {
                    // BLOCKER-3: keep the draft URL in sync with the preset so
                    // "Save network" can never re-point a preset at the wrong RPC.
                    const url =
                      p === 'mainnet'
                        ? 'https://rpc.qubic.org'
                        : p === 'local-testnet'
                          ? 'http://127.0.0.1:50420/qubic'
                          : draftRpcUrl.trim() || 'https://rpc.qubic.org'
                    setDraftRpcUrl(url)
                    setSettings((s) => ({
                      ...s,
                      preset: p,
                      primaryRpcUrl: url,
                      fallbackRpcUrls:
                        p === 'mainnet'
                          ? ['https://api.qubic.org']
                          : p === 'local-testnet'
                            ? ['http://127.0.0.1:41841', 'http://127.0.0.1:40420/qubic']
                            : s.fallbackRpcUrls,
                      networkLabel:
                        p === 'mainnet' ? 'Qubic Mainnet' : p === 'local-testnet' ? 'Local Testnet' : 'Custom',
                    }))
                  }}
                >
                  {p}
                </button>
              ))}
            </div>
            <input
              className="rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-slate-200"
              value={draftRpcUrl}
              onChange={(e) => setDraftRpcUrl(e.target.value)}
              placeholder="https://rpc.qubic.org"
            />
            <button
              type="button"
              className="self-start rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-500"
              onClick={() => {
                const url = draftRpcUrl.trim() || settings.primaryRpcUrl
                // BLOCKER-3: editing the URL away from the preset's canonical value
                // flips the preset to 'custom' so the network badge never lies.
                const canonical =
                  settings.preset === 'mainnet'
                    ? 'https://rpc.qubic.org'
                    : settings.preset === 'local-testnet'
                      ? 'http://127.0.0.1:50420/qubic'
                      : url
                const preset: QAirgapNetworkSettings['preset'] =
                  url === canonical ? settings.preset : 'custom'
                const next: QAirgapNetworkSettings = { ...settings, preset, primaryRpcUrl: url }
                setSettings(next)
                saveSettings(next)
                setSettingsOpen(false)
              }}
            >
              Save network
            </button>
          </div>
        )}
      </header>

      {/* NIT-4 (spec §12.1): 4-step progress display */}
      <StepProgressBar
        currentStep={built ? 2 : 1}
        promptOverride={
          built
            ? 'Bundle built — sign it offline on the air-gapped machine, then scan the signed QR below.'
            : 'Build the unsigned bundle, then sign it offline.'
        }
      />

      {/* ---- step 1: build card ---- */}
      <section className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900 p-4">
        <h2 className="text-sm font-bold uppercase tracking-wide text-slate-400">
          Step 1 — Build unsigned bundle
        </h2>

        <div className="flex flex-col gap-1">
          <label className="text-xs text-slate-400">Watched address (60 chars, public only)</label>
          <input
            className={`rounded-lg border bg-slate-950 p-2 font-mono text-xs ${
              watchedAddr.trim() === ''
                ? 'border-slate-700 text-slate-200'
                : watchedValid
                  ? 'border-emerald-500/60 text-emerald-200'
                  : 'border-red-500/60 text-red-300'
            }`}
            value={watchedAddr}
            onChange={(e) => setWatchedAddr(e.target.value.toUpperCase())}
            placeholder="QUBIC..."
            spellCheck={false}
          />
          {watchedAddr.trim() !== '' && !watchedValid && (
            <span className="text-xs text-red-400">
              {/* eslint-disable-next-line */}
              {/^[A-Z]{60}$/.test(watchedAddr.trim())
                ? 'Format OK — K12 checksum invalid (typo?). Re-check against your wallet.'
                : 'Must be exactly 60 uppercase A–Z characters.'}
            </span>
          )}
        </div>

        {watchedValid && (
          <div className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-slate-400">Balance</span>
              <span className="font-mono text-sm text-slate-100">
                {balLoading ? 'loading…' : balance ? formatQu(balance.balanceQu) : balErr ?? '—'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${pillColor}`}
              >
                {balance
                  ? checkinReady(balance.balanceQu)
                    ? '✓ Free check-in ready (≥ 1 Qu)'
                    : 'Needs ≥ 1 Qu for free check-in'
                  : 'Check-in readiness unknown'}
              </span>
              <button
                type="button"
                className="text-xs text-emerald-400 hover:underline"
                onClick={() => void refreshBalance()}
              >
                Refresh
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Qubic requires at least 1 Qu in your wallet before it accepts a free check-in.
            </p>
          </div>
        )}

        {/* tabs */}
        <div className="flex gap-2">
          {(
            [
              ['send', 'Send Qu'],
              ['checkin', 'QKeep Check-In'],
            ] as const
          ).map(([id, lbl]) => (
            <button
              key={id}
              type="button"
              className={`flex-1 rounded-lg border px-3 py-2 text-xs font-semibold ${
                tab === id
                  ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-slate-800 text-slate-300'
              }`}
              onClick={() => setTab(id)}
            >
              {lbl}
            </button>
          ))}
        </div>

        {tab === 'send' && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
              <label className="text-xs text-slate-400">Recipient (60 chars)</label>
              <input
                className={`rounded-lg border bg-slate-950 p-2 font-mono text-xs ${
                  recipient.trim() === ''
                    ? 'border-slate-700 text-slate-200'
                    : recipientValid
                      ? 'border-emerald-500/60 text-emerald-200'
                      : 'border-red-500/60 text-red-300'
                }`}
                value={recipient}
                onChange={(e) => setRecipient(e.target.value.toUpperCase())}
                placeholder="QUBIC..."
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-slate-400">Amount (Qu)</label>
              <input
                className="rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-xs text-slate-200"
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                placeholder="1000000"
                inputMode="numeric"
              />
              {amountStr !== '' && (
                <span className="text-xs text-emerald-300">
                  {amountQu !== null ? formatQu(amountQu) : 'Not a valid integer'}
                </span>
              )}
            </div>
          </div>
        )}

        {tab === 'checkin' && (
          <div className="flex flex-col gap-2">
            <button
              type="button"
              disabled={!watchedValid || vaultLoading}
              className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              onClick={() => void loadVault()}
            >
              {vaultLoading ? 'Loading vault…' : 'Load My Vault From Blockchain'}
            </button>
            {vaultErr && <span className="text-xs text-amber-300">{vaultErr}</span>}
            {vault && (
              <div className="flex flex-col gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 text-xs">
                <span className="font-semibold text-emerald-300">Vault loaded ✓</span>
                <span className="text-slate-300">
                  Nonce {vault.nonce} • grace {vault.grace} • nudge {vault.nudge} • challenge{' '}
                  {vault.challenge}
                </span>
                <span className="text-slate-400">
                  Last heartbeat: tick {vault.lastHeartbeatTick.toLocaleString()}
                  {vault.lastHeartbeatMs
                    ? ` (${new Date(vault.lastHeartbeatMs).toLocaleString()})`
                    : ''}{' '}
                  • {vault.totalHeartbeats} total
                </span>
                <span className="text-slate-500">Check-in will bump nonce to {vault.nonce + 1n}.</span>
              </div>
            )}

            <details className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <summary className="cursor-pointer text-xs text-slate-400">
                Manual public-only fields (what is this?)
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-400">
                    Vault nonce (u64) — on-chain counter, bumped every check-in
                  </label>
                  <input
                    className="rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-slate-200"
                    value={vault ? String(vault.nonce + 1n) : manualNonce}
                    onChange={(e) => setManualNonce(e.target.value)}
                    placeholder="1"
                    disabled={vault !== null}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-400">
                    Beneficiary commitment (64 hex) — hash of your heir beneficiary, public by design
                  </label>
                  <input
                    className="rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-slate-200"
                    value={vault?.beneficiaryHex ?? manualBeneficiary}
                    onChange={(e) => setManualBeneficiary(e.target.value)}
                    disabled={vault !== null}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-400">
                    Kit check tag (8 hex) — proves kit generation without exposing the salt
                  </label>
                  <input
                    className="rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-xs text-slate-200"
                    value={vault?.kitTagHex ?? manualKitTag}
                    onChange={(e) => setManualKitTag(e.target.value)}
                    disabled={vault !== null}
                  />
                </div>
              </div>
            </details>

            <div className="flex flex-col gap-1">
              <label className="text-xs text-slate-400">
                …or paste your last QKP1 transaction JSON (secret fields auto-rejected)
              </label>
              <textarea
                className="min-h-16 rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-[11px] text-slate-200"
                value={pastedTxJson}
                onChange={(e) => {
                  const v = e.target.value
                  setPastedTxJson(v)
                  // NIT-3: flag a pasted Heir_Recovery_Kit live, not just on submit.
                  setPasteErr(
                    detectSensitiveRecoveryKitJson(v)
                      ? 'Heir_Recovery_Kit detected (secret fields) — paste the QKP1 transaction JSON instead.'
                      : null,
                  )
                }}
                placeholder='{"inputBytes": "UVBQMQ...", ...}'
              />
              {pasteErr && <span className="text-xs text-red-400">{pasteErr}</span>}
              <button
                type="button"
                className="self-start rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300 hover:bg-slate-700"
                onClick={applyPastedTx}
              >
                Use pasted tx
              </button>
            </div>
          </div>
        )}

        {/* window mode + build */}
        <div className="flex flex-col gap-2">
          <span className="text-xs text-slate-400">Target window</span>
          <div className="flex gap-2">
            {(
              [
                ['safety', 'Auto-Retry Safety Window (Recommended)'],
                ['single', 'Single Time Slot (~4–8 min)'],
              ] as const
            ).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                className={`flex-1 rounded-lg border px-3 py-2 text-[11px] font-semibold ${
                  windowMode === id
                    ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
                onClick={() => setWindowMode(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={building}
            className="rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
            onClick={onBuildClick}
          >
            {building ? 'Building…' : 'Build Unsigned QR'}
          </button>
          {buildErr && (
            <span className="rounded-lg border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-300">
              {buildErr}
            </span>
          )}
        </div>

        {built && (
          <div className="flex flex-col gap-3 rounded-xl border border-slate-700 bg-slate-950 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-emerald-300">
                Unsigned bundle ready — {built.byteLength} bytes, transport:{' '}
                {built.transport === 'qr-ok' ? 'QR ✓' : 'file (too big for QR)'}
              </span>
              {built.demo && (
                <span className="rounded-full border border-purple-500/40 bg-purple-500/10 px-2 py-0.5 text-[10px] font-semibold text-purple-300">
                  PRACTICE
                </span>
              )}
            </div>
            <QrDisplay
              data={built.json}
              caption="Scan this with the offline Signer"
              downloadName="qairgap-unsigned.qubic-unsigned.json"
              downloadLabel="Download .qubic-unsigned.json"
            />
            {countdown && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-slate-400">
                  {countdown.expired
                    ? 'Target tick reached — sign & broadcast now.'
                    : `Target tick #${built.targetTicks[0]?.toLocaleString()} in ~${countdown.remaining.toLocaleString()} ticks (~${Math.ceil(countdown.minSec / 60)}–${Math.ceil(countdown.maxSec / 60)} min)`}
                </span>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-emerald-500 transition-all"
                    style={{
                      width: countdown.expired
                        ? '100%'
                        : `${countdownProgressPct(built.liveTickAtBuild, tickSnap?.tick ?? built.liveTickAtBuild, built.targetTicks[0]!)}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* ---- step 3/4: send & track ---- */}
      <BroadcastPanel
        client={client}
        netCode={netCode}
        rpcUrl={settings.primaryRpcUrl}
        expectedBaseB64={built?.baseB64}
        practiceMode={practiceMode}
      />

      <footer className="pb-6 text-center text-[11px] text-slate-500">
        QAirgap Watch — zero secrets, public addresses only. Weak-seed lookup:{' '}
        <a
          className="text-emerald-400 hover:underline"
          href="https://weak-seed-reclaim.qubic.org"
          rel="noreferrer"
        >
          weak-seed-reclaim.qubic.org
        </a>{' '}
        (deadline May 1, 2027)
      </footer>

      {/* >= 50% confirmation modal */}
      {confirmBigOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-amber-500/40 bg-slate-900 p-4">
            <h3 className="text-sm font-bold text-amber-300">Big transfer</h3>
            <p className="text-xs text-slate-300">
              This is <strong>≥ 50% of the watched balance</strong> ({amountQu !== null && balance ? formatQu(amountQu) : ''}{' '}
              of {balance ? formatQu(balance.balanceQu) : ''}). Continue?
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white hover:bg-amber-500"
                onClick={() => {
                  setConfirmBigOpen(false)
                  void doBuild()
                }}
              >
                Yes, build it
              </button>
              <button
                type="button"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-300"
                onClick={() => setConfirmBigOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}