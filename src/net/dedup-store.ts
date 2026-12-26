/**
 * QAirgap — broadcast dedup store (localStorage-backed).
 *
 * Qubic transactions are feeless and idempotent: re-broadcasting the same signed
 * bytes produces the same txId and is safe even if the first broadcast was accepted
 * (proven by the Dec 25/26 mainnet probes). The dedup store exists to:
 *   1. prevent UI double-fires (same txId broadcast twice within one session),
 *   2. track attempt counts per txId for the safety-window retry logic,
 *   3. survive page reloads so a refresh mid-track doesn't lose broadcast history.
 */
export const BROADCAST_DEDUP_STORAGE_KEY = 'qairgap.broadcast.dedup.v1'

export interface BroadcastAttemptRecord {
  txId: string
  firstBroadcastMs: number
  lastBroadcastMs: number
  attempts: number
  targetTick: number
  amountQu: string
}

type DedupMap = Record<string, BroadcastAttemptRecord>

/** Spec §10.3 P2-5 (MINOR-1): in-memory fallback when localStorage is blocked/corrupt. */
let memoryFallback: DedupMap | null = null

function loadMap(): DedupMap {
  if (memoryFallback) return memoryFallback
  try {
    const raw = globalThis.localStorage?.getItem(BROADCAST_DEDUP_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as DedupMap
    // MINOR-1: arrays pass `typeof === 'object'` but would silently eat every
    // write (string keys on an array are stripped by JSON.stringify) — reject them.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    return {}
  } catch {
    memoryFallback = {}
    return memoryFallback
  }
}

function saveMap(map: DedupMap): void {
  memoryFallback = map
  try {
    globalThis.localStorage?.setItem(BROADCAST_DEDUP_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // storage full/blocked: memoryFallback carries the session (MINOR-1)
  }
}

/** Records (or refreshes) a broadcast attempt. Returns the updated record. */
export function markBroadcastAttempt(
  txId: string,
  targetTick: number,
  amountQu: bigint,
): BroadcastAttemptRecord {
  const map = loadMap()
  const now = Date.now()
  const existing = map[txId]
  const record: BroadcastAttemptRecord = existing
    ? {
        ...existing,
        lastBroadcastMs: now,
        attempts: existing.attempts + 1,
      }
    : {
        txId,
        firstBroadcastMs: now,
        lastBroadcastMs: now,
        attempts: 1,
        targetTick,
        amountQu: amountQu.toString(),
      }
  map[txId] = record
  // Keep the map bounded: drop records older than 24h.
  const cutoff = now - 24 * 60 * 60 * 1000
  for (const key of Object.keys(map)) {
    const rec = map[key]
    if (rec && rec.lastBroadcastMs < cutoff) delete map[key]
  }
  saveMap(map)
  return record
}

/** True if this txId was already broadcast (within the 24h window). */
export function wasBroadcast(txId: string): boolean {
  const rec = loadMap()[txId]
  if (!rec) return false
  return Date.now() - rec.lastBroadcastMs < 24 * 60 * 60 * 1000
}

export function getBroadcastRecord(txId: string): BroadcastAttemptRecord | null {
  const rec = loadMap()[txId]
  if (!rec) return null
  // MINOR-1: enforce the same 24h TTL markBroadcastAttempt prunes by.
  return Date.now() - rec.lastBroadcastMs < 24 * 60 * 60 * 1000 ? rec : null
}

/** Clears one record (e.g. after on-chain confirmation) or the whole store. */
export function clearBroadcastRecord(txId?: string): void {
  const map = loadMap()
  if (txId) {
    delete map[txId]
  } else {
    for (const key of Object.keys(map)) delete map[key]
  }
  saveMap(map)
}