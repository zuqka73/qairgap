/**
 * QAirgap — QR scanner modal (spec §12.1), three input paths in priority order:
 *  1. PRIMARY: "Take Photo of QR Code" — <input type="file" accept="image/*" capture="environment">,
 *     decoded via offscreen <canvas> + jsQR (works offline on file:// — no camera permissions needed)
 *  2. SECONDARY (when getUserMedia available): "Live Camera Scanner" — rear camera, non-mirrored,
 *     throttled 5-10 FPS so jsQR never freezes budget phones; all tracks stopped on close
 *  3. TERTIARY: "Load File Instead (.json)" / "Paste Text"
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from '@zxing/library'

export interface QrScannerModalProps {
  open: boolean
  onClose: () => void
  onScanResult: (text: string, source: 'photo' | 'camera' | 'file' | 'paste') => void
  acceptLabel?: string
}

/**
 * ZXing decoder (replaced jsQR after real-device testing: jsQR failed repeatedly on
 * photos of laptop screens — moiré + uneven backlight). HybridBinarizer's adaptive
 * local-threshold binarization is built for exactly this case. Sync decode, one
 * reused reader instance.
 */
const zxingReader = new QRCodeReader()

function decodeImageData(img: ImageData): string | null {
  try {
    const luminance = new RGBLuminanceSource(img.data, img.width, img.height)
    const bitmap = new BinaryBitmap(new HybridBinarizer(luminance))
    const result = zxingReader.decode(bitmap)
    return result.getText()
  } catch {
    return null // NotFoundException or decode error
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('could not load photo'))
    img.src = url
  })
}

/** Draw the image downscaled so its longest edge <= maxDim, then run the ZXing decoder. */
function tryDecodeAt(img: HTMLImageElement, maxDim: number): string | null {
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight))
  const w = Math.max(1, Math.round(img.naturalWidth * scale))
  const h = Math.max(1, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(img, 0, 0, w, h)
  return decodeImageData(ctx.getImageData(0, 0, w, h))
}

/**
 * Multi-scale decode (foldable-phone + screen-moire fix): 50MP camera photos choke jsQR at
 * full res, and a single downscale can land exactly on a moiré beat. Try several sampling
 * scales — different scales resolve different moiré patterns — fastest/most-robust first.
 */
async function decodeFile(file: File): Promise<string | null> {
  const url = URL.createObjectURL(file)
  try {
    const img = await loadImage(url)
    for (const dim of [1600, 4096, 900, 2400, 640]) {
      const found = tryDecodeAt(img, dim)
      if (found) return found
    }
    return null
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function QrScannerModal({ open, onClose, onScanResult, acceptLabel }: QrScannerModalProps) {
  const [cameraActive, setCameraActive] = useState(false)
  const [cameraError, setCameraError] = useState<string | null>(null)
  const [decoding, setDecoding] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const scanTimerRef = useRef<number | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current)
      scanTimerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop()
      streamRef.current = null
    }
    setCameraActive(false)
  }, [])

  useEffect(() => {
    if (!open) stopCamera()
    return () => stopCamera()
  }, [open, stopCamera])

  const startCamera = useCallback(async () => {
    setCameraError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      })
      streamRef.current = stream
      const video = videoRef.current
      if (video) {
        video.srcObject = stream
        video.setAttribute('playsinline', 'true') // iOS Safari inline playback
        await video.play()
      }
      setCameraActive(true)
      // Throttled scan loop: ~6 FPS (5-10 band) keeps budget phones responsive
      scanTimerRef.current = window.setInterval(() => {
        const v = videoRef.current
        if (!v || v.readyState < 2) return
        const canvas = canvasRef.current
        if (!canvas) return
        canvas.width = v.videoWidth
        canvas.height = v.videoHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) return
        ctx.drawImage(v, 0, 0)
        const found = decodeImageData(ctx.getImageData(0, 0, canvas.width, canvas.height))
        if (found) {
          stopCamera()
          onScanResult(found, 'camera')
        }
      }, 166)
    } catch (e) {
      setCameraError(`Camera unavailable: ${String(e)}`)
    }
  }, [onScanResult, stopCamera])

  if (!open) return null

  const hasCamera = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-modal="true" aria-label="QR scanner">
      <div className="relative w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-4">
        {decoding && (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-slate-900/85">
            <span className="animate-pulse text-sm font-semibold text-emerald-400">Decoding photo…</span>
          </div>
        )}
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-100">{acceptLabel ?? 'Scan QR code'}</h2>
          <button type="button" onClick={onClose} className="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700">
            Close
          </button>
        </div>

        {/* 1. PRIMARY: photo capture — explicit input.click() (label forwarding is flaky on
            some Android Chrome builds; a real button + programmatic click always fires) */}
        <div className="mb-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex w-full items-center justify-center rounded-xl bg-emerald-600 px-4 py-3 text-sm font-bold text-white hover:bg-emerald-500"
          >
            Take Photo of QR Code
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="sr-only"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              setDecoding(true)
              setCameraError(null)
              try {
                const found = await decodeFile(file)
                if (found) onScanResult(found, 'photo')
                else setCameraError('No QR code found in photo — fill the frame with the QR code, improve light, retry')
              } catch (err) {
                setCameraError(String(err))
              } finally {
                setDecoding(false)
                e.target.value = ''
              }
            }}
          />
        </div>

        {/* 2. SECONDARY: live camera (when getUserMedia available) — in-app viewfinder,
            no camera-intent indirection; most robust path on file:// Chrome */}
        {hasCamera && (
          <>
            {!cameraActive ? (
              <button
                type="button"
                onClick={() => void startCamera()}
                className="mb-2 w-full rounded-xl bg-sky-600 px-4 py-3 text-sm font-bold text-white hover:bg-sky-500"
              >
                Live Camera Scanner
              </button>
            ) : (
              <div className="mb-2">
                <video ref={videoRef} className="w-full rounded-xl" muted playsInline />
                <button type="button" onClick={stopCamera} className="mt-1 w-full rounded bg-slate-800 px-3 py-1.5 text-xs text-slate-300">
                  Stop camera
                </button>
              </div>
            )}
          </>
        )}
        <canvas ref={canvasRef} className="hidden" aria-hidden />

        {/* 3. TERTIARY: file / paste */}
        <details className="mt-2 rounded-xl border border-slate-800 bg-slate-950 p-3">
          <summary className="cursor-pointer text-xs font-semibold text-slate-400">Load File Instead (.json) / Paste Text</summary>
          <div className="mt-2 flex flex-col gap-2">
            <label className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-center text-xs font-semibold text-slate-200 hover:bg-slate-700">
              Load File Instead (.json)
              <input
                type="file"
                accept=".json,application/json,text/plain"
                className="sr-only"
                onChange={async (e) => {
                  const file = e.target.files?.[0]
                  if (!file) return
                  const text = await file.text()
                  onScanResult(text, 'file')
                  e.target.value = ''
                }}
              />
            </label>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={3}
              placeholder="…or paste bundle JSON / QR text"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-xs text-slate-200"
            />
            <button
              type="button"
              disabled={pasteText.trim().length === 0}
              onClick={() => onScanResult(pasteText, 'paste')}
              className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-100 disabled:opacity-40"
            >
              Use pasted text
            </button>
          </div>
        </details>

        {cameraError && <p className="mt-2 text-xs text-amber-400">{cameraError}</p>}
      </div>
    </div>
  )
}