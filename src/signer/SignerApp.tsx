/**
 * QAirgap Signer App (spec §12.2) — mobile-first, 3 bottom tabs, airplane-mode pre-flight,
 * Practice Mode, zero network (CSP connect-src 'none').
 */
import { useEffect, useMemo, useState } from 'react'
import { StepProgressBar } from '../shared-ui/StepProgressBar'
import { QrDisplay } from '../shared-ui/QrDisplay'
import { QrScannerModal } from '../shared-ui/QrScannerModal'
import { TxReviewCard } from '../shared-ui/TxReviewCard'
import { SeedUnlockPanel } from './SeedUnlockPanel'
import { buildPlainEnglishReview, type PlainEnglishTxReview } from '../core/review-decoder'
import {
  parseAndVerifyUnsignedBundle,
  createSignedBundle,
  type UnsignedBundleV1,
} from '../core/bundle-schema'
import {
  cloneUnsignedTxWithTick,
  decodeUnsignedTx,
  signUnsignedTxWithSeed,
} from '../core/tx-codec'
import { base64ToBytes } from '../core/encoding'
import { generateSeedWithDice, type DiceEntropyMode, type GeneratedSeedResult } from '../core/entropy'
import { auditSeedOffline, parseWatchlistSnapshot, type AuditVerdict, type LoadedWatchlist, type SeedAuditReport } from '../core/seed-auditor'
import { groupSeed55 } from '../core/qubic-keys'
import { buildDemoSignedBundle, DEMO_SEED } from '../core/practice-demo'
import { networkInfo, type QAirgapNetworkCode } from '../core/qubic-net-import'

type Tab = 'sign' | 'create' | 'check'

const DICE_MODES: Array<{ id: DiceEntropyMode; label: string; tech: string; minRolls: number }> = [
  { id: 'hybrid-csprng-xor-dice', label: 'Device + Real Dice (Safest)', tech: 'CSPRNG XOR K12(dice)', minRolls: 50 },
  { id: 'csprng-only', label: 'Random on Device Only', tech: 'crypto.getRandomValues', minRolls: 0 },
  { id: 'dice-only-deterministic', label: 'Real Dice Only (Advanced)', tech: 'K12(dice) only', minRolls: 100 },
]

function randomBadge(verdict: AuditVerdict): { label: string; cls: string } {
  if (verdict === 'PASS') return { label: 'Randomness Check: Strong', cls: 'bg-emerald-600 text-white' }
  if (verdict === 'WARN') return { label: 'Randomness Check: Caution', cls: 'bg-amber-500 text-slate-950' }
  return { label: 'Weak — Do Not Use', cls: 'bg-red-600 text-white' }
}

export function SignerApp() {
  // ---- pre-flight (airplane mode checklist) ----
  const [checks, setChecks] = useState([false, false, false])
  const [online, setOnline] = useState<boolean | null>(null)
  const preflightDone = checks.every(Boolean)

  useEffect(() => {
    setOnline(navigator.onLine)
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  const [tab, setTab] = useState<Tab>('sign')
  const [practice, setPractice] = useState(false)
  const [net, setNet] = useState<QAirgapNetworkCode>('m')
  const netInfo = networkInfo(net)

  // ---- Sign Tx flow ----
  const [scannerOpen, setScannerOpen] = useState(false)
  const [unsignedJson, setUnsignedJson] = useState<string | null>(null)
  const [bundle, setBundle] = useState<UnsignedBundleV1 | null>(null)
  const [review, setReview] = useState<PlainEnglishTxReview | null>(null)
  const [dangerAck, setDangerAck] = useState(false)
  const [parseErr, setParseErr] = useState<string | null>(null)
  const [seedReady, setSeedReady] = useState<string | null>(null)
  const [signing, setSigning] = useState(false)
  const [signedJson, setSignedJson] = useState<string | null>(null)
  const [signErr, setSignErr] = useState<string | null>(null)

  const resetSignFlow = () => {
    setScannerOpen(false)
    setUnsignedJson(null)
    setBundle(null)
    setReview(null)
    setDangerAck(false)
    setParseErr(null)
    setSeedReady(null)
    setSigning(false)
    setSignedJson(null)
    setSignErr(null)
  }

  const handleScan = async (text: string) => {
    setScannerOpen(false)
    setParseErr(null)
    try {
      // File scans may carry the JSON inside; text scans may be the bundle JSON itself
      let payload = text.trim()
      if (payload.startsWith('{') === false) {
        // e.g. a .json file content read as text should still be JSON — try parse directly
        payload = text.trim()
      }
      const parsed = await parseAndVerifyUnsignedBundle(payload)
      setUnsignedJson(payload)
      setBundle(parsed.bundle)
      setReview(await buildPlainEnglishReview({
        baseTx: parsed.baseTx,
        targetTicks: parsed.bundle.ts,
        liveTickHint: parsed.bundle.lt,
        epochHint: parsed.bundle.ep,
        net: parsed.bundle.net,
        isDemo: parsed.bundle.demo === true,
      }))
      setDangerAck(parsed.bundle.demo === true) // demo auto-acks
      setNet(parsed.bundle.net)
    } catch (e) {
      setParseErr((e as Error).message)
    }
  }

  const doSign = async () => {
    if (!bundle || !review || !seedReady) return
    setSigning(true)
    setSignErr(null)
    try {
      const rawUnsigned = base64ToBytes(bundle.b)
      const variants: Array<{ tick: number; signature64: Uint8Array }> = []
      for (const t of bundle.ts) {
        const variantUnsigned = cloneUnsignedTxWithTick(rawUnsigned, t)
        const signed = await signUnsignedTxWithSeed({ seedInput: seedReady, rawUnsignedBytes: variantUnsigned })
        variants.push({ tick: t, signature64: signed.signature64 })
      }
      const result = await createSignedBundle({ net: bundle.net, baseUnsignedTx: rawUnsigned, variants, demo: bundle.demo === true })
      setSignedJson(result.json)
    } catch (e) {
      setSignErr((e as Error).message)
    } finally {
      setSigning(false)
    }
  }

  // ---- Create Seed flow ----
  const [mode, setMode] = useState<DiceEntropyMode>('hybrid-csprng-xor-dice')
  const [rolls, setRolls] = useState('')
  const [extraEntropy, setExtraEntropy] = useState('')
  const [generated, setGenerated] = useState<GeneratedSeedResult | null>(null)
  const [genErr, setGenErr] = useState<string | null>(null)
  const [genBusy, setGenBusy] = useState(false)
  const [genAudit, setGenAudit] = useState<SeedAuditReport | null>(null)
  const modeInfo = DICE_MODES.find((m) => m.id === mode) as (typeof DICE_MODES)[number]

  const generate = async () => {
    setGenBusy(true)
    setGenErr(null)
    setGenAudit(null)
    try {
      const result = await generateSeedWithDice({
        mode,
        diceRolls: rolls,
        ...(extraEntropy ? { extraUserEntropy: extraEntropy } : {}),
      })
      setGenerated(result)
      setGenAudit(await auditSeedOffline({ seedInput: result.seed55 }))
    } catch (e) {
      setGenErr((e as Error).message)
    } finally {
      setGenBusy(false)
    }
  }

  // ---- Check Seed flow ----
  const [checkSeedRaw, setCheckSeedRaw] = useState('')
  const [watchlist, setWatchlist] = useState<LoadedWatchlist | null>(null)
  const [watchlistErr, setWatchlistErr] = useState<string | null>(null)
  const [checkReport, setCheckReport] = useState<SeedAuditReport | null>(null)
  const [checkErr, setCheckErr] = useState<string | null>(null)

  const runCheck = async () => {
    setCheckErr(null)
    setCheckReport(null)
    try {
      setCheckReport(await auditSeedOffline({ seedInput: checkSeedRaw, watchlist }))
    } catch (e) {
      setCheckErr((e as Error).message)
    }
  }

  // ---- Practice Mode ----
  const [practiceJson, setPracticeJson] = useState<string | null>(null)
  const runPractice = async () => {
    setPractice(true)
    setTab('sign')
    const { unsigned, signed } = await buildDemoSignedBundle({ net: 'm' })
    setPracticeJson(signed.json)
    setBundle(unsigned.bundle)
    setUnsignedJson(unsigned.json)
    setReview(await buildPlainEnglishReview({
      baseTx: decodeUnsignedTx(base64ToBytes(unsigned.bundle.b)),
      targetTicks: unsigned.bundle.ts,
      liveTickHint: unsigned.bundle.lt,
      epochHint: unsigned.bundle.ep,
      net: 'm',
      isDemo: true,
    }))
    setSeedReady(DEMO_SEED)
    setDangerAck(true)
  }

  const signedQrData = useMemo(() => signedJson ?? practiceJson, [signedJson, practiceJson])
  const showDemoBanner = practice || bundle?.demo === true

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col gap-3 p-3">
      <header className="flex items-center justify-between">
        <h1 className="text-lg font-black tracking-tight text-slate-100">
          QAirgap <span className="text-emerald-400">Signer</span>
        </h1>
        <span className="rounded-full border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] font-semibold text-slate-400">
          Offline Safe Mode — No Internet Allowed
        </span>
      </header>

      {!preflightDone && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
          <h2 className="mb-2 text-sm font-bold text-slate-100">Pre-Flight Checklist</h2>
          {['Turn on Airplane Mode', 'Turn OFF Wi-Fi & Bluetooth', 'Make sure nobody can see your screen'].map((label, i) => (
            <label key={label} className="mb-1 flex items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                checked={checks[i]}
                onChange={(e) => setChecks((prev) => prev.map((v, j) => (j === i ? e.target.checked : v)))}
                className="h-4 w-4"
              />
              {i + 1}. {label}
            </label>
          ))}
          <div className={'mt-2 rounded-lg p-2 text-center text-sm font-bold ' + (preflightDone ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-500')}>
            {preflightDone ? '✓ Ready to Sign Offline' : 'Complete all 3 to continue'}
          </div>
          {online === true && (
            <div className="mt-2 rounded-lg border border-amber-500 bg-amber-950 p-2 text-xs font-semibold text-amber-300">
              Your device still reports an online connection — airplane mode recommended (this app makes zero network calls anyway).
            </div>
          )}
        </div>
      )}

      <StepProgressBar currentStep={2} promptOverride="Scan the unsigned QR from your online PC, sign offline, scan the result back." />

      {!preflightDone ? null : (
        <main className="flex-1">
          {/* ============ TAB: SIGN TX ============ */}
          {tab === 'sign' && (
            <div className="flex flex-col gap-3">
              <div className="flex gap-2">
                <button type="button" onClick={() => void runPractice()} className="rounded-full border border-purple-500 bg-purple-950 px-3 py-1 text-[11px] font-bold text-purple-300">
                  Try Practice Run — Fake Test Tx
                </button>
                {showDemoBanner && (
                  <span className="rounded-full bg-purple-600 px-3 py-1 text-[11px] font-black text-white">DEMO / NOT REAL</span>
                )}
              </div>

              {!signedQrData && !unsignedJson && (
                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="w-full rounded-xl bg-emerald-600 px-4 py-4 text-base font-bold text-white hover:bg-emerald-500"
                >
                  Take Photo of QR Code
                </button>
              )}

              {parseErr && <div className="rounded-lg border border-red-600 bg-red-950 p-3 text-sm text-red-300">{parseErr}</div>}

              {review && bundle && !signedQrData && (
                <>
                  <TxReviewCard review={review} dangerAcknowledged={dangerAck} onDangerAck={setDangerAck} />
                  <SeedUnlockPanel
                    onSeedReady={(seed) => setSeedReady(seed)}
                    disabled={review.requiresExplicitDangerAck && !dangerAck}
                    actionLabel={signing ? 'Signing…' : 'Sign Transaction'}
                  />
                  {seedReady && (
                    <button
                      type="button"
                      onClick={() => void doSign()}
                      disabled={signing || (review.requiresExplicitDangerAck && !dangerAck)}
                      className="w-full rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                      {signing ? 'Signing on this device…' : `Sign ${bundle.ts.length} time slot${bundle.ts.length > 1 ? 's' : ''} now`}
                    </button>
                  )}
                  {signErr && <div className="rounded-lg border border-red-600 bg-red-950 p-3 text-sm text-red-300">{signErr}</div>}
                </>
              )}

              {signedQrData && (
                <div className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900 p-4">
                  <h3 className="text-center text-sm font-bold text-emerald-400">✓ Signed — scan this back on your online PC</h3>
                  <QrDisplay
                    data={signedQrData}
                    caption="Signed bundle QR — pure black on white, works in dim light at max brightness."
                    downloadName={practice ? 'QAirgap_signed_DEMO.json' : 'QAirgap_signed.json'}
                    downloadLabel="Download File"
                  />
                  <button
                    type="button"
                    onClick={() => { resetSignFlow(); setPractice(false) }}
                    className="w-full rounded-xl border border-slate-700 bg-slate-800 px-4 py-3 text-sm font-bold text-slate-200 hover:bg-slate-700"
                  >
                    Wipe Seed & Done
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ============ TAB: CREATE SEED ============ */}
          {tab === 'create' && (
            <div className="flex flex-col gap-3">
              <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
                <div className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">Entropy source</div>
                {DICE_MODES.map((m) => (
                  <label key={m.id} className="mb-1 flex items-center gap-2 text-sm text-slate-200">
                    <input type="radio" name="mode" checked={mode === m.id} onChange={() => { setMode(m.id); setRolls(''); setGenerated(null) }} className="h-4 w-4" />
                    {m.label} <span className="text-[10px] text-slate-500">({m.tech})</span>
                  </label>
                ))}
              </div>

              {modeInfo.minRolls > 0 && (
                <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
                  <div className="mb-2 flex items-center justify-between text-xs font-bold uppercase tracking-wider text-slate-400">
                    <span>Roll your dice</span>
                    <span className={rolls.length >= modeInfo.minRolls ? 'text-emerald-400' : 'text-slate-500'}>
                      {rolls.length} / {modeInfo.minRolls === 50 ? '50' : '100'} rolls
                      {rolls.length >= modeInfo.minRolls && ' • Strong physical randomness'}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {[1, 2, 3, 4, 5, 6].map((face) => (
                      <button
                        key={face}
                        type="button"
                        onClick={() => setRolls((r) => r + String(face))}
                        className="rounded-xl border-2 border-slate-700 bg-slate-800 py-4 text-2xl font-black text-slate-100 hover:border-emerald-500 hover:bg-slate-700 active:scale-95"
                      >
                        [{face}]
                      </button>
                    ))}
                  </div>
                  <div className="mt-2 flex gap-2">
                    <input
                      value={extraEntropy}
                      onChange={(e) => setExtraEntropy(e.target.value)}
                      placeholder="Optional extra entropy (passphrase)…"
                      className="flex-1 rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-slate-200"
                    />
                    <button type="button" onClick={() => setRolls('')} className="rounded-lg bg-slate-800 px-3 text-xs text-slate-300">
                      Clear rolls
                    </button>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => void generate()}
                disabled={genBusy || (modeInfo.minRolls > 0 && rolls.length < modeInfo.minRolls)}
                className="w-full rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {genBusy ? 'Generating…' : 'Generate Seed'}
              </button>
              {genErr && <div className="rounded-lg border border-red-600 bg-red-950 p-3 text-sm text-red-300">{genErr}</div>}

              {generated && (
                <div className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900 p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-400">Your new seed — paper backup only</span>
                    {genAudit && <span className={'rounded-full px-2 py-1 text-[10px] font-black ' + randomBadge(genAudit.verdict).cls}>{randomBadge(genAudit.verdict).label}</span>}
                  </div>
                  <div className="rounded-xl bg-slate-950 p-4 text-center font-mono text-lg tracking-[0.3em] text-emerald-300 select-all">
                    {groupSeed55(generated.seed55)}
                  </div>
                  <p className="text-center text-[11px] text-slate-500">Write it on paper. NO copy button — on purpose.</p>
                  <QrDisplay data={generated.identity} caption={`Public address (QR): ${generated.identity.slice(0, 12)}...${generated.identity.slice(-8)}`} downloadName="qairgap-address.txt" downloadLabel="Download address" />
                  {genAudit && genAudit.findings.length > 0 && (
                    <ul className="text-[11px] text-amber-300">
                      {genAudit.findings.map((f, i) => (
                        <li key={i}>• {f.message}</li>
                      ))}
                    </ul>
                  )}
                  <button type="button" onClick={() => { setGenerated(null); setRolls(''); setGenAudit(null) }} className="w-full rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-bold text-slate-200">
                    Clear Screen
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ============ TAB: CHECK SEED ============ */}
          {tab === 'check' && (
            <div className="flex flex-col gap-3">
              <SeedUnlockPanel
                onSeedReady={(seed) => { setCheckSeedRaw(seed); void auditSeedOffline({ seedInput: seed, watchlist }).then(setCheckReport).catch((e) => setCheckErr(String(e))) }}
                actionLabel="Check Randomness"
              />
              <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
                <div className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">Optional: load local watchlist (.json)</div>
                <label className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-center text-xs font-semibold text-slate-200 hover:bg-slate-700">
                  Load Watchlist File
                  <input
                    type="file"
                    accept=".json,application/json"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      if (!file) return
                      try {
                        setWatchlist(parseWatchlistSnapshot(await file.text()))
                        setWatchlistErr(null)
                      } catch (err) {
                        setWatchlistErr(String(err))
                      }
                      e.target.value = ''
                    }}
                  />
                </label>
                {watchlist && <p className="mt-1 text-[11px] text-emerald-400">Loaded: {watchlist.label} ({watchlist.format})</p>}
                {watchlistErr && <p className="mt-1 text-[11px] text-red-400">{watchlistErr}</p>}
              </div>

              {checkErr && <div className="rounded-lg border border-red-600 bg-red-950 p-3 text-sm text-red-300">{checkErr}</div>}
              {checkReport && (
                <div className="flex flex-col gap-2 rounded-2xl border border-slate-800 bg-slate-900 p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold text-slate-100">Seed quality</span>
                    <span className={'rounded-full px-3 py-1 text-xs font-black ' + randomBadge(checkReport.verdict).cls}>{checkReport.plainLabel}</span>
                  </div>
                  <div className="text-[11px] text-slate-400">
                    identity: <span className="font-mono">{checkReport.derivedIdentity || '(hex64 — no identity)'}</span>
                  </div>
                  {checkReport.findings.length === 0 ? (
                    <p className="text-sm text-emerald-400">No weak-pattern findings.</p>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {checkReport.findings.map((f, i) => (
                        <li key={i} className={'rounded-lg p-2 text-xs ' + (f.severity === 'fail' ? 'bg-red-950 text-red-300' : 'bg-amber-950 text-amber-300')}>
                          <span className="font-bold">{f.code}</span>: {f.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="rounded-lg bg-slate-950 p-2 text-[10px] leading-relaxed text-slate-500">{checkReport.provenanceDisclaimer}</p>
                </div>
              )}
            </div>
          )}
        </main>
      )}

      {/* Bottom tabs */}
      <nav className="sticky bottom-0 grid grid-cols-3 gap-1 border-t border-slate-800 bg-slate-950 p-2">
        {([['sign', 'Sign Tx'], ['create', 'Create Seed'], ['check', 'Check Seed']] as Array<[Tab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={'rounded-lg px-2 py-2 text-xs font-bold ' + (tab === id ? 'bg-emerald-600 text-white' : 'bg-slate-900 text-slate-400 hover:bg-slate-800')}
          >
            {label}
          </button>
        ))}
      </nav>

      <QrScannerModal open={scannerOpen} onClose={() => setScannerOpen(false)} onScanResult={(text) => void handleScan(text)} acceptLabel="Scan unsigned bundle QR" />

      <footer className="pb-2 text-center text-[10px] text-slate-600">
        {netInfo.label} profile • zero network calls (CSP connect-src 'none') • weak-seed-reclaim.qubic.org
      </footer>
    </div>
  )
}