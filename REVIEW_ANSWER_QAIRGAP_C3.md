# QAirgap Commit 3 — Adversarial Review Report

**Scope:** Watch app (`src/watch/WatchApp.tsx`, `src/watch/BroadcastPanel.tsx`, `src/watch/main.tsx`, `watch.html`), online net layer (`src/net/rpc-client.ts`, `src/net/rpc-helpers.ts`, `src/net/standalone-settings.ts`, `src/net/dedup-store.ts`), QKP1 HEARTBEAT encoder (`src/core/offchain-anchor.ts`), target-aware build assertions (`scripts/build-airgap.mjs`, `src/__tests__/build-isolation.test.ts`), and shared UI touchpoints (`src/shared-ui/QrDisplay.tsx`).  
**Authority:** `QAirgap_SPEC_V2.md` (§3, §4, §5, §8.1–8.2, §9, §10.2–10.3, §12.1–12.3, §13, §15).  
**Independently Re-Verified Gates:**
- `npx tsc --noEmit`: **PASS** (0 errors)
- `npx vitest run`: **PASS** (129/129 tests, 10 suites)
- `npm run build`: **PASS** (`dist/QAirgap_Signer.html` 759.91 kB, `dist/QAirgap_Watch.html` 770.12 kB, all §13.1 assertions passed)

---

## Verdict: **NEEDS-REWORK**

Despite green CLI gates, Commit 3 has **6 blockers** and **6 major defects** in the Watch app and broadcast/failover/vault-load paths — most critically:
1. **`BroadcastPanel.onSendClick` broadcasts all 3 safety-net variants immediately upfront**, causing a live **double/triple-spend** on 3-tick paid transfers (`P0-1` violation).
2. **Failover loop races & state-machine bugs** cause intra-cycle double-broadcasts, immediate cascading failover to `t3` before `t2` settles, premature `halted` termination, and a spurious `+ 60` archiver offset that skips `t2` on mainnet and expires `t2` on local testnet.
3. **Network preset switcher silently leaves `primaryRpcUrl` pointed at `https://rpc.qubic.org` (Mainnet)** when switching to `local-testnet` and clicking **Save network** (and vice versa), while `BroadcastPanel` allows one-click broadcast across network mismatches.
4. **Practice Mode (`demo: true`) bundles are broadcast to live mainnet RPC** instead of hard-blocking in `DEMO_COMPLETE` (`practiceMode` prop is completely unused in `BroadcastPanel`).
5. **Tab B `loadVault` accepts attacker-sent incoming `QKP1` transactions** (missing `sourceFilter`/`destinationFilter`), allowing an attacker to spoof a victim's `beneficiaryCommitHash32` before the next check-in.
6. **"Download `.qubic-unsigned.json`"** downloads a **PNG image** (`QRCode.toDataURL`) saved with a `.json` extension, completely breaking the file-transfer fallback path.

---

## Findings (Blockers First)

### BLOCKERS

#### BLOCKER-1 (Front F2 / F1 — P0-1 Violation): `onSendClick` broadcasts ALL 3 safety-net variants immediately upfront (live double/triple-spend)
- **Evidence:** `src/watch/BroadcastPanel.tsx:139-151`, `src/watch/BroadcastPanel.tsx:266-288`
- **Detail:**
  ```ts
  // src/watch/BroadcastPanel.tsx:144-148
  for (const v of variantsRef.current) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await broadcastVariant(v)
    anyOk = anyOk || ok
  }
  ```
  Each safety-net variant (`t1 = N+120`, `t2 = N+240`, `t3 = N+360`) is an independent, cryptographically valid Qubic transaction with a distinct target tick and signature (Qubic has no account nonce). As established by the Dec 25 mainnet probes, `+120/+240/+360` are **all included** at their exact target ticks with `moneyFlew=true`.
  - **Counterexample (paid transfer):** User builds a 3-tick **Send Qu** of `1,000,000,000 Qu` from a wallet holding `3,000,000,000 Qu` and clicks **Send to Qubic Network**. `onSendClick` broadcasts `t1`, `t2`, AND `t3` back-to-back. All three execute on-chain → **3× spend (`3,000,000,000 Qu` lost instead of `1,000,000,000 Qu`)**.
  - **Violates Spec:** §12.1 (*"Only ONE is ever sent"*), §9 (`T+82s`: *"Watch broadcasts `t1` ONLY"*), §3.1 state machine.
  - **Cascading effects:**
    1. All 3 `txId`s are immediately recorded via `markBroadcastAttempt`, so `attempted` contains all 3 variants on poll #1 — permanently disarming the failover path (`candidates.length === 0` → `halt-no-variants`).
    2. `BroadcastPanel.tsx:266` requires `allDone` (ALL 3 variants terminal) before entering `confirmed`, instead of stopping immediately when the first variant confirms.
    3. `onSendClick` never calls `evaluateVariantEligibility` before broadcast (expired or `<35`-tick variants are broadcast unconditionally) and never checks `v.record` / `wasBroadcast(v.txId)` for cross-reload duplicate warning (`DUPLICATE_WARNING`, spec §3.1).
- **Concrete Fix:**
  1. On **Send to Qubic Network**, fetch a fresh `liveTick`, run `evaluateVariantEligibility` across variants in ascending tick order, and select **ONLY ONE** variant (the earliest `ready` unattempted variant, or `too-close-risky` only after explicit user confirmation; hard-block if all are `expired` or already in dedup without explicit override).
  2. For `amountQu > 0n`, snapshot `beforeBal = await client.getBalance(sourceIdentity)` **before** broadcasting that single variant.
  3. Only broadcast that one variant; enter `'tracking'` **after** the broadcast attempt resolves (or on timeout/5xx per P1-4 `BROADCAST_UNCERTAIN`).
  4. In the tracking loop, transition immediately to `'confirmed'` as soon as **any** variant confirms, discarding remaining unattempted variants.

---

#### BLOCKER-2 (Front F2): Failover loop has intra-cycle double-broadcast, non-terminal missed-variant cascade, overlapping `setInterval` race, and broken `+ 60` archiver offset
- **Evidence:** `src/watch/BroadcastPanel.tsx:142`, `src/watch/BroadcastPanel.tsx:177-179`, `src/watch/BroadcastPanel.tsx:212`, `src/watch/BroadcastPanel.tsx:223-249`, `src/watch/BroadcastPanel.tsx:293-294`
- **Detail (4 interacting defects in the tracking loop):**
  1. **Intra-cycle double-broadcast (`F2a`, lines 178 & 223-233):** `const attempted = new Set(current.filter((v) => v.record).map((v) => v.txId))` is snapshotted **once** before the `for (const v of current)` loop and is **never mutated** (`attempted.add(next.txId)` is missing) when `await broadcastVariant(next)` runs. If two earlier variants (`v0`, `v1`) have both missed (`archiverTick >= v1.tick + 60`) and `v2` is unattempted and ready, **both** loop iterations see `!attempted.has(v2.txId)` and **both call `broadcastVariant(v2)` in the same poll cycle**.
  2. **Non-terminal missed-variant cascade & premature halt (lines 223-249):** When `v0` triggers `auto-failover-0qu` and broadcasts `v1`, `v0.state` is **never marked terminal** (e.g. `'missed'`/`'superseded'`). Five seconds later on the next `poll()`, the loop hits `v0` again (`tx === null`, `archiverTick >= v0.tick + 60`, `attempted = {v0, v1}`), so `evaluateFailoverSafety` immediately returns `auto-failover-0qu` for `v2` **before `v1`'s target tick has even arrived**! Five seconds after that, `v0` is checked a third time with `attempted = {v0, v1, v2}`, `evaluateFailoverSafety` returns `halt-no-variants`, and line 246 executes `setPhase('halted')` — **killing the tracker while `v1` and `v2` are still live on-chain!**
  3. **Inter-cycle race (lines 142 & 293-294):** `setInterval(() => void poll(), POLL_MS)` has no in-flight mutex (`pollingRef`). If RPC fallbacks take >5s, two `poll()` runs overlap against the same `variantsRef.current` / `attempted` Set and can both call `broadcastVariant(next)`. Likewise, `onSendClick` sets `phase = 'tracking'` at line 142 *before* awaiting its own broadcast, starting `poll()` concurrently with the initial broadcast.
  4. **Spurious `+ 60` archiver offset breaks `t2` failover (`F2c`, line 212):**
     ```ts
     if (archiverTick !== null && archiverTick >= v.tick + 60)
     ```
     `archiverLagWarnTicks = 60` is a lag-warning threshold, **not** an extra wait past `v.tick`.
     - **Mainnet algebra (`safetyNetOffsets = [120, 240, 360]`, `broadcastReadyMinTicks = 60`):** `t2 - t1 = 120`. Waiting until `archiverTick >= t1 + 60` forces `liveTick >= t1 + 60 + lag`. For ANY archiver lag $\ge 1$ tick (or a poll landing 1 tick late), `remaining = t2 - liveTick <= 59 < 60` (`too-close-risky`), so `evaluateFailoverSafety` (`src/core/tick-lead.ts:189`, which requires `status === 'ready'`) **skips `t2` every single time**!
     - **Local testnet algebra (`safetyNetOffsets = [30, 60, 90]`):** `t1 + 60 === t2`, so `t2` is **100% guaranteed expired** (`remaining <= 0`) before failover is even evaluated!
- **Concrete Fix:**
  1. Track only the single **active** attempted variant (or explicitly mark missed variants with a terminal `'missed'` state once failover fires and skip `'missed'`/`'pending'` unattempted variants in `poll`).
  2. Update `attempted.add(next.txId)` synchronously before awaiting `broadcastVariant(next)`, and wrap `poll()` with an `inFlightRef` guard (or schedule the next `setTimeout` only in `finally`).
  3. Change `archiverTick >= v.tick + 60` to `archiverTick >= v.tick` (matching `evaluateFailoverSafety` in `src/core/tick-lead.ts:165` and spec §5.2/§9).

---

#### BLOCKER-3 (Front F3): Network preset switcher silently pairs `Local Testnet` with `https://rpc.qubic.org` (Mainnet) on Save, and `BroadcastPanel` allows one-click cross-network broadcast
- **Evidence:** `src/watch/WatchApp.tsx:411-413`, `src/watch/WatchApp.tsx:449-473`, `src/watch/WatchApp.tsx:483-490`, `src/watch/BroadcastPanel.tsx:83`, `src/watch/BroadcastPanel.tsx:364-373`, `src/watch/BroadcastPanel.tsx:398-405`
- **Detail:**
  1. **Preset/URL desync (`WatchApp.tsx:451-490`):** Opening Network settings initializes `draftRpcUrl = settings.primaryRpcUrl` (`'https://rpc.qubic.org'`). Clicking the **`local-testnet`** button calls `setSettings(...)` with `primaryRpcUrl: 'http://127.0.0.1:50420/qubic'` **but never updates `draftRpcUrl`**. Clicking **Save network** then executes:
     ```ts
     const next: QAirgapNetworkSettings = {
       ...settings,
       primaryRpcUrl: draftRpcUrl.trim() || settings.primaryRpcUrl,
     }
     ```
     This overwrites `primaryRpcUrl` back to `'https://rpc.qubic.org'` while keeping `preset: 'local-testnet'` (`netCode = 't'`, badge **`Local Testnet`**)! The user now believes they are on Local Testnet (`"net":"t"`, testnet tick offsets `+30/+60/+90`), while **every RPC query and transaction broadcast hits Mainnet (`https://rpc.qubic.org`)**! The exact reverse happens when switching from `local-testnet` back to `mainnet` and clicking Save.
  2. **Unblocked cross-network broadcast (`BroadcastPanel.tsx:364-405`):** When `bundle.net !== netCode`, `BroadcastPanel` renders only a `10px` amber pill (`NETWORK MISMATCH`) while keeping the green **Send to Qubic Network** button unconditionally enabled. Because Qubic's 80-byte tx header has **no chain ID** (spec `P0-4`), a testnet-signed bundle (`net: 't'`) is cryptographically valid on Mainnet if the same seed is funded, and one click broadcasts it straight to Mainnet (or leaks a Mainnet signature to a testnet/custom node).
- **Concrete Fix:**
  1. In `WatchApp.tsx`, update `setDraftRpcUrl(nextUrl)` whenever a preset button is clicked (or hold draft preset + draft URL together and apply them atomically on Save, using `presetFor(p)` from `src/net/standalone-settings.ts`). If the user edits the URL manually away from the preset's URL, flip `preset` to `'custom'`.
  2. In `BroadcastPanel.tsx`, hard-block `bundle.net !== netCode` when one side is `'t'` and the other is `'m'` (or require an explicit danger-acknowledgment checkbox confirming cross-network replay risk before enabling Send).

---

#### BLOCKER-4 (Front F7): Practice Mode (`demo: true`) bundles are NOT blocked from broadcasting to live mainnet RPC
- **Evidence:** `src/watch/BroadcastPanel.tsx:54`, `src/watch/BroadcastPanel.tsx:66`, `src/watch/BroadcastPanel.tsx:139-151`, `src/watch/BroadcastPanel.tsx:358-363`, `src/watch/BroadcastPanel.tsx:398-406`, `src/core/bundle-schema.ts:52`, `src/core/bundle-schema.ts:465`, `src/core/practice-demo.ts:6`
- **Detail:**
  - `practiceMode` is destructured at `BroadcastPanel.tsx:66` and **never referenced anywhere in the component**.
  - When a Practice-Mode signed bundle (`demo: true`, ticks `86,000,120 / 240 / 360`) is scanned, `parseAndVerifySignedBundle` carries `demo: true` through (protected by the K12 checksum) **and explicitly skips SchnorrQ verification** (`bundle-schema.ts:465`: `if (!decodedSigned.signatureValid && !isDemo)`).
  - `BroadcastPanel` displays green **`Signed bundle verified ✓`** with only a small `10px` purple `PRACTICE` pill and leaves the green **Send to Qubic Network** button live.
  - Clicking **Send to Qubic Network** calls `client.broadcastTransaction(signedTx)` directly against **live mainnet (`https://rpc.qubic.org/live/v1/broadcast-transaction`)**!
  - **What happens on-chain:** At tick `86,000,120`, if mainnet is behind 86M, RPC rejects with HTTP 400 (`tick greater than max tick`); if mainnet has passed 86M (or on a testnet past 86M), nodes silently drop it as an expired/old tick. Worse, because `demo: true` skips SchnorrQ verification, any forged demo bundle at a *current* mainnet tick still displays `Signed bundle verified ✓` and gets posted to mainnet RPC.
  - **Direct Spec Violation:** §3.1 (`(demo === true) --> [WATCH: DEMO_COMPLETE] (NEVER broadcasts!)`), `bundle-schema.ts:52` (*"Watch NEVER broadcasts demo bundles"*), and `practice-demo.ts:6`.
- **Concrete Fix:**
  1. In `BroadcastPanel.tsx`, if `parsed.bundle.demo === true`, **never call `client.broadcastTransaction`** (guard both in UI and inside `onSendClick`/`broadcastVariant`). Render a prominent purple **`PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)`** banner and a simulated **"Complete Practice Run (No Broadcast)"** button transitioning to a `DEMO_COMPLETE` state.
  2. Do not display green `Signed bundle verified ✓` when `demo === true` (or still verify signatures for `DEMO_SEED` and clearly label as `Practice bundle parsed — not broadcastable`).

---

#### BLOCKER-5 (Front F4 — Security): Tab B `loadVault` accepts attacker-sent incoming `QKP1` transactions (beneficiary commitment hijack)
- **Evidence:** `src/watch/WatchApp.tsx:167-206`, `src/net/rpc-client.ts:227`
- **Detail:**
  `loadVault` queries:
  ```ts
  // src/watch/WatchApp.tsx:171-175
  const page = await client.getTransactionsForIdentity({
    identity: addrClean,
    inputTypeFilter: QKP1_INPUT_TYPE,
    size: 100,
  })
  ```
  It passes **neither `sourceFilter: addrClean` nor `destinationFilter: addrClean`**, and never checks `tx.source === addrClean && tx.destination === addrClean && tx.amountQu === 0n` on the returned records.
  - **Attack vector:** `getTransactionsForIdentity` matches both `tx.source === cleanId` AND `tx.destination === cleanId` (`rpc-client.ts:227`). An attacker sends a `0-Qu` (or `1-Qu`) transaction **from the attacker's funded wallet TO the victim's vault identity** with `inputType = 20811` and a valid 64-byte `QKP1 HEARTBEAT` containing the **attacker's `beneficiaryCommitHash32`**, `kitCheckTag4`, and a newer `tickNumber`.
  - `loadVault` sorts descending by `tickNumber`, selects the attacker's incoming transaction as `latest`, and silently fills `vault.beneficiaryHex` and `vault.kitTagHex` with the attacker's values!
  - Because humans cannot memorize a 64-hex commitment hash on the Signer review screen, the victim signs and broadcasts their next Check-In with the **attacker's beneficiary commitment**.
- **Concrete Fix:**
  Pass `sourceFilter: addrClean, destinationFilter: addrClean` to `getTransactionsForIdentity`, AND assert `tx.source === addrClean && tx.destination === addrClean && tx.amountQu === 0n && tx.moneyFlew !== false` before accepting any record as a vault heartbeat.

---

#### BLOCKER-6 (Bonus — File Transport Broken): "Download `.qubic-unsigned.json`" downloads PNG QR image bytes instead of JSON
- **Evidence:** `src/watch/WatchApp.tsx:799-804`, `src/shared-ui/QrDisplay.tsx:15-22`, `src/shared-ui/QrDisplay.tsx:61-65`, `src/shared-ui/QrScannerModal.tsx:222`
- **Detail:**
  `WatchApp.tsx:799-804` renders:
  ```tsx
  <QrDisplay
    data={built.json}
    caption="Scan this with the offline Signer"
    downloadName="qairgap-unsigned.qubic-unsigned.json"
    downloadLabel="Download .qubic-unsigned.json"
  />
  ```
  Inside `QrDisplay.tsx:61-65`, the download anchor uses **`href={dataUrl}`** — where `dataUrl` is `QRCode.toDataURL(data, ...)` (a **`data:image/png;base64,...`** PNG image!), **NOT** the JSON string `data`!
  Clicking **Download `.qubic-unsigned.json`** writes raw PNG binary bytes into a `.qubic-unsigned.json` file. When loaded into `QAirgap_Signer.html` via **Load File Instead (`.json`)**, `await file.text()` feeds binary PNG garbage to `parseAndVerifyUnsignedBundle` and fails with `bundle JSON failed to parse`.
  This completely breaks:
  - the mandatory `transport === 'file-required'` path for payloads >300B / >950B (spec §8.2), and
  - the primary fallback when camera/photo QR decoding fails on mobile screens (noted in `TESTING.md` for OPPO Find N5).
  *(Note: the same bug exists in `src/signer/SignerApp.tsx:299` for `QAirgap_signed.json`.)*
- **Concrete Fix:**
  In `QrDisplay.tsx`, download `data` (the UTF-8 JSON bundle string) via a `new Blob([data], { type: 'application/json' })` object URL (revoked after click), or render separate **Download JSON** (`data`) and **Save QR PNG** (`dataUrl`) controls.

---

### MAJORS

#### MAJOR-1 (Front F2): Paid-transfer failover is completely unwired (`beforeBal`/`afterBal` omitted, manual modal has no Send button) + `moneyFlew` handling diverges from spec
- **Evidence:** `src/watch/BroadcastPanel.tsx:190-203`, `src/watch/BroadcastPanel.tsx:213-223`, `src/watch/BroadcastPanel.tsx:497-521`, `src/core/tick-lead.ts:199-252`
- **Detail:**
  1. **Missing `beforeBal` / `afterBal`:** `BroadcastPanel.tsx:213-223` never fetches or passes `beforeBal` or `afterBal` to `evaluateFailoverSafety`. In `src/core/tick-lead.ts:199-201`, `!beforeBal` unconditionally returns `{ action: 'wait-for-archiver' }`. Consequently, a paid (`>0 Qu`) or non-self transfer can **never** reach `require-manual-confirm` or `halt-balance-changed` (it either stays in `waiting-archive` forever or halts with `halt-no-variants`).
  2. **Dead manual-confirm modal (`BroadcastPanel.tsx:497-521`):** Even if `require-manual-confirm` were returned, the modal displays only an **"Understood"** button that closes the dialog and clears `failoverNotice` — it has **no button to broadcast `decision.nextTick`** and never shows `decision.balanceProofSummary`.
  3. **`moneyFlew: null` & 0-Qu confirmation (`F2b`, lines 190-203):**
     - When `getTransactionByHash` returns `tx !== null` with `moneyFlew: null` (e.g., archived-but-unfinalized, or Bob JSON-RPC omitting `moneyFlew`), lines 190 and 197 both fail, `evaluateFailoverSafety` returns `wait-for-archiver` (`tick-lead.ts:171`, so it is **safe against failover/double-spend**), and the loop stays in `'waiting-archive'`. However, if an RPC endpoint never populates `moneyFlew` (leaving it `null`), **both 0-Qu and >0-Qu transactions hang in `'waiting-archive'` indefinitely**.
     - Conversely, for a `0-Qu` transaction (`amountQu === 0n`), spec §3.1 specifies confirming on `found at tick == t AND (amountQu === 0n || record.moneyFlew === true)` and failing on-chain only when `amountQu > 0n && record.moneyFlew === false`. Line 197 marks a `0-Qu` check-in with `moneyFlew === false` as `'failed'`.
- **Concrete Fix:**
  1. Before broadcasting a paid/non-self variant, fetch `beforeBal = await client.getBalance(sourceIdentity)` (capturing `tick`, `outgoingAmountQu`, `numberOfOutgoingTransfers`, `latestOutgoingTransferTick`). When `archiverTick >= v.tick && tx === null`, fetch a fresh `afterBal` and pass both to `evaluateFailoverSafety`.
  2. Store the pending `{ nextTick, nextTxId, balanceProofSummary }` from `require-manual-confirm` and wire a **"Send Slot N Now"** button in the confirmation modal that calls `broadcastVariant(next)`.
  3. Match spec §3.1 confirmation logic: confirm when `tx && tx.tickNumber === v.tick && (v.amountQu === 0n || tx.moneyFlew === true)`, fail when `tx && v.amountQu > 0n && tx.moneyFlew === false`, and stay in `'waiting-archive'` only while `v.amountQu > 0n && tx.moneyFlew === null`.

---

#### MAJOR-2 (Front F9): Countdown progress bar numerator is inverted (stuck at 2% until expiry) and remaining minutes never decrement
- **Evidence:** `src/watch/WatchApp.tsx:351-365`, `src/watch/WatchApp.tsx:811-820`
- **Detail (Algebra):**
  Line 816 computes bar width as:
  $$\text{raw\%} = \frac{\text{built.liveTickAtBuild} - \text{tickSnap.tick}}{\max(1,\; \text{target} - \text{built.liveTickAtBuild})} \times 100,\qquad \text{width\%} = \min\!\big(100,\; \max(2,\; \text{raw\%})\big)$$
  Let `liveTickAtBuild = 86,000,000` and `target = 86,000,120` (denominator = `120`):
  - At build (`tick = 86,000,000`): numerator $= 0 \implies \text{raw\%} = 0\% \implies \text{width} = 2\%$.
  - Halfway (`tick = 86,000,060`): numerator $= -60 \implies \text{raw\%} = -50\% \implies \max(2, -50) = \mathbf{2\%}$ (**stuck!**).
  - 1 tick left (`tick = 86,000,119`): numerator $= -119 \implies \text{raw\%} = -99.17\% \implies \max(2, -99.17) = \mathbf{2\%}$ (**stuck!**).
  - At target (`tick = 86,000,120`): `countdown.expired === true` $\implies$ **suddenly jumps from `2%` to `100%`**.
  - On a backward tick jump (`tick = 85,999,940 < liveTickAtBuild`): numerator $= +60 \implies \text{width} = \mathbf{50\%}$ (**grows backward!**).

  **Additional countdown bugs (`WatchApp.tsx:357-363`):**
  - `minSec` and `maxSec` read the static build-time `built.estSecondsRange[0]` instead of `remaining * 1` / `remaining * 2`, so the displayed `(~X–Y min)` text **never decrements** as `remaining` approaches 0.
  - In Practice Mode (`built.demo === true`), `countdown` subtracts the live mainnet `tickSnap.tick` from the fake demo target `86,000,120`, producing nonsensical millions of ticks remaining (or instant expiry).
- **Concrete Fix:**
  - Flip the numerator to elapsed ticks:
    ```ts
    const elapsed = (tickSnap?.tick ?? built.liveTickAtBuild) - built.liveTickAtBuild
    const total = Math.max(1, built.targetTicks[0]! - built.liveTickAtBuild)
    const pct = Math.min(100, Math.max(2, (elapsed / total) * 100))
    ```
  - Compute `minSec: remaining, maxSec: remaining * 2` from live `remaining`.
  - Suppress or simulate the countdown when `built.demo === true`.

---

#### MAJOR-3 (Front F3): `BroadcastPanel` never renders sender/recipient addresses and lacks a `sessionMismatch` confirmation gate
- **Evidence:** `src/watch/BroadcastPanel.tsx:311-321`, `src/watch/BroadcastPanel.tsx:369-396`
- **Detail:**
  - `summaryRows` computes `src` and `dst` (`lines 317-318`), but the JSX (`lines 376-395`) renders **only** `tick`, `amount`, truncated `txId`, `inputType`, and `(self)` — **never rendering `row.src` or `row.dst`**!
  - When `matchesActiveSession === false` (user scanned a bundle not built in this session), the banner says *"NOT THE BUNDLE YOU BUILT — verify before sending"*, yet the user cannot even see who is paying or receiving the Qu!
  - Spec §3.1 specifies `SESSION_MISMATCH_WARN (confirm to proceed)`, whereas currently the green Send button is immediately clickable without confirmation.
- **Concrete Fix:**
  Display full `From` (`src`) and `To` (`dst`) identities (plus decoded QKP1 action summary if `inputType === 20811`) in the pre-broadcast card, and require an explicit confirmation checkbox when `sessionMismatch === true`.

---

#### MAJOR-4 (Front F4): Tab B `loadVault` silently strips `HAS_KIT_PASSPHRASE` (`flags`), lacks pagination/ordering protection (>100 rows / ascending archive), and rejects `EXTEND_GRACE` (`0x02`)
- **Evidence:** `src/watch/WatchApp.tsx:41-52`, `src/watch/WatchApp.tsx:167-212`, `src/watch/WatchApp.tsx:292-300`, `src/net/rpc-client.ts:575-609`
- **Detail:**
  1. **Silent `flags` wipe (`WatchApp.tsx:195-206, 292-300`):** `VaultState` does not store `anchor.flags`, and Tab B's `encodeOffchainHeartbeatAnchor(...)` omits `flags` (defaulting to `0x00`). Loading a passphrase-locked QKeep vault (`flags: 0x01` = `HAS_KIT_PASSPHRASE`) and building a check-in silently downgrades `flags` to `0x00` (`Bearer`) on-chain!
  2. **Stale heartbeat on ascending/capped (>100) responses (`F4a`):** `loadVault` fetches a single page `{ offset: 0, size: 100 }` without any `sort` parameter and never checks `page.totalHits > page.rawReturnedCount`.
     - If an archive returns ascending order (oldest first) and the vault has >100 heartbeats (or >100 total txs on the HTTP 400 fallback path where `filters` are stripped!), `offset: 0, size: 100` returns only the **oldest 100 records**; client-side descending sort then picks a **stale heartbeat** (stale `vaultNonce` / stale `beneficiaryHex`) as "latest".
     - Even with descending order, on the HTTP 400 fallback path an address with >100 non-QKP1 transactions newer than its latest heartbeat returns 0 matches.
  3. **Rejects `EXTEND_GRACE` (`0x02`):** `WatchApp.tsx:190` rejects any latest anchor with `opcode !== 0x01`, even though `EXTEND_GRACE` (`0x02`) is a valid vault heartbeat carrying the exact same `vaultNonce`/timers/commitment fields (so a user returning from vacation pause cannot auto-load their vault).
- **Concrete Fix:**
  1. Persist `flags: anchor.flags` in `VaultState` (both `loadVault` and `applyPastedTx`) and pass `flags: vault.flags` into `encodeOffchainHeartbeatAnchor`.
  2. Accept `anchor.opcode === OffchainAnchorOpcode.HEARTBEAT || anchor.opcode === OffchainAnchorOpcode.EXTEND_GRACE` (while still halting/warning if the latest anchor is `UPDATE_BENEFICIARY`, `CLAIM_*`, or `CANCEL_WITHDRAW`).
  3. Paginate when `page.totalHits > page.from + page.rawReturnedCount` (walking pages or starting from `Math.max(0, totalHits - size)` if ascending is detected by comparing `transactions[0].tickNumber < transactions[last].tickNumber`), and warn if truncation prevents scanning all history.

---

#### MAJOR-5 (Front F6): Custom RPC endpoints are silently broken in BOTH hosted and downloadable Watch copies due to strict static CSP; `watch.html` diverges from Spec §10.2
- **Evidence:** `watch.html:6`, `src/watch/WatchApp.tsx:444-496`, `.github/workflows/pages.yml:31`, `QAirgap_SPEC_V2.md:811-816`, `README.md:19`
- **Detail:**
  1. **Actual CSP vs brief/spec:** `watch.html:6` does **not** have `http://127.0.0.1:* http://localhost:*` (nor Spec §10.2's `connect-src https: http://127.0.0.1:* http://localhost:*; ... form-action 'none';`). Instead, it hardcodes exactly 8 origins:
     `connect-src https://rpc.qubic.org https://api.qubic.org http://127.0.0.1:50420 http://127.0.0.1:41841 http://127.0.0.1:40420 http://localhost:50420 http://localhost:41841 http://localhost:40420` (and omits `form-action 'none'`).
  2. **Mixed content on HTTPS GitHub Pages (`F6a`):** Under W3C Secure Contexts / Mixed Content Level 2, loopback (`http://127.0.0.1` and `http://localhost`) are **potentially trustworthy origins**, so **Chromium and Firefox** exempt them from mixed-content blocking on `https://zuqka73.github.io/qairgap/`. **However:** (a) **Safari/WebKit** can still block `http://127.0.0.1`/`localhost` from HTTPS pages as mixed content, (b) **Chrome Private Network Access (PNA)** sends `Access-Control-Request-Private-Network: true` preflights that fail unless the local dev server returns `Access-Control-Allow-Private-Network: true`, and (c) any localhost port other than `50420/41841/40420` is blocked by `watch.html`'s CSP.
  3. **Custom RPC silently broken in BOTH copies (`F6b`):** Because `watch.html` is bundled verbatim into **both** the GitHub Pages copy (`dist/index.html`) **and** the downloadable standalone `dist/QAirgap_Watch.html`, **any** custom host typed into the Network settings UI (`preset: 'custom'`) is blocked by the browser's CSP in **both copies**, surfacing only a generic `TypeError: Failed to fetch` with no CSP explanation. It is **not** documented in the UI (and `README.md:19` contradicts the UI by claiming `rpc.qubic.org only (CSP-locked)`).
- **Concrete Fix:**
  Choose one coherent design:
  - **Option A (Spec §10.2, recommended for Watch since it holds zero secrets):** Update `watch.html:6` to `connect-src https: http://127.0.0.1:* http://localhost:*;` and add `form-action 'none';`, so custom HTTPS RPCs and arbitrary localhost ports actually work (and document Safari mixed-content / Chrome PNA caveats for HTTPS→localhost).
  - **Option B (Strict host lock):** Keep the narrow `connect-src` allowlist, **remove** the `custom` preset + arbitrary URL text input from `WatchApp.tsx` (or validate against the allowlist with an explicit UI explanation), and update `README.md` to accurately list the allowed hosts/ports.

---

#### MAJOR-6 (Bonus — Tab B Readiness Bug): Check-in readiness checks `>= 1_000_000n` (1 Million Qu) while claiming `≥ 1 Qu`, and fails to block `0 Qu` check-ins
- **Evidence:** `src/watch/WatchApp.tsx:367-372`, `src/watch/WatchApp.tsx:534-548`, `QAirgap_SPEC_V2.md:38, 508`
- **Detail:**
  ```tsx
  // src/watch/WatchApp.tsx:538-542
  {balance
    ? balance.balanceQu >= 1_000_000n
      ? '✓ Free check-in ready (≥ 1 Qu)'
      : 'Needs ≥ 1 Qu for free check-in'
    : 'Check-in readiness unknown'}
  ```
  Qubic Qu has **zero decimal places**: `1 Qu === 1n`, NOT `1_000_000n`. A funded wallet holding e.g. `10,000 Qu` (10,000× more than required) displays the amber warning `Needs ≥ 1 Qu for free check-in`. Conversely, spec §3.2 mandates hard-blocking Tab B check-in builds when `balance.balanceQu < 1n` (`0 Qu` wallets have 0-Qu txs silently dropped on-chain), which `doBuild` does not enforce.
- **Concrete Fix:**
  Change `1_000_000n` → `1n` at `WatchApp.tsx:368` and `WatchApp.tsx:539`, and reject Tab B `doBuild` when `balance !== null && balance.balanceQu < 1n` with the spec §3.2 copy.

---

### MINORS

#### MINOR-1 (Front F8 / F2d): `dedup-store.ts` lacks its documented in-memory fallback map and mishandles corrupt JSON arrays; `wasBroadcast` is unused
- **Evidence:** `src/net/dedup-store.ts:24-41`, `src/net/dedup-store.ts:78-86`
- **Detail:**
  - Line 28 checks `parsed && typeof parsed === 'object'` without `!Array.isArray(parsed)`. If `localStorage` contains `"[]"`, `loadMap()` returns an Array; setting string keys (`map[txId] = record`) attaches non-indexed expando properties that `JSON.stringify` silently strips (`"[]"`), permanently dropping all dedup writes.
  - Line 40 comments `// storage full/blocked: dedup stays in-memory for this session`, but there is **no module-level in-memory fallback map** (spec §10.3 `P2-5`). When `localStorage` throws `SecurityError`/`QuotaExceededError`, `getBroadcastRecord`/`wasBroadcast` always return `null`/`false` across re-scans within the same session and `attempts` never increments past `1`.
  - `wasBroadcast` (`dedup-store.ts:78-82`) is never called; `getBroadcastRecord` returns records older than 24h without checking TTL.
- **Concrete Fix:**
  Add a module-level `let memoryFallback: DedupMap = {}` synchronized on read/write when `localStorage` throws; reject `Array.isArray(parsed)` in `loadMap()`; enforce the 24h TTL inside `getBroadcastRecord` as well.

---

#### MINOR-2 (Front F5): `encodeOffchainHeartbeatAnchor` omits u8 range validation on `params.flags`
- **Evidence:** `src/core/offchain-anchor.ts:218-265`
- **Detail:**
  Every other parameter mirrors `tryDecodeOffchainAnchor` bounds strictly, but `params.flags` is assigned directly via `buf[6] = params.flags ?? 0`. Passing `flags: 256`, `-1`, `1.5`, or `NaN` silently coerces/truncates modulo 256 (`256 → 0`, `-1 → 255`, `NaN → 0`) instead of throwing `RangeError`, breaking round-trip field equality claimed in the JSDoc (`lines 213-216`).
- **Concrete Fix:**
  ```ts
  const flags = params.flags ?? 0
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
    throw new RangeError('flags must be an integer 0..255')
  }
  ```

---

#### MINOR-3 (Front F2): `getLastProcessedTick()` on `/qubic` Bob JSON-RPC endpoints returns live `currentTick`, not archiver processed tick
- **Evidence:** `src/net/rpc-client.ts:624-639`
- **Detail:**
  When `isJsonRpcEndpoint(endpoint)` is true (e.g., `local-testnet` `http://127.0.0.1:50420/qubic`), `getLastProcessedTick()` calls `qubic_getCurrentEpoch` and returns `epochRes.currentTick`. If Bob's indexed/archived transaction store lags behind `currentTick`, `archiverProcessedTick >= v.tick` can become true before `getTransactionByHash` has indexed `v.tick`, weakening the `P0-1` archive-proven guarantee on `/qubic` endpoints.
- **Concrete Fix:**
  Prefer `/query/v1/getLastProcessedTick` (the stripped base origin appended by `normalizeUrlList`) when available, or query a dedicated Bob archive-status method if supported; document the `/qubic` caveat otherwise.

---

#### MINOR-4 (Bonus — Live Address Checksum): `isValidQubicAddress` skips K12 checksum verification
- **Evidence:** `src/net/rpc-helpers.ts:9-11`, `src/watch/WatchApp.tsx:504`, `src/watch/WatchApp.tsx:576`
- **Detail:**
  `isValidQubicAddress` only tests `/^[A-Z]{60}$/`. Independently verified via `@qubic-labs/core`: `publicKeyFromIdentity` rejects 1-char typos and `'A'.repeat(60)` with `identity60 checksum mismatch`. Skipping that check causes typo'd 60-char addresses to render with a green valid border in `WatchApp.tsx` (spec §12.3 calls for live checksum validation), failing only later at Build time.
- **Concrete Fix:**
  Wrap `publicKeyFromIdentity(clean)` (plus non-null 32B check) inside `try/catch` in `isValidQubicAddress`.

---

#### MINOR-5 (Bonus — Spec §3.1 / §5 / §8.1 Watch Omissions): Missing `BROADCAST_UNCERTAIN` handling, `assertMonotonicTick`, `epochRolloverHint`, and `QAirgapReceiptV1` fields
- **Evidence:** `src/watch/BroadcastPanel.tsx:127-135`, `src/watch/BroadcastPanel.tsx:271-284`, `src/watch/WatchApp.tsx:125-133`, `src/core/tick-lead.ts:259-283`
- **Detail:**
  1. **P1-4 `BROADCAST_UNCERTAIN`:** If `client.broadcastTransaction` fails due to a network timeout or HTTP 5xx (where the node may still have accepted the tx), `broadcastVariant` catches and returns `false` without recording `txId` in dedup or transitioning to `tracking` — allowing an immediate unsafe retry before `v.tick` settles.
  2. `assertMonotonicTick` and `epochRolloverHint` (`src/core/tick-lead.ts`) are implemented and tested in core but never called in `WatchApp.tsx` or `BroadcastPanel.tsx`.
  3. Downloaded receipt JSON (`BroadcastPanel.tsx:271-284`) omits required `QAirgapReceiptV1` fields from spec §8.1 (`schema`, `sourceIdentity`, `destinationIdentity`, `confirmedEpoch`, `moneyFlew`, `inputType`, `inputSize`, `inputDataHex`, `signatureHex`, `signedTxK12Hex`, `endpointUsed`).

---

### NITS

- **NIT-1 (`scripts/build-airgap.mjs:91`):** Module-graph check `/src\/net\//` uses forward slashes only; on Windows, Rollup module paths may contain backslashes — use `/src[\\/]net[\\/]/`. Consider also asserting that the Watch bundle contains zero Signer-only modules (`src/signer/`, `seed-auditor`, `entropy`).
- **NIT-2 (`src/watch/WatchApp.tsx:205`):** `totalHeartbeats: page.totalHits` misreports the unfiltered transaction count whenever `getTransactionsForIdentity` falls back on HTTP 400 (stripping `filters`). Use `page.transactions.length` (or flag when fallback stripped server filters).
- **NIT-3 (`src/watch/WatchApp.tsx:214-224`):** P0-3 sensitive-kit clearing runs on button click (**Use pasted tx**); also checking/clearing inside `onChange` (or `onPaste`) avoids keeping secret kit JSON in textarea state until submit.
- **NIT-4 (`src/watch/WatchApp.tsx` & docs):** Persistent 4-step `StepProgressBar` (spec §12.1) is not rendered in `WatchApp.tsx`. `README.md:62` says `12 suites` while `TESTING.md:12` says `10 suites` (and `TESTING.md`'s suite table lists 9, omitting `review-fixes.test.ts`). `README.md:19` says `rpc.qubic.org only`, omitting `api.qubic.org` and the 3 localhost ports.
- **NIT-5 (Verification brief magic note):** The brief summary mentions `0x514b5031 LE`; the actual code constant `QKEEP_OFFCHAIN_MAGIC = 0x31504b51` (`src/core/offchain-types.ts:15`) written LE produces bytes `0x51 0x4b 0x50 0x31` = ASCII `"QKP1"` in memory, which is **correct** and matches mainnet QKeep.

---

## Checked and CLEAN

The following fronts and invariants were adversarially traced and **confirmed clean** (no counterexample found):

1. **F1 — Byte-exact signed variant reconstruction & txId guard (`src/watch/BroadcastPanel.tsx:116-126`, `src/core/bundle-schema.ts:155-166, 429-437, 449-470`, `src/core/tx-codec.ts:192-214`):**
   - `parseAndVerifySignedBundle` enforces `sigs.length === 1 || 3`, exact `{t, s}` keys, `typeof s === 'string'`, canonical Base64 decoding to 64 bytes, `assertStrictlyAscendingU32(ticks, 'sigs.t')` (`v <= values[i - 1]` strictly rejects duplicate or descending ticks), and `sigs[0].t === baseTx.tick`.
   - `BroadcastPanel.broadcastVariant` looks up `sig` uniquely by `s.t === v.tick`, rebuilds `cloneUnsignedTxWithTick(base64ToBytes(parsed.bundle.b), v.tick)` and `assembleSignedTx(variantUnsigned, base64ToBytes(sig.s))` identically to the verifier, and checks `await transactionIdFromBytes(signedTx) !== v.txId`. Because `transactionId` is a 256-bit K12 digest over the full signed byte array (80B header + payload + 64B signature), any byte, tick, signature, or stale-`parsed`-closure mismatch is cryptographically caught and aborts before broadcast. *(Note: the BLOCKER-1 issue is broadcasting all 3 variants upfront, not a tick/sig pairing mismatch.)*

2. **F2(c) Core Engine — `evaluateFailoverSafety` (`src/core/tick-lead.ts:146-253`):**
   - Verified all guards inside the core decision function: rejects non-integer/NaN ticks (line 162); hard-waits if `archiverProcessedTick < failedVariantTick` (line 165) or `txRecord !== null` (line 171); restricts `auto-failover-0qu` strictly to `amountQu === 0n && isSelfTransfer` AND `status === 'ready'` (lines 185-195); for any `amountQu > 0n` or `!isSelfTransfer`, requires `beforeBal` with `beforeBal.tick < failedVariantTick`, `afterBal` with `afterBal.tick >= failedVariantTick`, no `latestOutgoingTransferTick >= failedVariantTick`, and unchanged `outgoingAmountQu` + `numberOfOutgoingTransfers`, returning at most `require-manual-confirm` (never auto-broadcast). All F2 defects live in the `BroadcastPanel.tsx` caller, not in `tick-lead.ts`.

3. **F4(b) — Client-side HTTP 400 fallback filtering (`src/net/rpc-client.ts:222-234, 588-609`):**
   - When `/query/v1/getTransactionsForIdentity` returns HTTP 400 with `hasFilters === true`, `rpc-client.ts:591-593` retries once omitting `filters`, maps every returned record via `mapRawQueryTransaction`, and filters through `matchesClientSideTxFilters(tx, params)`. Verified that `params.inputTypeFilter !== undefined && tx.inputType !== params.inputTypeFilter` (plus identity, source, destination, minTick, maxTick) is strictly enforced on the returned page.

4. **F4(c) — P0-3 Sensitive Recovery Kit Detection (`src/watch/WatchApp.tsx:219-223`, `src/core/bundle-schema.ts:81, 87-105, 402-405`):**
   - Verified `detectSensitiveRecoveryKitJson` runs both a regex fast-path (`/"(saltHex|heirSeed|wrapKeyHex|offchainClaim)"\s*:/`) and a recursive `JSON.parse` walk (depth ≤ 8, objects and arrays) catching nested keys and JSON unicode escapes (e.g., `\u0073altHex`). Confirmed it fires before `JSON.parse`/`atob` in Tab B's `applyPastedTx` and before kind dispatch in `parseAndVerifySignedBundle`.

5. **F5 — QKP1 HEARTBEAT 64-byte wire layout & primary validation bounds (`src/core/offchain-anchor.ts:43-105, 195-275`, `src/core/offchain-types.ts:14-33`):**
   - Re-derived every byte offset and endianness against `offchain-types.ts` and `tryDecodeOffchainAnchor`:
     - `0..3`: `QKEEP_OFFCHAIN_MAGIC` (`0x31504b51` u32LE → bytes `51 4b 50 31` `"QKP1"`) — exact.
     - `4`: version `1` (u8) — exact.
     - `5`: opcode `0x01` `HEARTBEAT` (u8) — exact.
     - `6`: `flags` (u8) — offset exact (only u8 range validation missing, see MINOR-2).
     - `7`: reserved `0x00` (from zero-initialized `Uint8Array(64)`) — exact.
     - `8..9`: `anchorEpochHint` u16LE (`0..9999`) — exact.
     - `10..11`: reserved `0x00, 0x00` — exact.
     - `12..43`: `beneficiaryCommitHash32` (32B, non-zero) — exact.
     - `44..47`: `kitCheckTag4` (4B) — exact.
     - `48..55`: `vaultNonce` u64LE via `new DataView(buf.buffer).setBigUint64(48, params.vaultNonce, true)` (`byteOffset === 0` on fresh buffer, `1n..0xffffffffffffffffn`) — exact.
     - `56..57`: `graceEpochs` u16LE (`2..52`) — exact.
     - `58..59`: `nudgeEpochs` u16LE (`1..12`) — exact.
     - `60..61`: `challengeEpochs` u16LE (`1..12`) — exact.
     - `62..63`: `extraGraceEpochs` u16LE (`0` for HEARTBEAT) — exact.
   - Total length `64B` (`SIZEOF_OFFCHAIN_HEARTBEAT`); byte-identical to `buildDemoHeartbeatPayload` (verified by Suite 9).

6. **F8 — Storage crash safety & 24h pruning safety (`src/net/standalone-settings.ts`, `src/net/dedup-store.ts`):**
   - Confirmed neither `standalone-settings.ts` nor `dedup-store.ts` can white-screen the Watch app under private browsing (`SecurityError` even on `localStorage` getter), quota exhaustion (`QuotaExceededError`), malformed JSON, `"null"`, primitive JSON, or wrong field types — every storage access and parse is wrapped in `try/catch` with safe defaults.
   - Confirmed 24h pruning in `markBroadcastAttempt` (`dedup-store.ts:67-72`) never deletes a freshly recorded entry (`now < now - 24h` is false), and active polling retains `v.record` in React state (`variantsRef.current`); after 24h on reload, any 420-tick-max variant is already ~43K–86K ticks expired anyway.

7. **Target-aware Signer Isolation & Build Gates (`scripts/build-airgap.mjs`, `src/__tests__/build-isolation.test.ts`):**
   - Confirmed Commit 3's target-aware bundler preserved all §13.1 Signer isolation checks: `dist/QAirgap_Signer.html` still enforces `connect-src 'none'`, `media-src 'none'`, single `</script>`, zero `<script src>` / external stylesheets, `<link rel="icon" href="data:,">`, zero `src/net/` modules in the Rollup graph, and zero forbidden network strings.

---

## Summary Fix Order Before Re-Review

1. **Fix `BroadcastPanel.tsx` core flow (BLOCKER-1, BLOCKER-2, BLOCKER-4, MAJOR-1, MAJOR-3):**
   - Hard-block `demo: true` bundles into `DEMO_COMPLETE` (never call `broadcastTransaction`).
   - Render full `From`/`To` addresses and require confirmation on `sessionMismatch` + block/gate `netMismatch`.
   - Broadcast **only one** eligibility-checked variant on Send; snapshot `beforeBal` for `>0 Qu`/non-self transfers; record `txId` on uncertain network failures (P1-4).
   - Fix failover loop: gate on `archiverTick >= v.tick` (remove `+ 60`), mark missed variants terminal, mutate `attempted` synchronously, add in-flight mutex, stop on first confirmed variant, pass `beforeBal`/`afterBal`, wire "Send Slot N Now" in manual confirm modal, and fix `0-Qu` / `moneyFlew` confirmation logic.
2. **Fix `WatchApp.tsx` + `QrDisplay.tsx` (BLOCKER-3, BLOCKER-5, BLOCKER-6, MAJOR-2, MAJOR-4, MAJOR-6):**
   - Sync `draftRpcUrl` on preset switch in Network settings.
   - Lock `loadVault` to self-transfers (`sourceFilter: addrClean, destinationFilter: addrClean`, `amountQu === 0n`), preserve `anchor.flags`, accept `EXTEND_GRACE` (`0x02`), and paginate/detect ascending order when `totalHits > rawReturnedCount`.
   - Fix `QrDisplay.tsx` JSON download to export UTF-8 JSON Blob instead of PNG `dataUrl`.
   - Fix countdown numerator (`tick - liveTickAtBuild`) and live remaining-seconds calculation; fix `1_000_000n` → `1n` readiness check + `< 1n` Tab B block.
3. **Resolve `watch.html` CSP vs custom RPC UI (MAJOR-5)** and remaining minors (`dedup-store` in-memory fallback + array check, `flags` u8 validation in `encodeOffchainHeartbeatAnchor`, `isValidQubicAddress` checksum).
