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

function loadMap(): DedupMap {
  try {
    const raw = globalThis.localStorage?.getItem(BROADCAST_DEDUP_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as DedupMap
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveMap(map: DedupMap): void {
  try {
    globalThis.localStorage?.setItem(BROADCAST_DEDUP_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // storage full/blocked: dedup stays in-memory for this session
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
  return loadMap()[txId] ?? null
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