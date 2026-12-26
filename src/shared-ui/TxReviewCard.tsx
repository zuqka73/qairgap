/**
 * QAirgap — plain-English transaction review card (spec §4, §12.1 label map).
 * Renders a PlainEnglishTxReview: risk badge, banners, summary + payload rows with
 * one-sentence microcopy per field, collapsible Technical Details, danger acknowledgment.
 */
import { useState } from 'react'
import type { PlainEnglishTxReview, ReviewFieldRow } from '../core/review-decoder'

const RISK_STYLES: Record<PlainEnglishTxReview['riskLevel'], { badge: string; label: string }> = {
  normal: { badge: 'bg-emerald-600 text-white', label: 'Normal' },
  caution: { badge: 'bg-amber-500 text-slate-950', label: 'Caution' },
  danger: { badge: 'bg-red-600 text-white', label: 'Danger — verify every field' },
}

function Row({ row }: { row: ReviewFieldRow }) {
  const emphasisClass =
    row.emphasis === 'highlight'
      ? 'text-emerald-300 font-semibold'
      : row.emphasis === 'warn'
        ? 'text-amber-300 font-semibold'
        : row.emphasis === 'danger'
          ? 'text-red-300 font-semibold'
          : 'text-slate-100'
  return (
    <div className="border-b border-slate-800 py-2 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="shrink-0 text-xs font-semibold uppercase tracking-wide text-slate-400">{row.label}</span>
        <span className={'break-words text-right text-sm ' + emphasisClass + (row.monospace ? ' font-mono text-xs' : '')}>
          {row.value}
        </span>
      </div>
      {row.whatIsThis && <p className="mt-1 text-right text-[11px] italic text-slate-500">{row.whatIsThis}</p>}
    </div>
  )
}

export interface TxReviewCardProps {
  review: PlainEnglishTxReview
  /** Called when the user acknowledges the danger gate (returns true => proceed). */
  onDangerAck?: (acknowledged: boolean) => void
  dangerAcknowledged?: boolean
}

export function TxReviewCard({ review, onDangerAck, dangerAcknowledged = false }: TxReviewCardProps) {
  const [showTech, setShowTech] = useState(false)
  const risk = RISK_STYLES[review.riskLevel]

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-base font-bold text-slate-100">{review.headline}</h3>
        <span className={'shrink-0 rounded-full px-3 py-1 text-xs font-bold ' + risk.badge}>{risk.label}</span>
      </div>

      {review.nonMainnetReplayWarning && (
        <div className="mb-2 rounded-lg border border-amber-500 bg-amber-950 p-2 text-xs font-semibold text-amber-300">
          {review.nonMainnetReplayWarning}
        </div>
      )}
      {review.watchlistAlert && (
        <div className="mb-2 rounded-lg border border-red-500 bg-red-950 p-2 text-xs font-bold text-red-300">
          {review.watchlistAlert}
        </div>
      )}
      {review.warnings.map((w, i) => (
        <div key={i} className="mb-2 rounded-lg border border-amber-600 bg-slate-950 p-2 text-xs text-amber-200">
          {w}
        </div>
      ))}

      <div className="mb-1 text-xs font-bold uppercase tracking-wider text-slate-500">What you are signing</div>
      {review.summaryRows.map((row, i) => (
        <Row key={'s' + i} row={row} />
      ))}

      {review.payloadRows.length > 0 && (
        <>
          <div className="mb-1 mt-3 text-xs font-bold uppercase tracking-wider text-slate-500">Payload details</div>
          {review.payloadRows.map((row, i) => (
            <Row key={'p' + i} row={row} />
          ))}
        </>
      )}

      <button
        type="button"
        onClick={() => setShowTech((v) => !v)}
        className="mt-3 w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-left text-xs font-semibold text-slate-300 hover:bg-slate-700"
        aria-expanded={showTech}
      >
        {showTech ? '▾' : '▸'} Technical Details
      </button>
      {showTech && (
        <div className="mt-2 rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-slate-400">
          <div>inputType: {review.inputType} (0x{review.inputType.toString(16)})</div>
          <div>inputSize: {review.inputSize} bytes</div>
          <div className="mt-1 break-all">rawPayload: {review.rawPayloadHex || '(empty)'}</div>
        </div>
      )}

      {review.requiresExplicitDangerAck && (
        <label className="mt-3 flex items-center gap-2 rounded-lg border border-red-600 bg-red-950 p-3 text-xs font-semibold text-red-200">
          <input
            type="checkbox"
            checked={dangerAcknowledged}
            onChange={(e) => onDangerAck?.(e.target.checked)}
            className="h-4 w-4"
          />
          I verified the highlighted fields above — proceed with signing
        </label>
      )}
    </div>
  )
}