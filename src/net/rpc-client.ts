/**
 * QAirgap — standalone RPC client (spec §12.3 Watch app, §13.2 hosting).
 *
 * Slim port of QKeep v0.1.3's proven `QKeepRpcClient` (qkeep-extension/src/lib/rpc/client.ts),
 * trimmed to the six operations the Watch app needs:
 *   - getTickSnapshot            (live/v1/tick-info | Bob qubic_getCurrentEpoch+getTickNumber)
 *   - getBalance                 (live/v1/balances/{id} | Bob qubic_getBalance)
 *   - broadcastTransaction       (live/v1/broadcast-transaction | Bob qubic_broadcastTransaction)
 *   - getTransactionByHash       (query/v1/getTransactionByHash | Bob, for moneyFlew polling)
 *   - getTransactionsForIdentity (query/v1/getTransactionsForIdentity | Bob, vault load, filter 20811)
 *   - getLastProcessedTick       (query/v1/getLastProcessedTick | Bob, archive-gated failover P0-1)
 *
 * Zero secrets: the Watch app holds public addresses only. Zero extension APIs:
 * settings live in localStorage (see standalone-settings.ts).
 */
import { bytesToBase64, bytesToHex, hexToBytes } from '../core/encoding'
import { addressToPublicKey32, transactionIdFromBytes } from './rpc-helpers'

export type NetworkPresetId = 'mainnet' | 'local-testnet' | 'custom'

export interface QAirgapNetworkSettings {
  preset: NetworkPresetId
  networkLabel: string
  primaryRpcUrl: string
  fallbackRpcUrls: string[]
  tickOffset: number
}

export interface ChainTickSnapshot {
  tick: number
  epoch: number
  initialTick?: number
  endpointUsed: string
}

export interface AccountBalanceSnapshot {
  identity: string
  balanceQu: bigint
  incomingAmountQu: bigint
  outgoingAmountQu: bigint
  tick: number
  latestIncomingTransferTick?: number
  latestOutgoingTransferTick?: number
  numberOfIncomingTransfers?: number
  numberOfOutgoingTransfers?: number
  endpointUsed: string
}

export interface BroadcastReceipt {
  txId: string
  endpointUsed: string
  rawResponse: unknown
}

export interface ArchiverLastProcessedTick {
  tickNumber: number
  epoch: number
  intervalInitialTick: number
  endpointUsed: string
}

/** Full archived-transaction record (Watch-side; core/tick-lead has the minimal watcher shape). */
export interface RpcTransactionRecord {
  hash: string
  source: string
  destination: string
  amountQu: bigint
  tickNumber: number
  timestampMs: number | null
  inputType: number
  inputSize: number
  inputBytes: Uint8Array
  signature64: Uint8Array | null
  moneyFlew: boolean | null
}

export interface GetIdentityTransactionsParams {
  identity: string
  sourceFilter?: string
  destinationFilter?: string
  inputTypeFilter?: number
  minTick?: number
  maxTick?: number
  offset?: number
  size?: number
}

export interface IdentityTransactionsPage {
  validForTick: number
  totalHits: number
  from: number
  size: number
  rawReturnedCount: number
  transactions: RpcTransactionRecord[]
  endpointUsed: string
}

export const MAINNET_PRESET: QAirgapNetworkSettings = {
  preset: 'mainnet',
  networkLabel: 'Qubic Mainnet',
  primaryRpcUrl: 'https://rpc.qubic.org',
  fallbackRpcUrls: ['https://api.qubic.org'],
  tickOffset: 10,
}

export const LOCAL_TESTNET_PRESET: QAirgapNetworkSettings = {
  preset: 'local-testnet',
  networkLabel: 'Local Testnet (AIO dev-kit)',
  primaryRpcUrl: 'http://127.0.0.1:50420/qubic',
  fallbackRpcUrls: ['http://127.0.0.1:41841', 'http://127.0.0.1:40420/qubic'],
  tickOffset: 5,
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
export { sleep }

/**
 * Deduplicates and orders endpoints. A `/qubic` JSON-RPC URL on a host that also
 * serves `/live/v1/*` REST automatically gets its base origin appended right after
 * (same trick QKeep uses — Bob and Qubic Live share rpc.qubic.org).
 */
function normalizeUrlList(settings: QAirgapNetworkSettings): string[] {
  const raw = [settings.primaryRpcUrl, ...settings.fallbackRpcUrls]
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const clean = item.trim().replace(/\/+$/, '')
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (clean.endsWith('/qubic')) {
      const originBase = clean.slice(0, -'/qubic'.length)
      if (originBase && !seen.has(originBase)) {
        seen.add(originBase)
        out.push(originBase)
      }
    }
  }
  return out
}

interface RawQueryTransactionJson {
  hash?: string
  txHash?: string
  source?: string
  sourceId?: string
  from?: string
  destination?: string
  destId?: string
  to?: string
  amount?: string | number
  tickNumber?: number | string
  tick?: number | string
  timestamp?: string | number
  inputType?: number | string
  inputSize?: number | string
  inputData?: string | null
  signature?: string | null
  moneyFlew?: boolean | null
}

function parseTimestampToMs(raw: string | number | undefined): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  if (Number.isFinite(num) && num > 0) {
    return num < 10_000_000_000 ? num * 1000 : num
  }
  const parsed = Date.parse(String(raw))
  return Number.isFinite(parsed) ? parsed : null
}

/** Decodes base64 `inputData` defensively (empty string / bad base64 -> empty bytes). */
function decodeRpcInputData(rawData: string | null | undefined): Uint8Array {
  if (!rawData) return new Uint8Array(0)
  try {
    return safeBase64ToBytes(rawData)
  } catch {
    return new Uint8Array(0)
  }
}

function safeBase64ToBytes(b64: string): Uint8Array {
  // Local helper so a malformed payload never throws out of the mapper.
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '')
  if (clean.length === 0) return new Uint8Array(0)
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function decodeRpcSignature64(raw: string | null | undefined): Uint8Array | null {
  if (!raw) return null
  try {
    const clean = raw.replace(/[^0-9a-fA-F]/g, '')
    if (clean.length < 128) return null
    return hexToBytes(clean.slice(0, 128))
  } catch {
    return null
  }
}

function mapRawQueryTransaction(raw: RawQueryTransactionJson): RpcTransactionRecord {
  const hash = String(raw.hash ?? raw.txHash ?? '').trim()
  const source = String(raw.source ?? raw.sourceId ?? raw.from ?? '').trim()
  const destination = String(raw.destination ?? raw.destId ?? raw.to ?? '').trim()
  const amountStr = String(raw.amount ?? '0').trim()
  let amountQu = 0n
  try {
    amountQu = BigInt(amountStr || '0')
  } catch {
    amountQu = 0n
  }
  const tickNumber = Number(raw.tickNumber ?? raw.tick ?? 0)
  const inputType = Number(raw.inputType ?? 0)
  const declaredSize = Number(raw.inputSize ?? 0)
  const inputBytes = decodeRpcInputData(raw.inputData)
  const inputSize = declaredSize > 0 ? declaredSize : inputBytes.byteLength
  const signature64 = decodeRpcSignature64(raw.signature)
  const moneyFlew = typeof raw.moneyFlew === 'boolean' ? raw.moneyFlew : null

  return {
    hash,
    source,
    destination,
    amountQu,
    tickNumber,
    timestampMs: parseTimestampToMs(raw.timestamp),
    inputType,
    inputSize,
    inputBytes,
    signature64,
    moneyFlew,
  }
}

function matchesClientSideTxFilters(
  tx: RpcTransactionRecord,
  params: GetIdentityTransactionsParams,
): boolean {
  const cleanId = params.identity.trim()
  if (tx.source !== cleanId && tx.destination !== cleanId) return false
  if (params.sourceFilter && tx.source !== params.sourceFilter.trim()) return false
  if (params.destinationFilter && tx.destination !== params.destinationFilter.trim()) return false
  if (params.inputTypeFilter !== undefined && tx.inputType !== params.inputTypeFilter) return false
  if (params.minTick !== undefined && tx.tickNumber < params.minTick) return false
  if (params.maxTick !== undefined && tx.tickNumber > params.maxTick) return false
  return true
}

function isJsonRpcEndpoint(url: string): boolean {
  return url.endsWith('/qubic')
}

function isLocalhostUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)
}

export class QairgapRpcClient {
  private readonly settings: QAirgapNetworkSettings
  private readonly fetchImpl: typeof fetch

  constructor(settings: QAirgapNetworkSettings, fetchImpl: typeof fetch = fetch) {
    this.settings = settings
    // Bind to the global receiver: some browsers invoke native fetch with a strict
    // receiver and throw "Illegal invocation" when called as a method of this object.
    this.fetchImpl = fetchImpl.bind(globalThis)
  }

  get networkLabel(): string {
    return this.settings.networkLabel
  }

  private async postJsonRpc<T>(endpoint: string, method: string, params: unknown[]): Promise<T> {
    const resp = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    if (!resp.ok) {
      throw new Error(`JSON-RPC HTTP ${resp.status} from ${endpoint}`)
    }
    const payload = (await resp.json()) as {
      result?: T
      error?: { code?: number; message?: string } | string
    }
    if (payload.error) {
      const msg =
        typeof payload.error === 'string'
          ? payload.error
          : payload.error.message || JSON.stringify(payload.error)
      throw new Error(`JSON-RPC ${method} error: ${msg}`)
    }
    if (payload.result === undefined) {
      throw new Error(`JSON-RPC ${method} missing result from ${endpoint}`)
    }
    return payload.result
  }

  private async withFallback<T>(opName: string, fn: (endpoint: string) => Promise<T>): Promise<T> {
    const endpoints = normalizeUrlList(this.settings)
    if (endpoints.length === 0) {
      throw new Error('No RPC endpoints configured')
    }
    const errors: string[] = []
    for (const ep of endpoints) {
      try {
        return await fn(ep)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        errors.push(`${ep}: ${message}`)
      }
    }
    throw new Error(`${opName} failed across all RPC endpoints (${errors.join(' | ')})`)
  }

  async getTickSnapshot(): Promise<ChainTickSnapshot> {
    return this.withFallback('getTickSnapshot', async (endpoint) => {
      if (isJsonRpcEndpoint(endpoint)) {
        const [epochRes, tickNum] = await Promise.all([
          this.postJsonRpc<{ epoch?: number; currentTick?: number; initialTick?: number }>(
            endpoint,
            'qubic_getCurrentEpoch',
            [],
          ),
          this.postJsonRpc<number | string>(endpoint, 'qubic_getTickNumber', []),
        ])
        const tick = Number(tickNum || epochRes?.currentTick || 0)
        const epoch = Number(epochRes?.epoch ?? 0)
        const initialTick = Number(epochRes?.initialTick ?? 0)
        if (!Number.isFinite(tick) || tick <= 0) {
          throw new Error(`Invalid tick ${String(tickNum)} from ${endpoint}`)
        }
        return {
          tick,
          epoch,
          ...(initialTick > 0 ? { initialTick } : {}),
          endpointUsed: endpoint,
        }
      }

      const resp = await this.fetchImpl(`${endpoint}/live/v1/tick-info`)
      if (!resp.ok) {
        throw new Error(`REST tick-info HTTP ${resp.status}`)
      }
      const data = (await resp.json()) as {
        tickInfo?: { tick?: number; epoch?: number; initialTick?: number }
        tick?: number
        epoch?: number
        initialTick?: number
      }
      const tick = Number(data.tickInfo?.tick ?? data.tick ?? 0)
      const epoch = Number(data.tickInfo?.epoch ?? data.epoch ?? 0)
      const initialTick = Number(data.tickInfo?.initialTick ?? data.initialTick ?? 0)
      if (!Number.isFinite(tick) || tick <= 0) {
        throw new Error(`REST tick-info returned non-positive tick (${tick})`)
      }
      return {
        tick,
        epoch,
        ...(initialTick > 0 ? { initialTick } : {}),
        endpointUsed: endpoint,
      }
    })
  }

  async getBalance(identity: string): Promise<AccountBalanceSnapshot> {
    const cleanId = identity.trim()
    addressToPublicKey32(cleanId) // validate format upfront

    return this.withFallback('getBalance', async (endpoint) => {
      if (isJsonRpcEndpoint(endpoint)) {
        const res = await this.postJsonRpc<{
          balance?: string | number
          incomingAmount?: string | number
          outgoingAmount?: string | number
          currentTick?: number
          latestIncomingTransferTick?: number
          latestOutgoingTransferTick?: number
          numberOfIncomingTransfers?: number
          numberOfOutgoingTransfers?: number
        }>(endpoint, 'qubic_getBalance', [cleanId])
        const incoming = BigInt(res.incomingAmount ?? res.balance ?? 0)
        const outgoing = BigInt(res.outgoingAmount ?? 0)
        const balance =
          res.balance !== undefined ? BigInt(res.balance) : incoming - outgoing
        return {
          identity: cleanId,
          balanceQu: balance,
          incomingAmountQu: incoming,
          outgoingAmountQu: outgoing,
          tick: Number(res.currentTick ?? 0),
          ...(res.latestIncomingTransferTick !== undefined
            ? { latestIncomingTransferTick: Number(res.latestIncomingTransferTick) }
            : {}),
          ...(res.latestOutgoingTransferTick !== undefined
            ? { latestOutgoingTransferTick: Number(res.latestOutgoingTransferTick) }
            : {}),
          ...(res.numberOfIncomingTransfers !== undefined
            ? { numberOfIncomingTransfers: Number(res.numberOfIncomingTransfers) }
            : {}),
          ...(res.numberOfOutgoingTransfers !== undefined
            ? { numberOfOutgoingTransfers: Number(res.numberOfOutgoingTransfers) }
            : {}),
          endpointUsed: endpoint,
        }
      }

      const resp = await this.fetchImpl(`${endpoint}/live/v1/balances/${cleanId}`)
      if (!resp.ok) {
        throw new Error(`REST balances HTTP ${resp.status}`)
      }
      const json = (await resp.json()) as {
        balance?: {
          id?: string
          balance?: string | number
          incomingAmount?: string | number
          outgoingAmount?: string | number
          validForTick?: number
          latestIncomingTransferTick?: number
          latestOutgoingTransferTick?: number
          numberOfIncomingTransfers?: number
          numberOfOutgoingTransfers?: number
        }
      }
      const b = json.balance ?? {}
      const incoming = BigInt(b.incomingAmount ?? b.balance ?? 0)
      const outgoing = BigInt(b.outgoingAmount ?? 0)
      const balance = b.balance !== undefined ? BigInt(b.balance) : incoming - outgoing
      return {
        identity: cleanId,
        balanceQu: balance,
        incomingAmountQu: incoming,
        outgoingAmountQu: outgoing,
        tick: Number(b.validForTick ?? 0),
        ...(b.latestIncomingTransferTick !== undefined
          ? { latestIncomingTransferTick: Number(b.latestIncomingTransferTick) }
          : {}),
        ...(b.latestOutgoingTransferTick !== undefined
          ? { latestOutgoingTransferTick: Number(b.latestOutgoingTransferTick) }
          : {}),
        ...(b.numberOfIncomingTransfers !== undefined
          ? { numberOfIncomingTransfers: Number(b.numberOfIncomingTransfers) }
          : {}),
        ...(b.numberOfOutgoingTransfers !== undefined
          ? { numberOfOutgoingTransfers: Number(b.numberOfOutgoingTransfers) }
          : {}),
        endpointUsed: endpoint,
      }
    })
  }

  /**
   * Broadcasts a signed transaction. On remote/mainnet configs stops at the first
   * accepted broadcast; on localhost testnet fans out across sibling endpoints so
   * transactions land reliably even when the relay link is idle (QKeep-proven).
   */
  async broadcastTransaction(signedTxBytes: Uint8Array): Promise<BroadcastReceipt> {
    const computedTxId = await transactionIdFromBytes(signedTxBytes)
    const endpoints = normalizeUrlList(this.settings)
    if (endpoints.length === 0) {
      throw new Error('No RPC endpoints configured')
    }

    const allLocal = endpoints.every(isLocalhostUrl)
    const errors: string[] = []
    let firstSuccess: BroadcastReceipt | null = null

    for (const endpoint of endpoints) {
      try {
        let rawResponse: unknown
        if (isJsonRpcEndpoint(endpoint)) {
          const hexWith0x = `0x${bytesToHex(signedTxBytes, false)}`
          rawResponse = await this.postJsonRpc<unknown>(endpoint, 'qubic_broadcastTransaction', [
            hexWith0x,
          ])
        } else {
          const resp = await this.fetchImpl(`${endpoint}/live/v1/broadcast-transaction`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ encodedTransaction: bytesToBase64(signedTxBytes) }),
          })
          if (!resp.ok) {
            const errBody = await resp.text()
            throw new Error(`REST broadcast HTTP ${resp.status}: ${errBody.slice(0, 120)}`)
          }
          rawResponse = await resp.json()
        }

        if (!firstSuccess) {
          firstSuccess = { txId: computedTxId, endpointUsed: endpoint, rawResponse }
        }
        if (!allLocal) {
          return firstSuccess
        }
      } catch (err) {
        errors.push(`${endpoint}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (firstSuccess) {
      return firstSuccess
    }
    throw new Error(`Broadcast failed across all RPC endpoints (${errors.join(' | ')})`)
  }

  async getTransactionByHash(txHash: string): Promise<RpcTransactionRecord | null> {
    const cleanHash = txHash.trim().toLowerCase()
    if (!cleanHash) return null

    return this.withFallback('getTransactionByHash', async (endpoint) => {
      if (isJsonRpcEndpoint(endpoint)) {
        const res = await this.postJsonRpc<RawQueryTransactionJson | null>(
          endpoint,
          'qubic_getTransactionByHash',
          [cleanHash],
        )
        if (!res) return null
        const mapped = mapRawQueryTransaction({ ...res, hash: res.hash || res.txHash || cleanHash })
        return mapped.tickNumber > 0 ? mapped : null
      }

      const resp = await this.fetchImpl(`${endpoint}/query/v1/getTransactionByHash`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: cleanHash }),
      })
      if (resp.status === 404) {
        return null
      }
      if (!resp.ok) {
        throw new Error(`REST getTransactionByHash HTTP ${resp.status}`)
      }
      const json = (await resp.json()) as
        | (RawQueryTransactionJson & { transaction?: RawQueryTransactionJson })
        | null
      if (!json) return null
      const inner = json.transaction ?? json
      const mapped = mapRawQueryTransaction({
        ...inner,
        hash: inner.hash || inner.txHash || cleanHash,
      })
      return mapped.tickNumber > 0 ? mapped : null
    })
  }

  async getTransactionsForIdentity(
    params: GetIdentityTransactionsParams,
  ): Promise<IdentityTransactionsPage> {
    const cleanId = params.identity.trim()
    addressToPublicKey32(cleanId)

    const offset = Math.max(0, Math.trunc(params.offset ?? 0))
    const size = Math.max(1, Math.min(250, Math.trunc(params.size ?? 100)))

    return this.withFallback('getTransactionsForIdentity', async (endpoint) => {
      // Query V1 REST: POST /query/v1/getTransactionsForIdentity
      const filters: Record<string, string> = {}
      if (params.sourceFilter) filters.source = params.sourceFilter.trim()
      if (params.destinationFilter) filters.destination = params.destinationFilter.trim()
      if (params.inputTypeFilter !== undefined) {
        filters.inputType = String(params.inputTypeFilter)
      }
      const hasFilters = Object.keys(filters).length > 0

      const ranges: Record<string, Record<string, string>> = {}
      if (params.minTick !== undefined || params.maxTick !== undefined) {
        ranges.tickNumber = {
          ...(params.minTick !== undefined ? { gte: String(params.minTick) } : {}),
          ...(params.maxTick !== undefined ? { lte: String(params.maxTick) } : {}),
        }
      }
      const hasRanges = Object.keys(ranges).length > 0

      const postQuery = (includeFilters: boolean) =>
        this.fetchImpl(`${endpoint}/query/v1/getTransactionsForIdentity`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identity: cleanId,
            ...(includeFilters && hasFilters ? { filters } : {}),
            ...(hasRanges ? { ranges } : {}),
            pagination: { offset, size },
          }),
        })

      let resp = await postQuery(true)
      // Spec §4.2 defensive rule: if an archive mirror rejects `filters` with HTTP 400,
      // retry once without `filters` and rely on mandatory client-side filter enforcement.
      if (resp.status === 400 && hasFilters) {
        resp = await postQuery(false)
      }
      if (!resp.ok) {
        throw new Error(`REST getTransactionsForIdentity HTTP ${resp.status}`)
      }

      const json = (await resp.json()) as {
        validForTick?: number | string
        hits?: { total?: number | string; from?: number | string; size?: number | string }
        transactions?: RawQueryTransactionJson[]
      }

      const rawTxs = Array.isArray(json.transactions) ? json.transactions : []
      const mapped = rawTxs.map(mapRawQueryTransaction)
      const filtered = mapped.filter((tx) => matchesClientSideTxFilters(tx, params))

      return {
        validForTick: Number(json.validForTick ?? 0),
        totalHits: Number(json.hits?.total ?? rawTxs.length),
        from: Number(json.hits?.from ?? offset),
        size: Number(json.hits?.size ?? size),
        rawReturnedCount: rawTxs.length,
        transactions: filtered,
        endpointUsed: endpoint,
      }
    })
  }

  async getLastProcessedTick(): Promise<ArchiverLastProcessedTick> {
    return this.withFallback('getLastProcessedTick', async (endpoint) => {
      if (isJsonRpcEndpoint(endpoint)) {
        // MINOR-3 caveat: Bob's JSON-RPC surface only exposes the LIVE tick
        // (qubic_getCurrentEpoch), which can run ahead of the indexed archive.
        // normalizeUrlList appends the base origin right after the /qubic URL,
        // so withFallback reaches /query/v1/getLastProcessedTick (true archive
        // position) on the next iteration; mainnet presets are REST-primary
        // anyway. On a pure /qubic setup the failover gate degrades gracefully
        // (evaluateFailoverSafety still requires txRecord === null).
        const epochRes = await this.postJsonRpc<{
          epoch?: number
          currentTick?: number
          initialTick?: number
        }>(endpoint, 'qubic_getCurrentEpoch', [])
        const tickNumber = Number(epochRes?.currentTick ?? 0)
        if (!Number.isFinite(tickNumber) || tickNumber <= 0) {
          throw new Error(`Invalid Bob tickNumber from ${endpoint}`)
        }
        return {
          tickNumber,
          epoch: Number(epochRes?.epoch ?? 0),
          intervalInitialTick: Number(epochRes?.initialTick ?? 0),
          endpointUsed: endpoint,
        }
      }

      const resp = await this.fetchImpl(`${endpoint}/query/v1/getLastProcessedTick`)
      if (!resp.ok) {
        throw new Error(`REST getLastProcessedTick HTTP ${resp.status}`)
      }
      const data = (await resp.json()) as {
        tickNumber?: number | string
        epoch?: number | string
        intervalInitialTick?: number | string
        lastProcessedTick?: {
          tickNumber?: number | string
          epoch?: number | string
          intervalInitialTick?: number | string
        }
      }
      const inner = data.lastProcessedTick ?? data
      const tickNumber = Number(inner.tickNumber ?? 0)
      if (!Number.isFinite(tickNumber) || tickNumber <= 0) {
        throw new Error(`REST getLastProcessedTick returned invalid tick (${tickNumber})`)
      }
      return {
        tickNumber,
        epoch: Number(inner.epoch ?? 0),
        intervalInitialTick: Number(inner.intervalInitialTick ?? 0),
        endpointUsed: endpoint,
      }
    })
  }
}