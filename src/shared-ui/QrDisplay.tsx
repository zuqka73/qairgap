/**
 * QAirgap — QR display (spec §12.1): pure #000000 on #FFFFFF, margin 4, pixelated, >= 280px,
 * 1-click "Fullscreen Large QR" with brightness tip. Used by both apps.
 */
import { useEffect, useState } from 'react'
import QRCode from 'qrcode'

export interface QrDisplayProps {
  data: string
  caption?: string
  /** Filename for the Download button (optional). */
  downloadName?: string
  downloadLabel?: string
}

async function renderQrDataUrl(data: string): Promise<string> {
  return QRCode.toDataURL(data, {
    errorCorrectionLevel: 'M',
    margin: 4,
    width: 560,
    color: { dark: '#000000', light: '#FFFFFF' },
  })
}

export function QrDisplay({ data, caption, downloadName, downloadLabel }: QrDisplayProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    renderQrDataUrl(data)
      .then((url) => { if (!cancelled) setDataUrl(url) })
      .catch((e: unknown) => { if (!cancelled) setError(String(e)) })
    return () => { cancelled = true }
  }, [data])

  if (error) return <div className="text-sm text-red-400">QR render failed: {error}</div>
  if (!dataUrl) return <div className="h-[280px] w-[280px] animate-pulse rounded bg-slate-800" aria-label="rendering QR" />

  return (
    <div className="flex flex-col items-center gap-3">
      <img
        src={dataUrl}
        alt={caption ?? 'QR code'}
        className="qr-pixelated w-[280px] max-w-full rounded-lg border-4 border-white bg-white"
        style={{ imageRendering: 'pixelated' }}
      />
      {caption && <p className="max-w-md text-center text-xs text-slate-400">{caption}</p>}
      <div className="flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={() => setFullscreen(true)}
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
        >
          Fullscreen Large QR
        </button>
        {downloadName && (
          <>
            {/* BLOCKER-6: download the JSON TEXT (not the QR PNG) — the Signer's
                "Load File" path feeds file.text() straight into the bundle parser. */}
            <button
              type="button"
              onClick={() => {
                const blob = new Blob([data], { type: 'application/json' })
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a')
                a.href = url
                a.download = downloadName
                a.click()
                URL.revokeObjectURL(url)
              }}
              className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-700"
            >
              {downloadLabel ?? 'Download'}
            </button>
            <a
              href={dataUrl}
              download={downloadName.replace(/\.json$/i, '') + '.png'}
              className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-700"
            >
              Save QR image
            </a>
          </>
        )}
      </div>
      {fullscreen && (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-black p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Fullscreen QR"
          onClick={() => setFullscreen(false)}
        >
          <img src={dataUrl} alt="Fullscreen QR code" className="qr-pixelated w-[92vmin] max-w-full" style={{ imageRendering: 'pixelated' }} />
          <p className="text-center text-sm text-amber-300">Tip: turn screen brightness up to 80%+</p>
          <button type="button" className="rounded-lg bg-slate-800 px-4 py-2 text-sm text-slate-200">
            Close
          </button>
        </div>
      )}
    </div>
  )
}