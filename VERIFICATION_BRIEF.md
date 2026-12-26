# VERIFICATION BRIEF — QAirgap Commit 1 (core library) adversarial review

You are a FRESH-eyes reviewer with zero context on how this code was written. The repo is a
standalone TypeScript core library for **QAirgap**: air-gapped Qubic signing + archive-gated
watch, built on top of the spec `QAIRGAP_SPEC_V2.md` (in repo root, ~82KB — it is the
authoritative requirements doc; §2 = core APIs, §5 = tick-lead engine, §6 = dice entropy,
§7 = seed auditor, §11 = test plan, §13 = gates).

## Ground truth (from the project's own passing gate — treat as established fact, falsify if wrong)

- Gate status: `tsc --noEmit` clean under strict TS (noUncheckedIndexedAccess + exactOptionalPropertyTypes);
  `vitest run` = **92/92 tests passing, 5 consecutive runs, zero flakes**.
- Wire byte counts verified EXACT against spec §8.2 table for all 8 scenarios:
  unsigned std 1-tick 196B / 3-tick 214B; unsigned QKP1 1-tick 280B / 3-tick 298B;
  signed std 1-tick 276B / 3-tick 496B; signed QKP1 1-tick 360B / 3-tick 580B.
- K12 golden vectors reproduce QKeep/qubic-core parity: heir-commitment preimage
  ("QKEEP-HEIR-V1-01" tag + principal32 + beneficiary32 + salt32, 112B) K12-32 =
  `2e5bc343513f85702e67238b66609491ca118852807a8836fad18180d4c26d7e`;
  KangarooTwelve(0x00..0x09, 32) = `e5ef1dd415a069d5c1ee20a731c271d751ec9f301bfb8a51acf27828d231e305`.
- Mainnet tick-lead probe verdicts (Dec 25): +120/+240/+360/+480 ALL included at exact target tick;
  constants: maxRecommendedLeadTicks=420, safety-net [120,240,360], archiverLagWarnTicks=60.

## Your job — numbered audit fronts (trace each to file:line evidence)

1. **tx-codec byte-exactness** (`src/core/tx-codec.ts`): 80B header layout vs §2.1; does
   `cloneUnsignedTxWithTick` provably mutate ONLY bytes 72..75? inputSize-vs-payload-length
   enforcement; NULL source/dest rejection; i64 amount + u32 tick boundary handling;
   signature verification path (digest computation, key used).
2. **bundle-schema hygiene** (`src/core/bundle-schema.ts`): checksum domain separation vs §2.2
   (can two different bundles collide on chk?); allowlist parse (__proto__/constructor/prototype);
   64KB cap ordering (size check BEFORE parse?); lbl printable-ASCII + RTL-override blocking;
   ts[0]===baseTx.tick; sigs length/order/t[0] rules; WRONG_BUNDLE_KIND vs INVALID_STRUCTURE
   ordering; canonical JSON key-order stability (wire byte counts depend on it).
3. **P0-1 failover lock** (`src/core/tick-lead.ts` §5.2): can failover EVER fire while
   `archiverProcessedTick < failedVariantTick`? auto-failover conditions (0-Qu + self only);
   value-transfer path requires balance proof at tick >= failed; balance-changed halt;
   uint32 wraparound guard; epoch-rollover hint window.
4. **entropy correctness** (`src/core/entropy.ts` §6): pre-K12 dice gates (can a patterned
   string pass all gates and still be weak?); XOR mixing min-entropy preservation with a
   broken all-zero CSPRNG; rejection-sampling threshold 234 (modulo bias proof); zeroize
   coverage in finally paths; counter-stream block layout (86B input).
5. **seed-auditor calibration** (`src/core/seed-auditor.ts` §7): threshold table vs spec §7.1
   (any threshold mismatch?); QWERTY-walk detection coverage (>=8 contiguous, forward+reversed);
   hex64 vs qubic55 branches; watchlist both formats; chi2/period/run metric implementations.
6. **review-decoder trust model** (`src/core/review-decoder.ts` §4): every displayed field
   decoded from raw baseUnsignedTx bytes (NOT from bundle helper fields)? all 6 QKP1 opcodes
   covered; danger escalation rules (amount>0 or non-self => danger+ack); watchlist alert;
   nonMainnetReplayWarning fires iff net !== 'm'; unknown/malformed => danger + hex dump.
7. **QKP1 decoder robustness** (`src/core/offchain-anchor.ts`): returns null (never throws) on
   all malformed inputs? exact per-opcode sizes (64/64/56/84/52/20)? range validations match
   qkeep mainnet-proven semantics (grace 2..52, nudge 1..12, challenge 1..12, vacation 1..26,
   epochHint <= 9999, nonce >= 1, non-zero commitments)?
8. **practice-demo** (`src/core/practice-demo.ts`): demo:true semantics; DEMO_SEED length
   assertion; demo payload field ranges valid per decoder.
9. **Cross-cutting**: strict-TS escape hatches (`as`, `!`, any) that could hide bugs;
   zeroize completeness (secret material lifetimes); test determinism (fixed PRNG seeds —
   any wall-clock/random dependence left?); spec §2 API signature deviations (the code makes
   create/parse async because K12 is async — verify no OTHER undocumented deviation).

## Report format (MANDATORY)

Write the FULL report to `REVIEW_ANSWER_QAIRGAP_C1.md` in the repo root (cwd). Severity-tag
every finding **blocker / major / minor / nit** with file:line evidence and a concrete fix.
Include a "Checked and CLEAN" section listing each front you verified with NO finding
(absence-of-finding needs proof too — say what you checked and why it holds). Close with a
direct verdict: **BUILD-READY / BUILD-READY-WITH-FIXES / NEEDS-REWORK**, blockers first.
The JSON `response` field should be a SHORT verdict summary (the file is what gets audited).