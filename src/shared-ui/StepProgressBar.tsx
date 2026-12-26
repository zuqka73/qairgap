/**
 * QAirgap — 4-step visual progress bar (spec §12.1, persistent across both apps).
 * [1. Build on Online PC] -> [2. Sign on Offline Phone] -> [3. Send from Online PC] -> [4. Confirmed]
 */

const STEPS = [
  'Build on Online PC',
  'Sign on Offline Phone',
  'Send from Online PC',
  'Confirmed',
] as const

const PROMPTS: Record<number, string> = {
  1: 'Build the unsigned transaction here, then pick up your offline phone.',
  2: 'Now pick up your offline phone and take a photo of this QR code.',
  3: 'Back on the online PC: scan the signed QR and send it.',
  4: 'Done — your transaction is confirmed on-chain.',
}

export interface StepProgressBarProps {
  currentStep: 1 | 2 | 3 | 4
  promptOverride?: string
}

export function StepProgressBar({ currentStep, promptOverride }: StepProgressBarProps) {
  return (
    <div className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3">
      <ol className="flex items-center gap-1 text-[11px] sm:text-xs">
        {STEPS.map((label, i) => {
          const stepNum = (i + 1) as 1 | 2 | 3 | 4
          const active = stepNum === currentStep
          const done = stepNum < currentStep
          return (
            <li key={label} className="flex flex-1 items-center gap-1">
              <span
                className={
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ' +
                  (active
                    ? 'bg-emerald-500 text-slate-950'
                    : done
                      ? 'bg-emerald-900 text-emerald-300'
                      : 'bg-slate-800 text-slate-500')
                }
                aria-current={active ? 'step' : undefined}
              >
                {done ? '✓' : stepNum}
              </span>
              <span className={active ? 'font-semibold text-emerald-400' : done ? 'text-slate-400' : 'text-slate-600'}>
                {label}
              </span>
              {i < STEPS.length - 1 && <span className="mx-0.5 h-px flex-1 bg-slate-800" aria-hidden />}
            </li>
          )
        })}
      </ol>
      <p className="mt-2 text-xs text-slate-400">{promptOverride ?? PROMPTS[currentStep]}</p>
    </div>
  )
}