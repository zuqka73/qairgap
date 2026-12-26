/**
 * QAirgap Watch — Step 3/4: Send & Track card (spec §12.3, §3.1 state machine).
 *
 * Scan signed QR -> verify -> gate (network/session/duplicate acks) -> broadcast
 * EXACTLY ONE eligibility-checked variant -> archive-gated tracking -> Confirmed
 * (explorer link + QAirgapReceiptV1 download) / Failed On-Chain / safe failover.
 *
 * Hard rules (adversarial review C3, all fixed here):
 *  - BLOCKER-1: ONE variant per Send (earliest `ready` unattempted); paid transfers
 *    snapshot `beforeBal` before broadcast; tracking stops at first confirmation.
 *  - BLOCKER-2: failover loop mutates `attempted` synchronously, carries an in-flight
 *    mutex, marks missed variants terminal, gates on `archiverTick >= v.tick` (the
 *    core engine's own guard — no extra +60), and never cascades past live variants.
 *  - BLOCKER-4: `demo: true` bundles NEVER broadcast — DEMO_COMPLETE terminal state.
 *  - MAJOR-1: paid failover wires beforeBal/afterBal into evaluateFailoverSafety;
 *    manual-confirm modal has a real "Send Slot N Now" button.
 *  - MAJOR-3: full From/To rendered; session/network mismatch require explicit acks.
 *  - MINOR-5: uncertain network failures record the attempt and keep tracking
 *    (BROADCAST_UNCERTAIN, P1-4); receipt carries QAirgapReceiptV1 fields.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { k12Hash } from '../core/k12'
import { base64ToBytes, bytesToHex } from '../core/encoding'
import { parseAndVerifySignedBundle, type ParseSignedResult } from '../core/bundle-schema'
import type { QAirgapNetworkCode } from '../core/bundle-schema'
import {
  evaluateFailoverSafety,
  evaluateVariantEligibility,
  type BalanceSpendSnapshot,
} from '../core/tick-lead'
import { assembleSignedTx, cloneUnsignedTxWithTick } from '../core/tx-codec'
import type { AccountBalanceSnapshot, QairgapRpcClient } from '../net/rpc-client'
import { formatQu, transactionIdFromBytes } from '../net/rpc-helpers'
import {
  getBroadcastRecord,
  markBroadcastAttempt,
  type BroadcastAttemptRecord,
} from '../net/dedup-store'
import { QrScannerModal } from '../shared-ui/QrScannerModal'

type VariantState =
  | 'pending'
  | 'broadcasting'
  | 'waiting-tick'
  | 'waiting-archive'
  | 'missed'
  | 'confirmed'
  | 'failed'

type Phase = 'idle' | 'scanned' | 'tracking' | 'demo-complete' | 'confirmed' | 'failed' | 'halted'

interface VariantTrack {
  tick: number
  txId: string
  amountQu: bigint
  isSelfTransfer: boolean
  src: string
  dst: string
  inputType: number
  inputBytes: Uint8Array
  signature64: Uint8Array
  rawSignedBytes: Uint8Array
  state: VariantState
  record: BroadcastAttemptRecord | null
}

interface ManualFailover {
  nextTick: number
  nextTxId: string
  summary: string | null
}

export interface BroadcastPanelProps {
  client: QairgapRpcClient
  netCode: QAirgapNetworkCode
  rpcUrl: string
  /** Base unsigned tx (b64) of the bundle just built — enables session-match check. */
  expectedBaseB64?: string | undefined
  practiceMode: boolean
}

const POLL_MS = 5_000
const EXPLORER_TX = 'https://explorer.qubic.org/network/tx/'

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** True for transient failures where the node MAY still have accepted the tx (P1-4). */
function isUncertainBroadcastError(message: string): boolean {
  return /HTTP 5\d\d|failed to fetch|networkerror|timeout|etimedout|econnrefused|econnreset|socket/i.test(
    message,
  )
}

function toSpendSnapshot(b: AccountBalanceSnapshot): BalanceSpendSnapshot {
  return {
    tick: b.tick,
    outgoingAmountQu: b.outgoingAmountQu,
    numberOfOutgoingTransfers: b.numberOfOutgoingTransfers ?? 0,
    ...(b.latestOutgoingTransferTick !== undefined
      ? { latestOutgoingTransferTick: b.latestOutgoingTransferTick }
      : {}),
  }
}

export function BroadcastPanel(props: BroadcastPanelProps) {
  const { client, netCode, rpcUrl, expectedBaseB64 } = props
  const [scanOpen, setScanOpen] = useState(false)
  const [parsed, setParsed] = useState<ParseSignedResult | null>(null)
  const [parseErr, setParseErr] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [variants, setVariants] = useState<VariantTrack[]>([])
  const [statusLine, setStatusLine] = useState<string | null>(null)
  const [failoverNotice, setFailoverNotice] = useState<string | null>(null)
  const [manualFailover, setManualFailover] = useState<ManualFailover | null>(null)
  const [riskyConfirm, setRiskyConfirm] = useState<{ txId: string; reason: string } | null>(null)
  const [receiptJson, setReceiptJson] = useState<string | null>(null)
  const [netAck, setNetAck] = useState(false)
  const [sessionAck, setSessionAck] = useState(false)
  const [dupAck, setDupAck] = useState(false)

  const variantsRef = useRef<VariantTrack[]>([])
  variantsRef.current = variants
  const attemptedRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef(false)
  const activeTxIdRef = useRef<string | null>(null)
  const beforeBalRef = useRef<BalanceSpendSnapshot | null>(null)
  const endpointUsedRef = useRef<string>('')
  const lastEpochRef = useRef<number>(0)
  const phaseRef = useRef<Phase>('idle')
  phaseRef.current = phase

  const netMismatch = parsed !== null && parsed.bundle.net !== netCode
  const hardNetMismatch =
    netMismatch &&
    ((parsed?.bundle.net === 'm' && netCode === 't') || (parsed?.bundle.net === 't' && netCode === 'm'))
  const sessionMismatch = parsed !== null && parsed.matchesActiveSession === false
  const duplicateRecords = useMemo(
    () =>
      parsed
        ? parsed.expandedSignedTxs.map((v) => getBroadcastRecord(v.txId)).filter((r) => r !== null)
        : [],
    [parsed],
  )

  const gatesOpen =
    (!hardNetMismatch || netAck) && (!sessionMismatch || sessionAck) && (duplicateRecords.length === 0 || dupAck)

  // ---- scan -> verify ------------------------------------------------------------
  const onScanResult = useCallback(
    async (text: string) => {
      setScanOpen(false)
      setParseErr(null)
      setNetAck(false)
      setSessionAck(false)
      setDupAck(false)
      setManualFailover(null)
      setRiskyConfirm(null)
      setFailoverNotice(null)
      setReceiptJson(null)
      beforeBalRef.current = null
      endpointUsedRef.current = ''
      activeTxIdRef.current = null
      attemptedRef.current = new Set()
      try {
        const result = await parseAndVerifySignedBundle(text, expectedBaseB64)
        setParsed(result)
        const tracks: VariantTrack[] = result.expandedSignedTxs.map((v) => ({
          tick: v.tick,
          txId: v.txId,
          amountQu: v.decoded.amountQu,
          isSelfTransfer: v.decoded.sourceIdentity === v.decoded.destinationIdentity,
          src: v.decoded.sourceIdentity,
          dst: v.decoded.destinationIdentity,
          inputType: v.decoded.inputType,
          inputBytes: v.decoded.inputBytes,
          signature64: v.decoded.signature64,
          rawSignedBytes: v.decoded.rawSignedBytes,
          state: 'pending' as VariantState,
          record: getBroadcastRecord(v.txId),
        }))
        setVariants(tracks)
        // BLOCKER-4: demo bundles NEVER broadcast — terminal practice state.
        setPhase(result.bundle.demo ? 'demo-complete' : 'scanned')
      } catch (e) {
        setParsed(null)
        setParseErr(errMsg(e))
        setPhase('idle')
      }
    },
    [expectedBaseB64],
  )

  // ---- broadcast ONE variant -------------------------------------------------------
  const setVariantState = useCallback((txId: string, state: VariantState) => {
    setVariants((prev) => prev.map((x) => (x.txId === txId ? { ...x, state } : x)))
  }, [])

  /**
   * Broadcasts one variant. Returns 'ok' | 'uncertain' (node may have accepted —
   * keep tracking per P1-4) | 'failed' (definite rejection — safe to retry).
   * The attempt is recorded BEFORE the call so a crash mid-flight still dedups.
   */
  const broadcastVariant = useCallback(
    async (v: VariantTrack): Promise<'ok' | 'uncertain' | 'failed'> => {
      if (!parsed) return 'failed'
      setVariantState(v.txId, 'broadcasting')
      const rec = markBroadcastAttempt(v.txId, v.tick, v.amountQu)
      attemptedRef.current.add(v.txId)
      setVariants((prev) => prev.map((x) => (x.txId === v.txId ? { ...x, record: rec } : x)))
      try {
        const baseUnsigned = base64ToBytes(parsed.bundle.b)
        const sig = parsed.bundle.sigs.find((s) => s.t === v.tick)
        if (!sig) throw new Error(`no signature for tick ${v.tick}`)
        const variantUnsigned = cloneUnsignedTxWithTick(baseUnsigned, v.tick)
        const signedTx = assembleSignedTx(variantUnsigned, base64ToBytes(sig.s))
        // Byte-exactness guard: recomputed txId must equal the verifier's txId.
        const recomputed = await transactionIdFromBytes(signedTx)
        if (recomputed !== v.txId) {
          throw new Error(`txId mismatch for tick ${v.tick}: recomputed ${recomputed}`)
        }
        const receipt = await client.broadcastTransaction(signedTx)
        endpointUsedRef.current = receipt.endpointUsed
        setVariantState(v.txId, 'waiting-tick')
        return 'ok'
      } catch (e) {
        const msg = errMsg(e)
        setStatusLine(`Broadcast error (tick ${v.tick}): ${msg}`)
        if (isUncertainBroadcastError(msg)) {
          // P1-4 BROADCAST_UNCERTAIN: node may have accepted — track it anyway.
          setVariantState(v.txId, 'waiting-tick')
          return 'uncertain'
        }
        setVariantState(v.txId, 'pending')
        return 'failed'
      }
    },
    [client, parsed, setVariantState],
  )

  const buildReceipt = useCallback(
    async (confirmed: VariantTrack): Promise<string> => {
      const k12 = await k12Hash(confirmed.rawSignedBytes, 32)
      return JSON.stringify(
        {
          schema: 'QAirgapReceiptV1',
          confirmedAt: new Date().toISOString(),
          confirmedEpoch: lastEpochRef.current,
          network: netCode,
          transactions: [
            {
              tick: confirmed.tick,
              txId: confirmed.txId,
              amountQu: confirmed.amountQu.toString(),
              sourceIdentity: confirmed.src,
              destinationIdentity: confirmed.dst,
              inputType: confirmed.inputType,
              inputSize: confirmed.inputBytes.length,
              inputDataHex: bytesToHex(confirmed.inputBytes),
              signatureHex: bytesToHex(confirmed.signature64),
              signedTxK12Hex: bytesToHex(k12),
              moneyFlew: true,
              endpointUsed: endpointUsedRef.current,
              attempts: confirmed.record?.attempts ?? 1,
              explorerUrl: `${EXPLORER_TX}${confirmed.txId}`,
            },
          ],
        },
        null,
        2,
      )
    },
    [netCode],
  )

  const beginTracking = useCallback(
    async (selected: VariantTrack, opts: { skipEligibility?: boolean } = {}) => {
      if (!opts.skipEligibility) {
        // BLOCKER-1: eligibility gate on a FRESH live tick before any broadcast.
        try {
          const snap = await client.getTickSnapshot()
          lastEpochRef.current = snap.epoch
          const elig = evaluateVariantEligibility({
            targetTick: selected.tick,
            freshLiveTick: snap.tick,
            net: netCode,
            ...(rpcUrl !== '' ? { rpcUrl } : {}),
          })
          if (elig.status === 'expired') {
            setStatusLine(`Variant at tick ${selected.tick} expired: ${elig.reason}`)
            return
          }
          if (elig.status === 'too-close-risky') {
            setRiskyConfirm({ txId: selected.txId, reason: elig.warning })
            return
          }
        } catch (e) {
          setStatusLine(`Could not fetch fresh tick: ${errMsg(e)}`)
          return
        }
      }
      // MAJOR-1: paid / non-self transfers snapshot the balance BEFORE broadcast so
      // failover has a provable baseline (evaluateFailoverSafety requires it).
      const needsBalanceProof = selected.amountQu > 0n || !selected.isSelfTransfer
      if (needsBalanceProof && beforeBalRef.current === null) {
        try {
          const bal = await client.getBalance(selected.src)
          beforeBalRef.current = toSpendSnapshot(bal)
        } catch {
          // Balance unreachable: failover will conservatively wait-for-archiver.
        }
      }
      const result = await broadcastVariant(selected)
      activeTxIdRef.current = selected.txId
      setPhase('tracking')
      setStatusLine(result === 'failed' ? 'Broadcast rejected — see error above.' : 'Waiting for tick…')
    },
    [broadcastVariant, client, netCode, rpcUrl],
  )

  const onSendClick = useCallback(async () => {
    if (!parsed || !gatesOpen) return
    const current = variantsRef.current
    const unattempted = current.filter((v) => !attemptedRef.current.has(v.txId))
    if (unattempted.length === 0) {
      setStatusLine('All variants already broadcast — wait for confirmation or rebuild.')
      return
    }
    let freshTick = 0
    try {
      const snap = await client.getTickSnapshot()
      freshTick = snap.tick
      lastEpochRef.current = snap.epoch
    } catch {
      setStatusLine('Could not fetch fresh tick — retry Send.')
      return
    }
    // Pick the earliest ready unattempted variant; too-close-risky needs explicit ack.
    let selection: VariantTrack | null = null
    let risky: VariantTrack | null = null
    for (const v of unattempted) {
      const elig = evaluateVariantEligibility({
        targetTick: v.tick,
        freshLiveTick: freshTick,
        net: netCode,
        ...(rpcUrl !== '' ? { rpcUrl } : {}),
      })
      if (elig.status === 'ready' && !selection) selection = v
      else if (elig.status === 'too-close-risky' && !risky) risky = v
    }
    if (selection) {
      await beginTracking(selection)
    } else if (risky) {
      setRiskyConfirm({ txId: risky.txId, reason: 'target tick is very close — inclusion may be late' })
    } else {
      setStatusLine('All remaining variants expired — rebuild with a fresh tick.')
    }
  }, [beginTracking, client, gatesOpen, netCode, parsed, rpcUrl])

  // ---- tracking loop (single active variant, mutex-protected) ----------------------
  useEffect(() => {
    if (phase !== 'tracking') return
    let stopped = false

    async function pollOnce() {
      if (stopped || inFlightRef.current || phaseRef.current !== 'tracking') return
      inFlightRef.current = true
      try {
        const activeTxId = activeTxIdRef.current
        if (!activeTxId) return
        const current = variantsRef.current
        const active = current.find((v) => v.txId === activeTxId)
        if (
          !active ||
          active.state === 'confirmed' ||
          active.state === 'failed' ||
          active.state === 'missed'
        ) {
          return
        }

        let liveTick: number | null = null
        let archiverTick: number | null = null
        try {
          const snap = await client.getTickSnapshot()
          liveTick = snap.tick
          lastEpochRef.current = snap.epoch
        } catch {
          /* keep null */
        }
        try {
          const arch = await client.getLastProcessedTick()
          archiverTick = arch.tickNumber
        } catch {
          /* archive may lag */
        }

        const tx = await client.getTransactionByHash(active.txId).catch(() => null)

        // Spec §3.1 confirmation logic:
        //  - 0-Qu found at its tick => confirmed (moneyFlew irrelevant)
        //  - >0 Qu found + moneyFlew===true => confirmed
        //  - >0 Qu found + moneyFlew===false => failed on-chain (terminal for the send)
        //  - >0 Qu found + moneyFlew===null => keep waiting (archive unfinalized)
        if (tx && tx.tickNumber === active.tick) {
          if (active.amountQu === 0n || tx.moneyFlew === true) {
            setVariantState(active.txId, 'confirmed')
            activeTxIdRef.current = null
            setPhase('confirmed')
            setStatusLine('Confirmed on-chain!')
            setReceiptJson(await buildReceipt(active))
            return
          }
          if (tx.moneyFlew === false) {
            setVariantState(active.txId, 'failed')
            activeTxIdRef.current = null
            setPhase('failed')
            setStatusLine('Failed on-chain (moneyFlew=false) — balance or fee problem; nothing will move.')
            return
          }
          // moneyFlew === null, >0 Qu: archived but unfinalized — keep waiting.
          setVariantState(active.txId, 'waiting-archive')
          setStatusLine('Found in archive, awaiting finalization…')
          return
        }

        if (!tx) {
          if (liveTick !== null && liveTick < active.tick) {
            setVariantState(active.txId, 'waiting-tick')
            setStatusLine(`Waiting for tick ${active.tick.toLocaleString()}…`)
            return
          }
          // BLOCKER-2 fix: gate on the core engine's own guard — NO extra +60.
          if (archiverTick !== null && archiverTick >= active.tick) {
            let afterBal: BalanceSpendSnapshot | undefined
            if (beforeBalRef.current && (active.amountQu > 0n || !active.isSelfTransfer)) {
              try {
                const bal = await client.getBalance(active.src)
                afterBal = toSpendSnapshot(bal)
              } catch {
                /* leave undefined: decision degrades to wait-for-archiver */
              }
            }
            const decision = evaluateFailoverSafety({
              failedVariantTick: active.tick,
              archiverProcessedTick: archiverTick,
              txRecord: null,
              amountQu: active.amountQu,
              isSelfTransfer: active.isSelfTransfer,
              ...(beforeBalRef.current ? { beforeBal: beforeBalRef.current } : {}),
              ...(afterBal ? { afterBal } : {}),
              variants: current.map((x) => ({ tick: x.tick, txId: x.txId })),
              attemptedTxIds: attemptedRef.current,
              freshLiveTick: liveTick ?? active.tick,
              net: netCode,
              ...(rpcUrl !== '' ? { rpcUrl } : {}),
            })
            if (decision.action === 'auto-failover-0qu') {
              const next = current.find(
                (x) => x.txId === decision.nextTxId && !attemptedRef.current.has(x.txId),
              )
              setVariantState(active.txId, 'missed')
              if (next) {
                setFailoverNotice(
                  `Archive passed tick ${active.tick} without inclusion — auto re-broadcasting 0-Qu slot at tick ${decision.nextTick} (feeless, idempotent).`,
                )
                activeTxIdRef.current = next.txId
                const result = await broadcastVariant(next)
                if (result === 'failed') {
                  setStatusLine('Failover broadcast rejected — see error above.')
                }
              } else {
                setStatusLine(`Failover decided but slot ${decision.nextTick} unavailable.`)
              }
              return
            }
            if (decision.action === 'require-manual-confirm') {
              setVariantState(active.txId, 'missed')
              setManualFailover({
                nextTick: decision.nextTick,
                nextTxId: decision.nextTxId,
                summary: decision.balanceProofSummary ?? null,
              })
              return
            }
            if (decision.action === 'halt-balance-changed' || decision.action === 'halt-no-variants') {
              setVariantState(active.txId, 'missed')
              activeTxIdRef.current = null
              setPhase('halted')
              setStatusLine(`Halted: ${decision.reason}`)
              return
            }
            setVariantState(active.txId, 'waiting-archive')
            setStatusLine('Archive lagging behind live tick — waiting…')
            return
          }
          setVariantState(active.txId, 'waiting-archive')
          setStatusLine('Waiting for archive confirmation…')
          return
        }
      } catch (e) {
        setStatusLine(`Poll error: ${errMsg(e)}`)
      } finally {
        inFlightRef.current = false
      }
    }

    void pollOnce()
    const timer = window.setInterval(() => void pollOnce(), POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [phase, client, netCode, rpcUrl, broadcastVariant, buildReceipt, setVariantState])

  const downloadReceipt = useCallback(() => {
    if (!receiptJson) return
    const blob = new Blob([receiptJson], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'qairgap-receipt.json'
    a.click()
    URL.revokeObjectURL(url)
  }, [receiptJson])

  const summaryRows = useMemo(() => {
    if (!parsed) return []
    return parsed.expandedSignedTxs.map((v) => ({
      tick: v.tick,
      txId: v.txId,
      amount: formatQu(v.decoded.amountQu),
      src: v.decoded.sourceIdentity,
      dst: v.decoded.destinationIdentity,
      inputType: v.decoded.inputType,
    }))
  }, [parsed])

  const activeVariant = variants.find((v) => v.txId === activeTxIdRef.current) ?? null

  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900 p-4">
      <h2 className="text-sm font-bold uppercase tracking-wide text-slate-400">
        Step 3/4 — Scan signed QR, send &amp; track
      </h2>

      <button
        type="button"
        className="rounded-xl bg-sky-600 px-4 py-3 text-sm font-bold text-white hover:bg-sky-500"
        onClick={() => setScanOpen(true)}
      >
        Scan Signed QR
      </button>

      {parseErr && (
        <span className="rounded-lg border border-red-500/40 bg-red-500/10 p-2 text-xs text-red-300">
          {parseErr}
        </span>
      )}

      <QrScannerModal
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        onScanResult={(text) => void onScanResult(text)}
        acceptLabel="signed bundle"
      />

      {/* ---- DEMO COMPLETE (BLOCKER-4): demo bundles never broadcast ---- */}
      {phase === 'demo-complete' && parsed && (
        <div className="flex flex-col gap-2 rounded-xl border border-purple-500/40 bg-purple-500/10 p-4">
          <span className="text-sm font-bold text-purple-200">
            PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)
          </span>
          <span className="text-xs text-purple-300">
            Parsed and verified against the demo seed. Tick{' '}
            {parsed.expandedSignedTxs[0]?.tick.toLocaleString()} is a fixed practice tick — the bundle
            was never broadcastable. Practice run complete. Build a real bundle (Practice Mode off) to
            send on-chain.
          </span>
        </div>
      )}

      {parsed && phase !== 'demo-complete' && (
        <div className="flex flex-col gap-2 rounded-xl border border-slate-700 bg-slate-950 p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-emerald-300">Signed bundle verified ✓</span>
            {hardNetMismatch && (
              <label className="flex items-center gap-1 rounded-full border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                <input
                  type="checkbox"
                  checked={netAck}
                  onChange={(e) => setNetAck(e.target.checked)}
                  className="h-3 w-3"
                />
                NETWORK MISMATCH (bundle {parsed.bundle.net} ≠ app {netCode}) — Qubic has no chain ID, I
                accept cross-network replay risk
              </label>
            )}
            {!hardNetMismatch && netMismatch && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                NETWORK MISMATCH (bundle {parsed.bundle.net} ≠ app {netCode})
              </span>
            )}
            {sessionMismatch && (
              <label className="flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                <input
                  type="checkbox"
                  checked={sessionAck}
                  onChange={(e) => setSessionAck(e.target.checked)}
                  className="h-3 w-3"
                />
                NOT THE BUNDLE BUILT THIS SESSION — I verified From/To/amount below
              </label>
            )}
            {duplicateRecords.length > 0 && (
              <label className="flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                <input
                  type="checkbox"
                  checked={dupAck}
                  onChange={(e) => setDupAck(e.target.checked)}
                  className="h-3 w-3"
                />
                DUPLICATE: {duplicateRecords.length} variant(s) broadcast before — I want to re-broadcast
              </label>
            )}
          </div>

          {/* MAJOR-3: full From/To rendering */}
          <div className="flex flex-col gap-1">
            {summaryRows.map((row) => (
              <div
                key={row.txId}
                className="flex flex-col gap-1 rounded-lg border border-slate-800 bg-slate-900 p-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-slate-300">
                    tick {row.tick.toLocaleString()} • {row.amount}
                    {row.src === row.dst ? ' (self)' : ''} • inputType {row.inputType}
                  </span>
                  <span className="font-mono text-slate-500" title={row.txId}>
                    {row.txId.slice(0, 12)}…{row.txId.slice(-6)}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-0.5 font-mono text-[10px] text-slate-400">
                  <span className="break-all">
                    <span className="text-slate-600">From:</span> {row.src}
                  </span>
                  <span className="break-all">
                    <span className="text-slate-600">To:</span> {row.dst}
                  </span>
                </div>
              </div>
            ))}
          </div>

          {phase === 'scanned' && (
            <button
              type="button"
              disabled={!gatesOpen}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
              onClick={() => void onSendClick()}
            >
              Send to Qubic Network
            </button>
          )}

          {(phase === 'tracking' || phase === 'confirmed' || phase === 'failed' || phase === 'halted') && (
            <div className="flex flex-col gap-2">
              {statusLine && (
                <div className="flex items-center gap-2 text-xs text-slate-300">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      phase === 'confirmed'
                        ? 'bg-emerald-400'
                        : phase === 'failed' || phase === 'halted'
                          ? 'bg-red-500'
                          : 'bg-amber-400 animate-pulse'
                    }`}
                  />
                  {statusLine}
                </div>
              )}
              {failoverNotice && (
                <span className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                  {failoverNotice}
                </span>
              )}
              {activeVariant && phase === 'tracking' && (
                <span className="text-[11px] text-slate-500">
                  Active slot: tick {activeVariant.tick.toLocaleString()} (
                  {formatQu(activeVariant.amountQu)}) — state: {activeVariant.state.replace(/-/g, ' ')}
                </span>
              )}

              <div className="flex flex-col gap-1">
                {variants.map((v) => (
                  <div
                    key={v.txId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 p-2 text-[11px]"
                  >
                    <span className="font-mono text-slate-400">
                      tick {v.tick.toLocaleString()} • {formatQu(v.amountQu)}
                      {v.record && v.record.attempts > 1 ? ` • attempt ${v.record.attempts}` : ''}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        v.state === 'confirmed'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : v.state === 'failed'
                            ? 'bg-red-500/15 text-red-300'
                            : v.state === 'broadcasting'
                              ? 'bg-sky-500/15 text-sky-300'
                              : v.state === 'missed'
                                ? 'bg-slate-700 text-slate-400 line-through'
                                : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {v.state.replace(/-/g, ' ')}
                    </span>
                    {v.state === 'confirmed' && (
                      <a
                        className="text-emerald-400 hover:underline"
                        href={`${EXPLORER_TX}${v.txId}`}
                        rel="noreferrer"
                        target="_blank"
                      >
                        explorer ↗
                      </a>
                    )}
                  </div>
                ))}
              </div>

              {phase === 'confirmed' && receiptJson && (
                <button
                  type="button"
                  className="self-start rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300"
                  onClick={downloadReceipt}
                >
                  Download Receipt (.json)
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* risky-variant confirmation (too-close-risky, explicit ack required) */}
      {riskyConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-amber-500/40 bg-slate-900 p-4">
            <h3 className="text-sm font-bold text-amber-300">Target tick very close</h3>
            <p className="text-xs text-slate-300">
              {riskyConfirm.reason}. Inclusion may be late or miss entirely.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white"
                onClick={() => {
                  const v = variantsRef.current.find((x) => x.txId === riskyConfirm.txId)
                  setRiskyConfirm(null)
                  if (v) void beginTracking(v, { skipEligibility: true })
                }}
              >
                Send anyway
              </button>
              <button
                type="button"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-300"
                onClick={() => setRiskyConfirm(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MAJOR-1: manual failover confirm with a REAL send button */}
      {manualFailover && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-amber-500/40 bg-slate-900 p-4">
            <h3 className="text-sm font-bold text-amber-300">Manual failover required</h3>
            <p className="text-xs text-slate-300">
              The archive proved the slot at tick missed, and the amount is &gt; 0 Qu. QAirgap never
              auto-broadcasts a paid transfer twice — verify the balance did NOT move, then send the next
              safety-net slot (tick {manualFailover.nextTick.toLocaleString()}).
            </p>
            {manualFailover.summary && (
              <p className="rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-[10px] text-slate-400">
                {manualFailover.summary}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white"
                onClick={() => {
                  const next = variantsRef.current.find((x) => x.txId === manualFailover.nextTxId)
                  setManualFailover(null)
                  if (next) {
                    setFailoverNotice(
                      `Manual failover: broadcasting slot at tick ${manualFailover.nextTick}.`,
                    )
                    void beginTracking(next, { skipEligibility: true })
                  }
                }}
              >
                Send Slot {manualFailover.nextTick.toLocaleString()} Now
              </button>
              <button
                type="button"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-300"
                onClick={() => setManualFailover(null)}
              >
                Not yet
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}