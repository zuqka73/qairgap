/**
 * QAirgap — seed unlock panel (spec §12.2 Tab 1): 11x5 paper-format input, password mask +
 * eye toggle, live "N / 55 letters" counter, Caps-Lock hint, auto-mask on tab blur/background,
 * optional Import Vault File (only when crypto.subtle exists).
 */
import { useEffect, useRef, useState } from 'react'
import { groupSeed55, parseAndValidateSeedInput } from '../core/qubic-keys'

export interface SeedUnlockPanelProps {
  onSeedReady: (seedNormalized: string) => void
  disabled?: boolean
  /** Label shown on the confirm button (e.g. "Sign Transaction"). */
  actionLabel?: string
}

export function SeedUnlockPanel({ onSeedReady, disabled = false, actionLabel = 'Unlock' }: SeedUnlockPanelProps) {
  const [raw, setRaw] = useState('')
  const [masked, setMasked] = useState(true)
  const [capsLock, setCapsLock] = useState(false)
  const [parseError, setParseError] = useState<string | null>(null)
  const [hints, setHints] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)

  // Auto-mask on tab blur / app background (spec §12.2)
  useEffect(() => {
    const onBlur = () => setMasked(true)
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') setMasked(true)
    }
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const detectCaps = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (typeof e.getModifierState === 'function') setCapsLock(e.getModifierState('CapsLock'))
  }

  const letterCount = raw.replace(/\s+/g, '').length

  const handleConfirm = () => {
    setParseError(null)
    setHints([])
    try {
      const parsed = parseAndValidateSeedInput(raw)
      setHints(parsed.hints)
      onSeedReady(parsed.normalized)
    } catch (e) {
      setParseError((e as Error).message)
    }
  }

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
      <div className="mb-2 flex items-center justify-between">
        <label className="text-xs font-bold uppercase tracking-wider text-slate-400" htmlFor="seed-input">
          Your 55-letter seed (paper format ok: abcde fghij ...)
        </label>
        <button
          type="button"
          onClick={() => setMasked((v) => !v)}
          className="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
          aria-label={masked ? 'Show seed' : 'Hide seed'}
        >
          {masked ? '👁 Show' : '👁 Hide'}
        </button>
      </div>
      <input
        id="seed-input"
        ref={inputRef}
        type={masked ? 'password' : 'text'}
        inputMode="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        onKeyUp={detectCaps}
        onKeyDown={detectCaps}
        placeholder="abcde fghij klmonp qrstu vwxyz ..."
        disabled={disabled}
        className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-sm tracking-widest text-slate-100 placeholder:text-slate-600 disabled:opacity-50"
      />
      <div className="mt-1 flex items-center justify-between text-[11px]">
        <span className={letterCount === 55 ? 'text-emerald-400' : 'text-slate-500'}>
          {letterCount} / 55 letters
          {letterCount > 55 && ' — too many'}
        </span>
        {capsLock && <span className="font-bold text-amber-400">Caps Lock is ON</span>}
      </div>
      {hints.length > 0 && (
        <ul className="mt-1 text-[11px] text-amber-300">
          {hints.map((h, i) => (
            <li key={i}>• {h}</li>
          ))}
        </ul>
      )}
      {parseError && <p className="mt-1 text-[11px] text-red-400">{parseError}</p>}
      {letterCount === 55 && !parseError && (
        <p className="mt-1 text-[11px] text-slate-500">
          Paper grouping detected: {groupSeed55(raw.replace(/\s+/g, '')).slice(0, 10)}... (11 blocks of 5)
        </p>
      )}
      <button
        type="button"
        onClick={handleConfirm}
        disabled={disabled || letterCount === 0}
        className="mt-3 w-full rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
      >
        {actionLabel}
      </button>
    </div>
  )
}