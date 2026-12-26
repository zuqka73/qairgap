# VERIFICATION BRIEF — QAirgap Commit 3 (Watch app + net layer) adversarial review

You are a FRESH-eyes reviewer with zero context on how this code was written. The repo is in
this directory. Your job: **find counterexamples or confirm** the invariants below. Do NOT
modify source files — read, reason, optionally run the test suite, and write your FULL report
to `REVIEW_ANSWER_QAIRGAP_C3.md` in cwd. Keep the JSON `response` field a short verdict
summary only (the file is what I audit from).

Context: QAirgap = air-gapped Qubic signing. Commit 1 (core library) was audited separately;
Commits 1–2 are committed and green. You are reviewing the NEW Commit 3 code: the Watch app
(`src/watch/`), the online net layer (`src/net/`), the QKP1 heartbeat encoder addition in
`src/core/offchain-anchor.ts`, and the target-aware build assertions in
`scripts/build-airgap.mjs`. The authoritative requirements doc is `QAIRGAP_SPEC_V2.md`
(repo root, ~82KB; §12.3 = Watch app, §4.2 = QKP1 wire, §8.2 = wire byte counts, §13 = gates).

## Established facts (authoritative — falsify if wrong, do not re-litigate)

- Gates currently green, run yourself if useful: `npx tsc --noEmit` (0 errors, strict +
  noUncheckedIndexedAccess + exactOptionalPropertyTypes), `npx vitest run` (**129/129 tests,
  10 suites**), `npm run build` (BOTH single-file HTMLs + §13.1 assertions).
- Mainnet probe-validated Dec 25/26, 2026 (4/4 INCLUDED at exact target ticks, moneyFlew=true,
  zero drift): `maxRecommendedLeadTicks=420`, safety-net offsets `[120,240,360]`,
  `archiverLagWarnTicks=60`, `broadcastReadyMin=60`, `broadcastHardExpire=35`.
- QKP1 HEARTBEAT wire layout (64 bytes; the DECODER in `src/core/offchain-anchor.ts` is the
  authority): magic `0x514b5031` LE @0, wire version 1 @4, opcode HEARTBEAT=0x01 @5, flags @6,
  epochHint u16LE @8, beneficiaryCommitment 32B @12, kitCheckTag 4B @44, vaultNonce u64LE @48,
  grace u16LE @56, nudge @58, challenge @60, extraGrace @62 (=0 for HEARTBEAT). Bounds:
  grace 2..52, nudge 1..12, challenge 1..12, epochHint 0..9999, nonce >= 1, commitments
  non-zero. Suite 9 proves the new ENCODER is byte-identical to the mainnet-proven demo
  builder for demo parameters + round-trips through the decoder.
- Bundle invariants (unchanged from Commit 1): unsigned
  `{"v":1,"k":"u","net","lt","ep","b","ts","lbl"?,"demo"?,"chk"}`, signed
  `{"v":1,"k":"s","net","b","sigs":[{t,s}],"demo"?,"chk"}`, 64 KB raw cap, sigs length 1|3
  strictly ascending, K12 checksum both kinds, sensitive-kit detection BEFORE kind dispatch.

## Audit fronts (numbered — answer each with file:line evidence)

**F1 — Broadcast byte-exactness.** `src/watch/BroadcastPanel.tsx` rebuilds each variant as
`cloneUnsignedTxWithTick(base64ToBytes(parsed.bundle.b), sig.t)` then
`assembleSignedTx(variantUnsigned, sig.s)` and guards with a recomputed-txId equality check.
Trace: can a variant be broadcast with the wrong tick/signature pairing? What if
`bundle.sigs` contains two entries with the same `t` (schema says strictly ascending — verify
the parser enforces it)? Does the txId guard catch every mismatch class?

**F2 — Failover races + paid-transfer lock.** The tracking loop polls every 5s. Trace:
(a) can TWO variants both trigger `auto-failover-0qu` in the same cycle (double broadcast)?
(b) `getTransactionByHash` returning `moneyFlew: null` (archived but not final) — which state
does the loop pick, and is it safe? (c) Can a paid (>0 Qu) transfer EVER be auto-rebroadcast?
The lock is `evaluateFailoverSafety` in `src/core/tick-lead.ts` — verify the 0-Qu +
self-transfer conditions and the archive-proven precondition (`archiverTick >= variant.tick +
60` in BroadcastPanel). (d) `markBroadcastAttempt` records attempts — does the loop
re-broadcast a variant already attempted in a previous page load (dedup survives reloads via
localStorage)?

**F3 — Session + network mismatch.** `expectedBaseB64` is optional (user may scan a bundle
NOT built in this session). Trace: what does `parseAndVerifySignedBundle(text, undefined)`
accept? When `matchesActiveSession === false` or `bundle.net !== netCode`, the UI shows
warnings — but does broadcast still proceed, and is that the right call? Also: the settings
preset controls the RPC endpoint; can a testnet-signed bundle be broadcast while the app
shows mainnet (or vice versa)?

**F4 — Vault load selection (Tab B).** `loadVault` in `src/watch/WatchApp.tsx` calls
`getTransactionsForIdentity(inputTypeFilter: 20811, size: 100)`, sorts client-side by
tickNumber desc, takes the first decodable HEARTBEAT. Trace: (a) if the archive returns
ascending order or caps at 100 rows, can a STALE heartbeat be picked as "latest"? (b) does
`matchesClientSideTxFilters` in `src/net/rpc-client.ts` correctly enforce inputTypeFilter when
the server rejects `filters` (HTTP 400 fallback path)? (c) P0-3: does
`detectSensitiveRecoveryKitJson` in the paste handler actually fire on a real
`Heir_Recovery_Kit.json` structure (saltHex/heirSeed/wrapKeyHex present)?

**F5 — Heartbeat encoder layout fidelity.** Re-derive the 64-byte layout from
`src/core/offchain-types.ts` constants + the decoder branch in `src/core/offchain-anchor.ts`,
then check `encodeOffchainHeartbeatAnchor` byte-for-byte against it (offsets, endianness,
`DataView.setBigUint64` little-endian, reserved zero bytes @7/@10-11/@62). Verify validation
bounds mirror the decoder EXACTLY (a payload the encoder accepts must decode, and vice versa).

**F6 — CSP / mixed content / custom endpoints.** `watch.html` CSP: `connect-src
https://rpc.qubic.org https://api.qubic.org http://127.0.0.1:* http://localhost:*`. Trace:
(a) on the HTTPS GitHub Pages deployment, are `http://127.0.0.1` / `http://localhost` fetches
allowed (potentially-trustworthy-origin exemption) or blocked as mixed content? (b) the
Network settings UI lets users type a CUSTOM RPC URL — but the static CSP cannot allow
arbitrary hosts. Is custom-endpoint support silently broken in the hosted copy, the
downloadable copy, or both? Is that acceptable/documented?

**F7 — Practice-mode broadcast semantics.** A Practice-Mode bundle carries `demo: true` and
tick 86,000,000. If a user broadcasts it while the network preset is mainnet, what happens
on-chain (old tick — rejected? included?)? Is the demo flag carried through
`parseAndVerifySignedBundle` and displayed before broadcast? Any path where a demo bundle
could be confused for a real one?

**F8 — Storage failure modes.** `src/net/standalone-settings.ts` + `src/net/dedup-store.ts`
use localStorage with try/catch. Trace: private-browsing / quota-full / corrupt-JSON paths —
does the app white-screen anywhere? Does the 24h pruning in `markBroadcastAttempt` ever delete
a record still being tracked by the polling loop?

**F9 — Countdown/progress math.** The built-bundle countdown progress bar in `WatchApp.tsx`
computes width from `liveTickAtBuild` vs current tick vs target. Check the numerator direction
and clamping: does the bar actually progress toward the target tick, or does it invert/stick?
Show the algebra.

## Report format (MANDATORY)

Write the FULL report to `REVIEW_ANSWER_QAIRGAP_C3.md` in the repo root (cwd). Severity-tag
every finding **blocker / major / minor / nit** with file:line evidence and a concrete fix.
Include a "Checked and CLEAN" section listing each front you verified with NO finding
(absence-of-finding needs proof too — say what you checked and why it holds). Close with a
direct verdict: **BUILD-READY / BUILD-READY-WITH-FIXES / NEEDS-REWORK**, blockers first.
The JSON `response` field should be a SHORT verdict summary (the file is what gets audited).