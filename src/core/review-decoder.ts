/**
 * QAirgap — plain-English transaction review (spec §2.3, §4).
 *
 * Every field is decoded directly from `baseUnsignedTx` bytes — NEVER trusted from
 * unsigned-JSON helper fields (a malicious Watch can lie about everything else).
 *
 * NOTE: `buildPlainEnglishReview` is async (spec's sync signature predates the async K12
 * sponge) — required for 'k12-hashes' watchlist format lookups.
 */
import { bytesToHex } from './encoding.js'
import type { LoadedWatchlist } from './seed-auditor.js'
import { checkIdentityAgainstWatchlist } from './seed-auditor.js'
import type { QAirgapNetworkCode } from './constants.js'
import { QKP1_INPUT_TYPE } from './constants.js'
import { tryDecodeOffchainAnchor } from './offchain-anchor.js'
import type { DecodedUnsignedTx } from './tx-codec.js'

export type TxClassification = 'standard-transfer' | 'qkp1-anchor' | 'unknown-custom'
export type RiskLevel = 'normal' | 'caution' | 'danger'

export interface ReviewFieldRow {
  label: string
  value: string
  whatIsThis?: string // One-sentence plain-English microcopy (Noob Requirement #10)
  monospace?: boolean
  emphasis?: 'normal' | 'highlight' | 'warn' | 'danger'
}

export interface PlainEnglishTxReview {
  classification: TxClassification
  headline: string
  riskLevel: RiskLevel
  requiresExplicitDangerAck: boolean
  nonMainnetReplayWarning: string | null // Non-null whenever net !== 'm' (P0-4)
  watchlistAlert: string | null // Non-null if source or destination hits offline watchlist (P1-5)
  warnings: string[]
  summaryRows: ReviewFieldRow[]
  payloadRows: ReviewFieldRow[]
  rawPayloadHex: string
  isSelfTransfer: boolean
  inputType: number
  inputSize: number
}

const NON_MAINNET_WARNING =
  "WARNING: Qubic signatures are NOT locked to Testnet. Any signature you make here can also work on MAINNET. Never use a Mainnet seed for Testnet."

function formatQu(amountQu: bigint): string {
  const s = amountQu.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (amountQu === 0n) return '0 Qu (Free — No Funds Leave Wallet)'
  if (amountQu >= 1_000_000_000n) return `${s} Qu (${(Number(amountQu) / 1e9).toFixed(amountQu % 1_000_000_000n === 0n ? 0 : 1)} Billion Qu)`
  if (amountQu >= 1_000_000n) return `${s} Qu (${(Number(amountQu) / 1e6).toFixed(1)} Million Qu)`
  return `${s} Qu`
}

function blockify60(identity: string): string {
  // Full 60-char address in 4-char blocks (UI bolds first 8 & last 8)
  const blocks: string[] = []
  for (let i = 0; i < identity.length; i += 4) blocks.push(identity.slice(i, i + 4))
  return blocks.join(' ')
}

function hexDumpRows(bytes: Uint8Array): ReviewFieldRow[] {
  const rows: ReviewFieldRow[] = []
  for (let off = 0; off < bytes.length; off += 16) {
    const slice = bytes.slice(off, off + 16)
    const hexPart = Array.from(slice, (b) => (b as number).toString(16).padStart(2, '0')).join(' ')
    const ascii = Array.from(slice, (b) => {
      const c = b as number
      return c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '.'
    }).join('')
    rows.push({
      label: `@${off.toString(16).padStart(4, '0')}`,
      value: `${hexPart.padEnd(47, ' ')} |${ascii}|`,
      monospace: true,
    })
  }
  return rows
}

function commitmentShort(hex: string): string {
  return `${hex.slice(0, 12)}...${hex.slice(-6)}`
}

export async function buildPlainEnglishReview(params: {
  baseTx: DecodedUnsignedTx
  targetTicks: number[]
  liveTickHint?: number
  epochHint?: number
  net: QAirgapNetworkCode
  watchlist?: LoadedWatchlist | null
  isDemo?: boolean
}): Promise<PlainEnglishTxReview> {
  const { baseTx, targetTicks, net, watchlist, isDemo } = params
  if (targetTicks.length !== 1 && targetTicks.length !== 3) {
    throw new Error(`buildPlainEnglishReview: targetTicks must be length 1 or 3, got ${targetTicks.length}`)
  }
  const warnings: string[] = []
  const isSelfTransfer = baseTx.sourceIdentity === baseTx.destinationIdentity
  const anchor = baseTx.inputType === QKP1_INPUT_TYPE ? tryDecodeOffchainAnchor(baseTx.inputBytes) : null

  let classification: TxClassification
  let headline: string
  let riskLevel: RiskLevel = 'normal'
  let requiresExplicitDangerAck = false
  const payloadRows: ReviewFieldRow[] = []

  if (baseTx.inputType === 0 && baseTx.inputSize === 0) {
    // Case A: standard transfer
    classification = 'standard-transfer'
    headline = isSelfTransfer ? 'Send Qu (to your own wallet)' : 'Send Qu'
    if (baseTx.amountQu === 0n) {
      riskLevel = 'caution'
      warnings.push('0 Qu transfer with no data — did you mean to send a QKeep check-in?')
    }
  } else if (anchor !== null) {
    // Case B: QKP1 anchor — all 6 opcodes
    classification = 'qkp1-anchor'
    const nonceRow = (n: bigint): ReviewFieldRow => ({
      label: 'Vault Instance (#nonce)',
      value: n.toString(),
      whatIsThis: 'Identifies which QKeep vault this action belongs to.',
      monospace: true,
    })
    const epochRow = (e: number): ReviewFieldRow => ({
      label: 'Epoch Hint',
      value: String(e),
      whatIsThis: 'The epoch this action was prepared for (Qubic weeks run ~168 hours).',
    })
    switch (anchor.opcode) {
      case 0x01: {
        headline = 'QKeep Check-In ("I\'m Alive" Proof)'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          { label: 'Grace Window', value: `${anchor.graceEpochs} epochs`, whatIsThis: 'Time before reminders start.' },
          { label: 'Reminder (Nudge) Window', value: `${anchor.nudgeEpochs} epochs`, whatIsThis: 'How often you get nudged before the deadline.' },
          { label: 'Challenge Window', value: `${anchor.challengeEpochs} epochs`, whatIsThis: 'Time heirs have to veto an inheritance claim.' },
          { label: 'Heir Kit Code', value: anchor.kitCheckTagHex, whatIsThis: 'Matches the code printed on your Heir Recovery Kit.', monospace: true },
          { label: 'Heir Commitment', value: commitmentShort(anchor.beneficiaryCommitHex), whatIsThis: 'Hash commitment to your heir — proves the kit without revealing it.', monospace: true },
          { label: 'Kit Security', value: (anchor.flags & 1) === 1 ? 'Passphrase-Locked' : 'Bearer', whatIsThis: 'Whether your heir kit needs a passphrase to open.' },
          epochRow(anchor.anchorEpochHint),
        )
        break
      }
      case 0x02: {
        headline = 'QKeep Vacation Pause (+N Weeks)'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          { label: 'Grace Window', value: `${anchor.graceEpochs} epochs`, whatIsThis: 'Time before reminders start.' },
          { label: 'Reminder (Nudge) Window', value: `${anchor.nudgeEpochs} epochs` },
          { label: 'Challenge Window', value: `${anchor.challengeEpochs} epochs` },
          { label: 'Heir Kit Code', value: anchor.kitCheckTagHex, monospace: true },
          { label: 'Heir Commitment', value: commitmentShort(anchor.beneficiaryCommitHex), monospace: true },
          { label: 'Kit Security', value: (anchor.flags & 1) === 1 ? 'Passphrase-Locked' : 'Bearer' },
          {
            label: 'Extra Pause Time:',
            value: `+${anchor.extraGraceEpochs} epochs (~${anchor.extraGraceEpochs} weeks)`,
            whatIsThis: 'Extends your deadline while away.',
            emphasis: 'highlight',
          },
          epochRow(anchor.anchorEpochHint),
        )
        break
      }
      case 0x03: {
        headline = 'QKeep Change Heir (Rotate Beneficiary)'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          { label: 'New Heir Kit Code', value: anchor.newKitCheckTagHex, whatIsThis: 'Kit code for your NEW heir — the old kit stops working.', monospace: true },
          { label: 'New Heir Commitment', value: commitmentShort(anchor.newBeneficiaryCommitHex), monospace: true },
          { label: 'New Kit Security', value: (anchor.flags & 1) === 1 ? 'Passphrase-Locked' : 'Bearer' },
          epochRow(anchor.anchorEpochHint),
        )
        break
      }
      case 0x04: {
        headline = 'QKeep Start Inheritance Claim'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          {
            label: 'Revealed Heir Address:',
            value: blockify60(anchor.beneficiaryIdentity),
            whatIsThis: "Publishes your heir's address publicly on-chain and starts the veto countdown.",
            emphasis: 'highlight',
          },
          { label: 'Commitment Salt', value: anchor.saltHex, whatIsThis: 'Proves the revealed heir matches the original commitment.', monospace: true },
          epochRow(anchor.anchorEpochHint),
        )
        break
      }
      case 0x05: {
        headline = 'QKeep Finalize Inheritance Sweep'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          { label: 'Linked Claim Tx', value: anchor.claimInitiateTxId, whatIsThis: 'The earlier claim-initiate transaction this finalizes.', monospace: true },
          {
            label: 'Sweep Amount:',
            value: `${formatQu(baseTx.amountQu)} to ${blockify60(baseTx.destinationIdentity)}`,
            whatIsThis: 'Moves vault funds to the heir after the challenge window.',
            emphasis: baseTx.amountQu > 0n ? 'warn' : 'normal',
          },
        )
        break
      }
      case 0x06: {
        headline = 'QKeep Close / Deactivate Vault'
        payloadRows.push(
          nonceRow(anchor.vaultNonce),
          {
            label: 'Action:',
            value:
              baseTx.amountQu === 0n
                ? 'Deactivate in place (0 Qu)'
                : `Close & Move ${formatQu(baseTx.amountQu)} to ${blockify60(baseTx.destinationIdentity)}`,
            emphasis: baseTx.amountQu > 0n && !isSelfTransfer ? 'warn' : 'normal',
          },
          epochRow(anchor.anchorEpochHint),
        )
        break
      }
      default:
        headline = 'QKeep Action (unknown opcode)'
    }
    // Danger escalation (§4.3): value movement or non-self destination on 0x01..0x04.
    // MINOR-4: BOTH anomalies emit independent warnings (theft disguised as check-in = highest risk).
    if (anchor.opcode <= 0x04 && (baseTx.amountQu > 0n || !isSelfTransfer)) {
      riskLevel = 'danger'
      requiresExplicitDangerAck = true
      if (baseTx.amountQu > 0n) {
        warnings.push(`QKP1 anchor carries ${formatQu(baseTx.amountQu)} — unusual for a check-in-style action.`)
      }
      if (!isSelfTransfer) {
        warnings.push('QKP1 anchor sends to a DIFFERENT wallet — verify this is intentional.')
      }
    }
  } else {
    // Case C: unknown inputType or malformed QKP1
    classification = 'unknown-custom'
    headline = 'UNRECOGNIZED CUSTOM ACTION'
    riskLevel = 'danger'
    requiresExplicitDangerAck = true
    warnings.push(
      baseTx.inputType === QKP1_INPUT_TYPE
        ? 'inputType is QKP1 (20811) but the payload does not decode as a valid anchor — treat as unknown data.'
        : `inputType ${baseTx.inputType} (0x${baseTx.inputType.toString(16)}) is not a known Qubic type.`,
    )
    payloadRows.push(
      { label: 'inputType', value: `${baseTx.inputType} (0x${baseTx.inputType.toString(16)})`, monospace: true },
      { label: 'inputSize', value: `${baseTx.inputSize} bytes`, monospace: true },
      ...hexDumpRows(baseTx.inputBytes),
    )
  }

  // Watchlist alert (P1-5)
  let watchlistAlert: string | null = null
  if (watchlist) {
    const srcHit = await checkIdentityAgainstWatchlist(baseTx.sourceIdentity, watchlist)
    const dstHit = await checkIdentityAgainstWatchlist(baseTx.destinationIdentity, watchlist)
    if (srcHit || dstHit) {
      watchlistAlert = `WATCHLIST MATCH — ${watchlist.label} (${srcHit ? 'source' : ''}${srcHit && dstHit ? ' + ' : ''}${dstHit ? 'destination' : ''})`
      riskLevel = 'danger'
      requiresExplicitDangerAck = true
    }
  }

  // Non-mainnet replay warning (P0-4)
  const nonMainnetReplayWarning = net !== 'm' ? NON_MAINNET_WARNING : null

  // Summary rows (§4.1)
  const summaryRows: ReviewFieldRow[] = [
    {
      label: 'From (Your Wallet)',
      value: blockify60(baseTx.sourceIdentity),
      whatIsThis: 'The wallet that must sign this transaction.',
      monospace: true,
    },
    {
      label: 'To (Recipient)',
      value: `${blockify60(baseTx.destinationIdentity)} ${isSelfTransfer ? '(Your Own Wallet — Self-Transfer)' : '(External Wallet)'}`,
      emphasis: isSelfTransfer ? 'highlight' : 'warn',
      monospace: true,
    },
    {
      label: 'Amount',
      value: formatQu(baseTx.amountQu),
      emphasis: baseTx.amountQu > 0n ? 'warn' : 'normal',
    },
  ]

  // Time window rows
  if (targetTicks.length === 1) {
    const t = targetTicks[0] as number
    // MINOR-4: dynamic minute range from the actual lead at 1-2s/tick; fixed copy only as fallback
    let windowCopy = 'Valid for ~4 to 8 minutes'
    if (params.liveTickHint !== undefined) {
      const delta = t - params.liveTickHint
      if (delta > 0) {
        const minMin = Math.max(1, Math.round(delta / 60))
        const maxMin = Math.max(minMin + 1, Math.round((delta * 2) / 60))
        windowCopy = `Valid for ~${minMin} to ${maxMin} minutes`
      }
    }
    summaryRows.push({
      label: 'Time Window',
      value: windowCopy,
      whatIsThis: 'Qubic only accepts this transaction within a short window around the target tick.',
    })
    const lead = params.liveTickHint !== undefined ? ` (+${t - params.liveTickHint} from snapshot)` : ''
    summaryRows.push({
      label: 'Technical Details',
      value: `Tick ${t.toLocaleString('en-US')}${lead}`,
      monospace: true,
    })
  } else {
    summaryRows.push({
      label: 'Time Window',
      value: 'Auto-Retry Safety Window (3 Time Slots) — only ONE slot is ever sent.',
      whatIsThis: 'If the first slot misses, the next slot is tried automatically (0-Qu self-anchors) or after your confirmation (value transfers).',
    })
    summaryRows.push({
      label: 'Technical Details',
      value: targetTicks.map((t) => t.toLocaleString('en-US')).join(' / '),
      monospace: true,
    })
  }
  if (params.epochHint !== undefined) {
    summaryRows.push({ label: 'Epoch Snapshot', value: String(params.epochHint), monospace: true })
  }
  if (isDemo) {
    summaryRows.unshift({
      label: 'Practice Mode',
      value: 'PRACTICE MODE — FAKE TEST TRANSACTION (NEVER SENT ON-CHAIN)',
      emphasis: 'highlight',
    })
  }

  return {
    classification,
    headline,
    riskLevel,
    requiresExplicitDangerAck,
    nonMainnetReplayWarning,
    watchlistAlert,
    warnings,
    summaryRows,
    payloadRows,
    rawPayloadHex: bytesToHex(baseTx.inputBytes, true),
    isSelfTransfer,
    inputType: baseTx.inputType,
    inputSize: baseTx.inputSize,
  }
}