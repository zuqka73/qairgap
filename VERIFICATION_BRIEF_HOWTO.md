# VERIFICATION BRIEF — QAirgap docs/HOWTO.md + release packaging (pre-ship audit, retroactive)

The HOWTO + release v0.1.0 were published BEFORE this cross-check (process miss,
being corrected). Audit them now — findings still fixable (docs are push-updatable;
release assets can be replaced). Repo: this directory (`~/qairgap`).

**Do NOT modify files.** Read, reason, optionally run gates, write FULL report to
`REVIEW_ANSWER_QAIRGAP_HOWTO.md` in cwd. JSON `response` = short verdict.

## What to audit

**A1 — Every factual claim in `docs/HOWTO.md` vs the shipped source.** Go claim by
claim through the doc and verify against `src/watch/WatchApp.tsx`,
`src/watch/BroadcastPanel.tsx`, `src/shared-ui/*`, `src/net/*`, `src/core/*`,
`watch.html`, `signer.html`, `scripts/build-airgap.mjs`. High-risk claims to pin:
- "≥ 1 Qu in the wallet before it accepts a free 0-Qu check-in" (checkinReady)
- "3 signing slots at +120/+240/+360 ticks" (safety-net offsets, constants.ts)
- "≥ 60 ticks out recommended" (broadcastReadyMin)
- "Only ONE is broadcast at a time" (BLOCKER-1 fix in BroadcastPanel)
- "0-Qu auto-rebroadcast / paid pauses for explicit Send Slot N Now with
  balance-proof summary" (evaluateFailoverSafety wiring)
- "24h dedup memory" (dedup-store TTL)
- "Demo bundles can never broadcast — flag verified at parse time" (BLOCKER-4)
- "Download .json is real JSON text" (BLOCKER-6, QrDisplay)
- "K12 checksum validated as you type" (isValidQubicAddress, MINOR-4)
- "self-sent 0-Qu transfers only — attacker-sent decoys filtered" (BLOCKER-5,
  loadVault source/destination filters + record assertions)
- Checkbox behavior: NETWORK MISMATCH / session mismatch / DUPLICATE (gatesOpen)
- "QAirgapReceiptV1" fields listed (buildReceipt)
- Signer "connect-src 'none'" + "build asserts zero network modules"
- Watch CSP claim "allows those only" (watch.html vs the claim)
- UI label strings the doc quotes: "Network", "Load My Vault From Blockchain",
  "Build Unsigned QR", "Scan Signed QR", "Send to Qubic Network", "Practice Mode",
  "Auto-Retry Safety Window", "Download .json", download file names
  (.qubic-unsigned.json / .qubic-signed.json), "Qubic Mainnet"/"Local Testnet"
  preset labels, PRACTICE MODE banner text
- Version "v0.1.0" + release/Pages URLs (do they exist/match?)

**A2 — README.md consistency** with the HOWTO and with reality (quick-start steps,
file table, CSP description, "attached to GitHub Releases" claim — now true?).

**A3 — Release packaging.** Release v0.1.0 assets (QAirgap_Watch.html 798,653 B,
QAirgap_Signer.html 779,342 B, SHA256SUMS.txt) were verified byte-identical to
dist/ by checksum. Verify the dist/ builds themselves are the gate-passing ones:
run `npm run build` + `npx vitest run` + `npx tsc --noEmit`; confirm the rebuilt
Watch html sha256 still equals 04bbe5a6… and Signer ead6f758… (byte-stability),
and that package.json version (0.1.0) matches the tag/release name.

**A4 — HOWTO completeness gaps.** Anything a first-time user MUST know that the
doc omits (e.g. what happens if the phone dies mid-flow, bundle expiry behavior,
testnet vs mainnet bundle mixing, where settings persist, what "session match"
means)? List omissions as minors.

## Report format

Severity-tag every finding **blocker / major / minor / nit** with file:line (or
doc section) + concrete fix. "Checked and CLEAN" section for verified claims.
Verdict: **SHIP-AS-IS / DOC-FIX / REBUILD-RELEASE**, doc fixes first.