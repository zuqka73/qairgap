/**
 * QAirgap Watch — Step 3/4: Send & Track card (spec §12.3).
 *
 * Scan signed QR (photo / live camera / file / paste) -> verify SchnorrQ sigs +
 * session match -> plain-English summary -> broadcast every tick variant ->
 * archive-gated polling -> Confirmed (explorer link + receipt download) /
 * Failed On-Chain / archive-verified safe failover (P0-1 lock via
 * core/tick-lead evaluateFailoverSafety).
 *
 * Broadcast path is byte-exact: the signed bundle's base unsigned tx is cloned
 * per variant tick and the variant signature appended (assembleSignedTx); the
 * resulting txId must equal the verifier's computed txId or we abort.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { parseAndVerifySignedBundle, type ParseSignedResult } from '../core/bundle-schema'
import type { QAirgapNetworkCode } from '../core/bundle-schema'
import { evaluateFailoverSafety } from '../core/tick-lead'
import { assembleSignedTx, cloneUnsignedTxWithTick } from '../core/tx-codec'
import { base64ToBytes } from '../core/encoding'
import {
  markBroadcastAttempt,
  getBroadcastRecord,
  type BroadcastAttemptRecord,
} from '../net/dedup-store'
import type { QairgapRpcClient } from '../net/rpc-client'
import { formatQu, transactionIdFromBytes } from '../net/rpc-helpers'
import { QrScannerModal } from '../shared-ui/QrScannerModal'

type VariantState =
  | 'pending'
  | 'broadcasting'
  | 'waiting-tick'
  | 'waiting-archive'
  | 'confirmed'
  | 'failed'
  | 'missed-awaiting-failover'

interface VariantTrack {
  tick: number
  txId: string
  amountQu: bigint
  isSelfTransfer: boolean
  state: VariantState
  record: BroadcastAttemptRecord | null
}

type Phase = 'idle' | 'scanned' | 'tracking' | 'confirmed' | 'failed' | 'halted'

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

export function BroadcastPanel(props: BroadcastPanelProps) {
  const { client, netCode, rpcUrl, expectedBaseB64, practiceMode } = props
  const [scanOpen, setScanOpen] = useState(false)
  const [parsed, setParsed] = useState<ParseSignedResult | null>(null)
  const [parseErr, setParseErr] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [variants, setVariants] = useState<VariantTrack[]>([])
  const [statusLine, setStatusLine] = useState<string | null>(null)
  const [failoverNotice, setFailoverNotice] = useState<string | null>(null)
  const [manualConfirmOpen, setManualConfirmOpen] = useState(false)
  const [receiptJson, setReceiptJson] = useState<string | null>(null)
  const pollTimer = useRef<number | null>(null)
  const variantsRef = useRef<VariantTrack[]>([])
  variantsRef.current = variants

  const netMismatch = parsed !== null && parsed.bundle.net !== netCode
  const sessionMismatch = parsed !== null && parsed.matchesActiveSession === false

  // ---- scan -> verify ------------------------------------------------------------
  const onScanResult = useCallback(
    async (text: string) => {
      setScanOpen(false)
      setParseErr(null)
      try {
        const result = await parseAndVerifySignedBundle(text, expectedBaseB64)
        setParsed(result)
        setPhase('scanned')
        setVariants(
          result.expandedSignedTxs.map((v) => ({
            tick: v.tick,
            txId: v.txId,
            amountQu: v.decoded.amountQu,
            isSelfTransfer: v.decoded.sourceIdentity === v.decoded.destinationIdentity,
            state: 'pending' as VariantState,
            record: getBroadcastRecord(v.txId),
          })),
        )
      } catch (e) {
        setParsed(null)
        setParseErr(errMsg(e))
      }
    },
    [expectedBaseB64],
  )

  // ---- broadcast -------------------------------------------------------------------
  const broadcastVariant = useCallback(
    async (v: VariantTrack): Promise<boolean> => {
      if (!parsed) return false
      try {
        setVariants((prev) =>
          prev.map((x) => (x.txId === v.txId ? { ...x, state: 'broadcasting' } : x)),
        )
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
        await client.broadcastTransaction(signedTx)
        const rec = markBroadcastAttempt(v.txId, v.tick, v.amountQu)
        setVariants((prev) =>
          prev.map((x) => (x.txId === v.txId ? { ...x, state: 'waiting-tick', record: rec } : x)),
        )
        return true
      } catch (e) {
        setStatusLine(`Broadcast error (tick ${v.tick}): ${errMsg(e)}`)
        return false
      }
    },
    [client, parsed],
  )

  const onSendClick = useCallback(async () => {
    if (!parsed || variants.length === 0) return
    setPhase('tracking')
    setStatusLine('Broadcasting variants…')
    let anyOk = false
    for (const v of variantsRef.current) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await broadcastVariant(v)
      anyOk = anyOk || ok
    }
    setStatusLine(anyOk ? 'Waiting for tick…' : 'Broadcast failed on all endpoints.')
    if (!anyOk) setPhase('failed')
  }, [broadcastVariant, parsed, variants.length])

  // ---- tracking loop ---------------------------------------------------------------
  useEffect(() => {
    if (phase !== 'tracking') return
    let stopped = false

    const poll = async () => {
      if (stopped) return
      try {
        // Fresh live tick + archive position for this cycle.
        let liveTick: number | null = null
        let archiverTick: number | null = null
        try {
          const snap = await client.getTickSnapshot()
          liveTick = snap.tick
        } catch {
          /* keep null; fall back to variant logic */
        }
        try {
          const arch = await client.getLastProcessedTick()
          archiverTick = arch.tickNumber
        } catch {
          /* archive may lag; failover simply waits */
        }

        const current = variantsRef.current
        const attempted = new Set(current.filter((v) => v.record).map((v) => v.txId))
        let allDone = true
        let anyConfirmed = false
        let anyFailed = false

        for (const v of current) {
          if (v.state === 'confirmed' || v.state === 'failed') {
            anyConfirmed = anyConfirmed || v.state === 'confirmed'
            anyFailed = anyFailed || v.state === 'failed'
            continue
          }
          allDone = false
          // eslint-disable-next-line no-await-in-loop
          const tx = await client.getTransactionByHash(v.txId).catch(() => null)
          if (tx && tx.moneyFlew === true) {
            anyConfirmed = true
            setVariants((prev) =>
              prev.map((x) => (x.txId === v.txId ? { ...x, state: 'confirmed' } : x)),
            )
            continue
          }
          if (tx && tx.moneyFlew === false) {
            anyFailed = true
            setVariants((prev) =>
              prev.map((x) => (x.txId === v.txId ? { ...x, state: 'failed' } : x)),
            )
            continue
          }
          // Not archived yet.
          if (liveTick !== null && liveTick < v.tick) {
            setVariants((prev) =>
              prev.map((x) => (x.txId === v.txId ? { ...x, state: 'waiting-tick' } : x)),
            )
            continue
          }
          // Target tick passed — wait for the archive to prove it, then failover.
          if (archiverTick !== null && archiverTick >= v.tick + 60) {
            const decision = evaluateFailoverSafety({
              failedVariantTick: v.tick,
              archiverProcessedTick: archiverTick,
              txRecord: tx
                ? { tickNumber: tx.tickNumber, moneyFlew: tx.moneyFlew, txId: tx.hash }
                : null,
              amountQu: v.amountQu,
              isSelfTransfer: v.isSelfTransfer,
              variants: current.map((x) => ({ tick: x.tick, txId: x.txId })),
              attemptedTxIds: attempted,
              freshLiveTick: liveTick ?? v.tick,
              net: netCode,
              ...(rpcUrl !== '' ? { rpcUrl } : {}),
            })
            if (decision.action === 'auto-failover-0qu') {
              const next = current.find(
                (x) => x.tick === decision.nextTick && !attempted.has(x.txId),
              )
              if (next) {
                setFailoverNotice(
                  `Archive passed tick ${v.tick} without inclusion — auto re-broadcasting 0-Qu variant at tick ${decision.nextTick} (feeless, idempotent).`,
                )
                // eslint-disable-next-line no-await-in-loop
                await broadcastVariant(next)
                continue
              }
            }
            if (decision.action === 'require-manual-confirm') {
              setFailoverNotice(
                `Tick ${v.tick} missed and archive proved it. Amount > 0 — manual confirmation required before re-broadcast.`,
              )
              setManualConfirmOpen(true)
              setVariants((prev) =>
                prev.map((x) =>
                  x.txId === v.txId ? { ...x, state: 'missed-awaiting-failover' } : x,
                ),
              )
              continue
            }
            if (decision.action === 'halt-balance-changed' || decision.action === 'halt-no-variants') {
              setPhase('halted')
              setStatusLine(`Halted: ${decision.reason}`)
              return
            }
            // wait-for-archiver
            setVariants((prev) =>
              prev.map((x) =>
                x.txId === v.txId ? { ...x, state: 'waiting-archive' } : x,
              ),
            )
            continue
          }
          setVariants((prev) =>
            prev.map((x) => (x.txId === v.txId ? { ...x, state: 'waiting-archive' } : x)),
          )
        }

        if (allDone) {
          if (anyConfirmed) {
            setPhase('confirmed')
            const confirmed = variantsRef.current.filter((v) => v.state === 'confirmed')
            setStatusLine('Confirmed on-chain!')
            setReceiptJson(
              JSON.stringify(
                {
                  confirmedAt: new Date().toISOString(),
                  network: netCode,
                  transactions: confirmed.map((v) => ({
                    tick: v.tick,
                    txId: v.txId,
                    amountQu: v.amountQu.toString(),
                    explorerUrl: `${EXPLORER_TX}${v.txId}`,
                    attempts: v.record?.attempts ?? 1,
                  })),
                },
                null,
                2,
              ),
            )
          } else if (anyFailed) {
            setPhase('failed')
            setStatusLine('Failed on-chain — see variant states below.')
          }
        } else {
          const waitingTick = variantsRef.current.filter((v) => v.state === 'waiting-tick').length
          const waitingArchive = variantsRef.current.filter(
            (v) => v.state === 'waiting-archive' || v.state === 'missed-awaiting-failover',
          ).length
          setStatusLine(
            waitingTick > 0
              ? `Waiting for tick… (${waitingTick} variant${waitingTick === 1 ? '' : 's'} pending)`
              : `Waiting for archive confirmation… (${waitingArchive} pending)`,
          )
        }
      } catch (e) {
        setStatusLine(`Poll error: ${errMsg(e)}`)
      }
    }

    void poll()
    pollTimer.current = window.setInterval(() => void poll(), POLL_MS)
    return () => {
      stopped = true
      if (pollTimer.current !== null) window.clearInterval(pollTimer.current)
    }
  }, [phase, client, netCode, rpcUrl, broadcastVariant])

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

      {parsed && (
        <div className="flex flex-col gap-2 rounded-xl border border-slate-700 bg-slate-950 p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-emerald-300">Signed bundle verified ✓</span>
            {parsed.bundle.demo && (
              <span className="rounded-full border border-purple-500/40 bg-purple-500/10 px-2 py-0.5 text-[10px] font-semibold text-purple-300">
                PRACTICE
              </span>
            )}
            {netMismatch && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                NETWORK MISMATCH (bundle {parsed.bundle.net} ≠ app {netCode})
              </span>
            )}
            {sessionMismatch && (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                NOT THE BUNDLE YOU BUILT — verify before sending
              </span>
            )}
          </div>

          <div className="flex flex-col gap-1">
            {summaryRows.map((row) => (
              <div
                key={row.txId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 p-2 text-[11px]"
              >
                <span className="font-mono text-slate-300">
                  tick {row.tick.toLocaleString()} • {row.amount}
                </span>
                <span className="font-mono text-slate-500" title={row.txId}>
                  {row.txId.slice(0, 12)}…{row.txId.slice(-6)}
                </span>
                <span className="text-slate-500">
                  inputType {row.inputType}
                  {row.src === row.dst ? ' (self)' : ''}
                </span>
              </div>
            ))}
          </div>

          {phase === 'scanned' && (
            <button
              type="button"
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-500"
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

              <div className="flex flex-col gap-1">
                {variants.map((v) => (
                  <div
                    key={v.txId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 p-2 text-[11px]"
                  >
                    <span className="font-mono text-slate-400">
                      tick {v.tick.toLocaleString()} • {formatQu(v.amountQu)}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        v.state === 'confirmed'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : v.state === 'failed'
                            ? 'bg-red-500/15 text-red-300'
                            : v.state === 'broadcasting'
                              ? 'bg-sky-500/15 text-sky-300'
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

      {/* manual failover confirm (>0 Qu, archive-proven miss) */}
      {manualConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-amber-500/40 bg-slate-900 p-4">
            <h3 className="text-sm font-bold text-amber-300">Manual failover required</h3>
            <p className="text-xs text-slate-300">
              The archive proved the variant missed, and the amount is &gt; 0 Qu. QAirgap never
              auto-broadcasts a paid transfer twice — confirm you verified the balance did NOT move,
              then re-broadcast the next safety-net variant.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="flex-1 rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white"
                onClick={() => {
                  setManualConfirmOpen(false)
                  setFailoverNotice(null)
                }}
              >
                Understood
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}