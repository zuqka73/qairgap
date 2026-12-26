# Adversarial Verification Review — QAirgap Commit 1 (Core Library)

**Verdict: `BUILD-READY-WITH-FIXES`**

Commit 1 establishes a solid cryptographic and binary-codec foundation (K12 golden parity, FourQ SchnorrQ signing/verification, exact §8.2 wire byte counts, unbiased `<234` rejection sampling, clean QKP1 decoder, deterministic tests). However, **2 blockers** (checksum collision / `demo:true` stripping bypass; 3-tick failover abandoning viable `t3` + unbacked value-transfer failover without `beforeBal`) and **10 major findings** must be fixed before Commit 2/3 UIs wire onto `src/core/`.

---

## Independent Ground-Truth Verification

| Ground-Truth Claim | Independent Check | Result |
|---|---|---|
| `tsc --noEmit` clean under strict TS (`noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`) | Ran `npx tsc --noEmit` against `tsconfig.json` | **CONFIRMED** (0 errors) |
| `vitest run` = 92/92 passing | Ran `npx vitest run` | **CONFIRMED** (7/7 files, 92/92 tests passed; total duration **32.89s**, NOT `<5s` as claimed in spec §11 due to 5,000-seed FourQ pubkey derivation in `dice-entropy.test.ts` taking 32.28s) |
| Exact §8.2 wire byte counts (all 8 scenarios + 300B 3-tick = 896B) | Verified in `bundle-schema-and-qr.test.ts` + key-order audit of `bundle-schema.ts` | **CONFIRMED** (196 / 214 / 280 / 298 / 276 / 496 / 360 / 580 / 896B) |
| K12 golden vectors (`2e5bc343...d4c26d7e` & `e5ef1dd4...1e305`) | Verified in `k12-and-schnorrq-golden.test.ts` | **CONFIRMED** |
| Mainnet tick-lead constants (`maxRecommendedLeadTicks=420`, `[120,240,360]`, `archiverLagWarnTicks=60`) | Verified in `src/core/constants.ts:24-33` | **CONFIRMED** |

---

## Findings (Blockers First)

### BLOCKERS

#### [BLOCKER-1] Front 2 / Front 8 — `demo` flag (and empty `lbl`) omitted from K12 bundle checksum (`chk` collision & Practice-Mode downgrade)
- **Evidence:** `src/core/k12.ts:20-58`, `src/core/bundle-schema.ts:212-231`, `src/core/bundle-schema.ts:294-306`, `src/core/bundle-schema.ts:344-354`, `src/core/bundle-schema.ts:412-436`
- **Issue:**
  1. Neither `unsignedBundleChecksum` nor `signedBundleChecksum` includes `demo`. Two distinct valid bundles — one with `"demo":true` and one without `"demo"` — produce the **exact same `chk`**.
  2. **Exploitability (PoC verified):**
     - Stripping `,"demo":true` from a Practice Mode `UnsignedBundleV1` or `SignedBundleV1` passes `parseAndVerifyUnsignedBundle` / `parseAndVerifySignedBundle` with `bundle.demo === undefined` — turning a Practice Mode bundle into a live mainnet-eligible bundle without invalidating `chk`.
     - Conversely, injecting `,"demo":true` into a real `SignedBundleV1` passes `chk` AND bypasses SchnorrQ verification at `src/core/bundle-schema.ts:433` (`if (!decodedSigned.signatureValid && !isDemo)`).
  3. Similarly, `lbl: ""` and omitted `lbl` produce identical `chk` (`params.label ?? ''` at `src/core/k12.ts:39`) despite serializing differently (`"lbl":""` vs absent), allowing a second `chk` collision on unsigned bundles.
- **Concrete Fix:**
  - Append `'|' + (params.demo === true ? '1' : '0')` to both `unsignedBundleChecksum` and `signedBundleChecksum` preimages (and update spec §2.2 accordingly — wire byte counts are unchanged since `chk` remains 8 hex chars).
  - Normalize `lbl`: reject empty string `""` (enforce `/^[\x20-\x7E]{1,48}$/` when `lbl` is present) or omit `lbl` when `lbl === ''`, so `lbl` presence is bijective with its checksum preimage.

#### [BLOCKER-2] Front 3 — `evaluateFailoverSafety` abandons viable `t3` when `t2` expires/is risky, and permits value-transfer failover without a `beforeBal` baseline
- **Evidence:** `src/core/tick-lead.ts:164-200`, `src/core/tick-lead.ts:108-113`
- **Issue:**
  1. **3-Tick Safety Net broken under lag (`src/core/tick-lead.ts:166-180`):** `variants.find((v) => v.tick > failedVariantTick && !attemptedTxIds.has(v.txId))` picks only the first unattempted slot (`t2`). If archive lag causes `t2` to be `expired` (e.g. `t1=+120` failed, `archiverProcessedTick=+200`, `freshLiveTick=+210`: `t2=+240` has 30 ticks left = `expired`, while `t3=+360` has 150 ticks left = `ready`), line 174 immediately returns **`halt-no-variants`** and never considers `t3`! Likewise, if `t2` is `too-close-risky` (`remaining` in `35..59`) while `t3` is `ready`, 0-Qu auto-failover returns misleading `wait-for-archiver` until `t2` expires and then halts — still never using `t3` (PoC verified).
  2. **P0-1 value-transfer balance-proof weakening (`src/core/tick-lead.ts:191-198`):** When `beforeBal` is `null`/`undefined` on a value transfer (`amountQu > 0n`), the function returns `require-manual-confirm` even though no unchanged-balance proof exists — violating spec §5.2 ("requires `afterBal.tick >= failedVariantTick` AND unchanged outgoing count & amount"). Additionally, `beforeBal.tick` is never validated to be `< failedVariantTick` (a `beforeBal` captured at/after `failedVariantTick` could already include the spend and yield a false "unchanged" proof), and `BalanceSpendSnapshot.latestOutgoingTransferTick` (`L112`) is never checked.
- **Concrete Fix:**
  - Filter candidates across ALL unattempted `v.tick > failedVariantTick`:
    - For `0-Qu` self-transfers: select the earliest candidate with `elig.status === 'ready'`; if none are `ready` (only `too-close-risky` or `expired`), return `halt-no-variants` (never `wait-for-archiver` once the archiver has passed `failedVariantTick`, because waiting only makes ticks *closer* to expiry!).
    - For value transfers / non-self: select the earliest candidate with `elig.status !== 'expired'` (preferring `'ready'`).
  - For value transfers, require `beforeBal != null && beforeBal.tick < failedVariantTick`; if missing or invalid, halt (`halt-balance-changed` or a dedicated `halt-missing-baseline` / `wait-for-archiver` refusal). Also check `afterBal.latestOutgoingTransferTick`: if `beforeBal.latestOutgoingTransferTick !== undefined && afterBal.latestOutgoingTransferTick !== undefined && afterBal.latestOutgoingTransferTick >= failedVariantTick`, treat as `halt-balance-changed`.

---

### MAJORS

#### [MAJOR-1] Front 1 — `unsignedTxId` unconditionally throws on all standard transfers and `<64B` payloads
- **Evidence:** `src/core/tx-codec.ts:255-260` vs `node_modules/@qubic-labs/core/dist/src/transactions/transaction.js:97-107`
- **Issue:** `unsignedTxId(rawUnsigned)` calls `transactionDigest(rawUnsigned)` instead of `unsignedTransactionDigest(rawUnsigned)`. `@qubic-labs/core`'s `transactionDigest` enforces `txBytes.byteLength >= TRANSACTION_HEADER_SIZE + SIGNATURE_LENGTH` (`144` bytes). Any standard transfer (`80B`) or QKP1 `UPDATE_BENEFICIARY` (`136B`), `CLAIM_FINALIZE` (`132B`), or `CANCEL_WITHDRAW` (`100B`) throws `RangeError: txBytes is too short` (PoC verified). Function is completely untested in `src/__tests__/`.
- **Concrete Fix:** Replace `await transactionDigest(rawUnsigned)` with `await unsignedTransactionDigest(rawUnsigned)` at `src/core/tx-codec.ts:257` and add unit tests covering 80B and 144B unsigned txs.

#### [MAJOR-2] Front 1 — `encodeUnsignedTx` accepts NULL source/destination public key (`AAAA...FXIB`)
- **Evidence:** `src/core/tx-codec.ts:89-109`
- **Issue:** `identityFromPublicKey(new Uint8Array(32))` produces the valid checksummed identity `AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFXIB`. `encodeUnsignedTx` converts `sourceIdentity` and `destinationIdentity` via `publicKeyFromIdentity` without calling `isNullPublicKey32`, silently encoding an invalid transaction that `decodeUnsignedTx` (`L120-121`) immediately rejects (PoC verified).
- **Concrete Fix:** Extract `sourcePk = publicKeyFromIdentity(params.sourceIdentity)` and `destPk = publicKeyFromIdentity(params.destinationIdentity)`, and throw if `isNullPublicKey32(sourcePk)` or `isNullPublicKey32(destPk)`. Also tighten `assertIdentity60` (`L87`) from `/^[A-Z0-9]{60}$/` to `/^[A-Z]{60}$/` (Qubic identities use only `A-Z`).

#### [MAJOR-3] Front 2 — `parseAndVerifySignedBundle` coerces non-string `sigs[i].s` via `String(...)` (array bypass)
- **Evidence:** `src/core/bundle-schema.ts:395-412`
- **Issue:** Lines 395-401 check that each `sigs` entry has keys `{t, s}`, but **never check `typeof entry.s === 'string'`**. Line 412 blindly runs `String((e as { s: unknown }).s)`. An attacker supplying `"s":["<88-char-base64>"]` (a single-element array) passes `String(...)`, passes `signedBundleChecksum`, passes `base64ToBytes`, and passes SchnorrQ verification (PoC verified)!
- **Concrete Fix:** Inside the `for (const entry of sigsRaw)` loop (`L395-401`), enforce `typeof (entry as Record<string, unknown>)['s'] === 'string'` (throwing `INVALID_STRUCTURE`) and remove `String(...)` coercion.

#### [MAJOR-4] Front 2 — `WRONG_BUNDLE_KIND` fires on arbitrary/malformed JSON and `Heir_Recovery_Kit.json`
- **Evidence:** `src/core/bundle-schema.ts:249-250`, `src/core/bundle-schema.ts:385-386`, `src/core/bundle-schema.ts:62`
- **Issue:** Both parsers execute `if (obj['k'] !== 'u') throw new QAirgapBundleError('WRONG_BUNDLE_KIND', ...)` (and `!== 's'`) as the very first check after `parseRawJson`. Any unrelated JSON (e.g. `{"foo":"bar"}`, a watchlist snapshot, or a sensitive `Heir_Recovery_Kit.json`) throws `WRONG_BUNDLE_KIND` (PoC verified), causing the UI to display spec §3.2's wrong-device message (*"That's a Signed QR — scan it on your Online PC"*) instead of rejecting as `INVALID_STRUCTURE` or `SENSITIVE_KIT_DETECTED`. Furthermore, `SENSITIVE_KIT_DETECTED` is declared in `BundleParseErrorCode` (`L62`) but never thrown by either parser.
- **Concrete Fix:**
  1. Check `detectSensitiveRecoveryKitJson(rawText)` before `JSON.parse` (or right after size check) and throw `QAirgapBundleError('SENSITIVE_KIT_DETECTED', ...)`.
  2. Throw `WRONG_BUNDLE_KIND` **only** when `obj['k'] === 's'` (in `parseAndVerifyUnsignedBundle`) or `obj['k'] === 'u'` (in `parseAndVerifySignedBundle`). Throw `INVALID_STRUCTURE` for any other value (including `undefined`).

#### [MAJOR-5] Front 2 — `sigs[0].t === baseTx.tick` checked AFTER checksum & SchnorrQ verification
- **Evidence:** `src/core/bundle-schema.ts:413-445` vs `src/core/bundle-schema.ts:283-286`; `src/__tests__/bundle-schema-and-qr.test.ts:177-180`
- **Issue:** Unlike `parseAndVerifyUnsignedBundle` (which validates `ts[0] === decoded.tick` before checksum), `parseAndVerifySignedBundle` validates `expandedSignedTxs[0].tick !== decoded.tick` at line 443 — *after* checksum verification and *after* running FourQ SchnorrQ verification on every variant. Consequently, a mutated `sigs[0].t` reports `CHECKSUM_MISMATCH` or `INVALID_SIGNATURE` instead of `INVALID_STRUCTURE` and performs unnecessary crypto work. Test `bundle-schema-and-qr.test.ts:177-180` only asserted `toBeInstanceOf(QAirgapBundleError)`, masking that `L443` was never reached.
- **Concrete Fix:** Validate `(ticks[0] as number) !== decoded.tick` immediately after `decodeBaseTx(obj['b'])` (before `signedBundleChecksum`), and add a test with a validly recomputed `chk` verifying `.code === 'INVALID_STRUCTURE'`.

#### [MAJOR-6] Front 5 — `longestAlphabetSequence` counts zig-zags (`ababab`), inflating true-random FPR by 16×–32×
- **Evidence:** `src/core/seed-auditor.ts:201-218`
- **Issue:** `Math.abs(idx - prevIdx) === 1` checks adjacent-character distance without requiring the direction (`+1` or `-1`) to remain constant across the run. Thus `"ababab"` (`+1,-1,+1,-1,+1`) or `"efgfe"` (`+1,+1,-1,-1`) triggers `ALPHABET_SEQUENCE` (`FAIL` at length 6 / `WARN` at length 5 — PoC verified). Analytically, permitting direction reversals at each step raises the step probability from `1/A` to `2/A`, inflating true-random FPR by `2^4 = 16×` (len 5) and `2^5 = 32×` (len 6) above the spec §7.1 calibration (`~1.8e-5` / `~4e-4`).
- **Concrete Fix:** Track `prevDir: -1 | 0 | 1`; reset `cur = 2` whenever `diff === 1 || diff === -1` changes direction (`diff !== prevDir`), and only increment `cur++` when `diff === prevDir`.

#### [MAJOR-7] Front 5 — `QWERTY_WALKS` starts at length 8, silently skipping the 7-char `'zxcvbnm'` row
- **Evidence:** `src/core/seed-auditor.ts:62`, `src/core/seed-auditor.ts:74-86`
- **Issue:** `QWERTY_ROWS` includes `'zxcvbnm'`, which has length **7**. The loop `for (let len = 8; len <= source.length; len++)` runs **0 iterations** for `'zxcvbnm'` and `'mnbvcxz'`, so bottom-row keyboard walks are never detected (`zxcvbnm...` audited `PASS` with `[]` findings in PoC). Note spec §7.1 itself contained this inconsistency ("`>= 8`-char ... of `'qwertyuiop'`, `'asdfghjkl'`, `'zxcvbnm'`").
- **Concrete Fix:** Include the full 7-char bottom row (`'zxcvbnm'` and `'mnbvcxz'`, i.e., `minLen = Math.min(8, source.length)`) in `QWERTY_WALKS` (`P(7-char match in 55 random chars) ≈ 2 * 49 / 26^7 ≈ 1.2×10^-8`, maintaining `<10^-8` FPR), and add a dedicated `'zxcvbnm'` unit test without other rows present.

#### [MAJOR-8] Front 5 — `hex64` watchlist audit hashes `""` and falsely sets `watchlistChecked`; `deriveIdentity(hex64)` crashes
- **Evidence:** `src/core/seed-auditor.ts:231`, `src/core/seed-auditor.ts:293-300`; `src/core/qubic-keys.ts:55-61`
- **Issue:**
  1. For `hex64` inputs, `auditSeedOffline` sets `derivedIdentity = ''` (`L231`), yet still enters `if (params.watchlist)`, sets `watchlistChecked = params.watchlist.label`, and calls `checkIdentityAgainstWatchlist('', params.watchlist)` (PoC verified) — falsely claiming the watchlist checked the seed when it only checked an empty string!
  2. In `src/core/qubic-keys.ts:55-61`, `deriveIdentity(seed, 'hex64')` ignores `kind` and delegates to `identityFromSeed(seedNormalized)` which immediately throws `RangeError: seed must be 55 characters` (PoC verified), contradicting its inline comment.
- **Concrete Fix:** Either (a) derive the identity for `hex64` raw 32-byte keys via `identityFromPublicKey(await generatePublicKey(hexToBytes(seed)))` (if `hex64` represents a 32B subseed/privateKey), or (b) if `hex64` has no Qubic identity mapping, guard `if (params.watchlist && derivedIdentity.length > 0)` so `watchlistChecked` stays `null` and explicitly document/throw a clear `UnsupportedError` in `deriveIdentity` for `hex64`.

#### [MAJOR-9] Front 3 — `resolveTickProfile` uses loose substring regex for localhost detection
- **Evidence:** `src/core/tick-lead.ts:23`
- **Issue:** `if (rpcUrl && /localhost|127\.0\.0\.1|\[::1\]/i.test(rpcUrl)) return TESTNET_PROFILE` matches anywhere in the URL string (hostname substring, path, or query string). A remote RPC URL like `https://evil-localhost.attacker.com/rpc` or `https://rpc.example.com/?ref=localhost` receives `TESTNET_PROFILE` (`minBuildLeadTicks: 10`, `broadcastHardExpireTicks: 5`), exposing mainnet transactions to the Dec 24 `+30` silent-drop floor (PoC verified).
- **Concrete Fix:** Parse with `new URL(rpcUrl)` (wrapped in `try/catch`, defaulting to `MAINNET_PROFILE` on invalid URL) and check `hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'`.

#### [MAJOR-10] Front 4 — Pre-K12 dice validation passes patterned period `>= 7` and wave-12 strings (spec §6.1 residual weakness)
- **Evidence:** `src/core/entropy.ts:79-91`, `src/core/entropy.ts:94-137`
- **Issue:** `validateDiceQuality` faithfully implements spec §6.1's 5 gates, including repeating-period checks for `p ∈ 1..6`. However, human-typed patterns with period `>= 7` — such as `"1234562".repeat(15)` (period 7, `H = 2.522`, `maxPeriodMatchRatio = 0.15`) or natural thumb-oscillation `"123456654321".repeat(9)` (period 12, `H = 2.585`, `maxPeriodMatchRatio = 0.165`) — pass ALL 5 gates with `valid: true` (PoC verified). While `hybrid-csprng-xor-dice` is still protected by CSPRNG, `dice-only-deterministic` mode produces a completely predictable seed from such inputs.
- **Concrete Fix:** Extend `maxPeriodMatchRatio` to `p ∈ 1..16` (still `<10^-7` FPR on 50+ fair d6 rolls at threshold `0.60`), and add a lag-1 step-difference check (e.g., reject when `|d[i] - d[i-1]| === 1` for `>= 70%` of transitions) to catch ascending/descending wave patterns without increasing false positives on fair dice (expected `|d[i] - d[i-1]| === 1` rate for fair d6 is `10/36 = 27.8%`).

---

### MINORS

#### [MINOR-1] Front 4 — `dice-only-deterministic` unnecessarily invokes `getRandomValues`
- **Evidence:** `src/core/entropy.ts:154-156`
- **Issue:** Calls `csprng64 = getRV(new Uint8Array(64))` before overwriting with `if (mode === 'dice-only-deterministic') csprng64.fill(0)`. Violates spec §6.2 step 1 (`mode === 'dice-only-deterministic' ? new Uint8Array(64) : getRandomValues(...)`) and crashes if `getRandomValues` is unavailable or stubbed to throw in deterministic tests (PoC verified). Also does not verify `csprng64.length === 64` if a custom `getRandomValues` returns a mis-sized buffer.
- **Concrete Fix:** `csprng64 = mode === 'dice-only-deterministic' ? new Uint8Array(64) : getRV(new Uint8Array(64))`, plus assert `csprng64.length === 64`.

#### [MINOR-2] Front 1 / Front 4 / Front 9 — Incomplete zeroization of intermediate secret buffers
- **Evidence:** `src/core/tx-codec.ts:231-232`, `src/core/entropy.ts:183-200`, `node_modules/@qubic-labs/core/dist/src/crypto/seed.js:44-55`
- **Issue:**
  1. `tx-codec.ts:231-232` calls both `privateKeyFromSeed(parsed.normalized, index)` AND `publicKeyFromSeed(parsed.normalized, index)`. Inside `@qubic-labs/core`, `publicKeyFromSeed` calls `privateKeyFromSeed` a second time and leaves that 32-byte private key unzeroized. Using `generatePublicKey(secretKey32)` from `@qubic-labs/schnorrq` eliminates the second unzeroized copy.
  2. `entropy.ts:183-196` zeroizes `blockInput` (which contains a full copy of `mixed64`) and `block64` at the end of the `while` loop without a `try/finally`, so an exception during `k12Hash` leaks `blockInput`.
  3. `entropy.ts:199-200` calls both `identityFromSeed(seed)` and `publicKeyFromSeed(seed)` (two unzeroized `privateKey` derivations inside `@qubic-labs/core` AND 2× FourQ scalar multiplications, doubling `dice-entropy.test.ts` runtime from ~16s to 32.3s). Calling `publicKeyFromSeed(seed)` once + `identityFromPublicKey(publicKey32)` fixes both.
  4. Note residual library limitation: `@qubic-labs/core`'s `privateKeyFromSeed` allocates a 55-byte `preimage` buffer that it does not zeroize.
- **Concrete Fix:** Switch `tx-codec.ts:232` to `generatePublicKey(secretKey32)`; wrap `blockInput`/`block64` in `try/finally` in `entropy.ts`; replace `identityFromSeed(seed)` + `publicKeyFromSeed(seed)` with `publicKeyFromSeed(seed)` + `identityFromPublicKey(publicKey32)`.

#### [MINOR-3] Front 3 — Backward-tick-jump rejection absent despite spec §11.6 & test header claim; `NaN` tick guard missing
- **Evidence:** `src/core/tick-lead.ts:154`, `src/__tests__/tick-lead.test.ts:2`
- **Issue:** Spec §11.6 and `tick-lead.test.ts:2` both state `tick-lead.test.ts` tests "backward-jump rejection", yet neither `tick-lead.ts` nor `tick-lead.test.ts` implements or tests a monotonic tick tracker / backward-jump rejection helper. Additionally, `evaluateFailoverSafety` (`L154`: `if (archiverProcessedTick < failedVariantTick)`) does not reject `NaN` (`NaN < x` evaluates to `false`).
- **Concrete Fix:** Add a small pure `assertMonotonicTick(observedTick, highestObservedTick)` helper in `tick-lead.ts` (for Commit 3 `rpc-client.ts` to consume) with unit tests in `tick-lead.test.ts`, and guard `!Number.isInteger(archiverProcessedTick) || !Number.isInteger(failedVariantTick)` at `tick-lead.ts:154`.

#### [MINOR-4] Front 6 — Dual-anomaly QKP1 warning truncated; single-tick time window hardcoded
- **Evidence:** `src/core/review-decoder.ts:219-227`, `src/core/review-decoder.ts:287-309`
- **Issue:**
  1. When a `0x01..0x04` QKP1 anchor has BOTH `amountQu > 0n` AND `!isSelfTransfer` (the highest-risk attack: theft disguised as check-in), the ternary at `L222-225` emits only the amount warning and suppresses the `"DIFFERENT wallet"` warning.
  2. For single-tick bundles (`L287-293`), the review always displays `"Valid for ~4 to 8 minutes"` regardless of actual lead (`t - liveTickHint`), even for `+60` (~1–2 min), `+420` (~7–14 min), or testnet `+30`. Also `targetTicks.length === 0` falls into the 3-slot `else` branch.
- **Concrete Fix:** Emit both `amountQu > 0n` and `!isSelfTransfer` warnings independently; compute dynamic minute range when `liveTickHint !== undefined` (falling back to `"~4 to 8 minutes"` only when absent); validate `targetTicks.length === 1 || targetTicks.length === 3`.

#### [MINOR-5] Front 9 — Unchecked array indexing hidden by `as number` in `readU16LE` / `readU32LE`
- **Evidence:** `src/core/encoding.ts:89-107`
- **Issue:** `readU16LE` and `readU32LE` cast `b[offset + k] as number` without verifying `offset >= 0 && offset + width <= b.length`. Under `noUncheckedIndexedAccess`, this escape hatch suppresses compiler protection and silently reads `undefined | 0 === 0` on truncated inputs (currently safe only because all callers pre-check length).
- **Concrete Fix:** Add explicit bounds checks (`if (offset < 0 || offset + 2 > b.length) throw new RangeError(...)`) in `readU16LE` and `readU32LE`.

#### [MINOR-6] Front 2 — `detectSensitiveRecoveryKitJson` misses nested Unicode-escaped secret keys; `assertNoDangerousKeys` depth cap
- **Evidence:** `src/core/bundle-schema.ts:82-105`
- **Issue:** `detectSensitiveRecoveryKitJson` only inspects top-level keys of `parsed` (`Object.keys(parsed)`) and uses a raw-string regex that misses `\uXXXX`-escaped keys inside nested objects (e.g. `{"wrapper":{"\u0073altHex":"..."}}`). `assertNoDangerousKeys` stops recursing at `depth > 4` (`L99`), which is benign for current schemas due to allowlist checks, but unnecessary when a `JSON.parse` reviver or unbounded recursion with a visited guard handles all depths cleanly.
- **Concrete Fix:** Walk `parsed` recursively in `detectSensitiveRecoveryKitJson` (and check for dangerous keys via a `JSON.parse` reviver or full walk).

#### [MINOR-7] Front 7 — `offchain-anchor.ts` lacks direct negative-boundary unit tests
- **Evidence:** `src/core/offchain-anchor.ts:41-183`, `src/__tests__/review-decoder.test.ts:175-180`
- **Issue:** While `tryDecodeOffchainAnchor` itself is clean, the test suite only exercises the 6 happy-path opcodes plus 1 bad-magic payload via `review-decoder.test.ts`. None of the range boundaries (`grace < 2 / > 52`, `nudge < 1 / > 12`, `challenge < 1 / > 12`, `vacation 0 / > 26`, `HEARTBEAT` with `extraGraceEpochs !== 0`, `epochHint > 9999`, `vaultNonce === 0n`, null commitments/keys/digests, wrong lengths per opcode, wrong wire version, unknown opcode) have dedicated unit tests.
- **Concrete Fix:** Add an `offchain-anchor` describe block testing every boundary and malformed condition asserts `=== null` without throwing.

#### [MINOR-8] Front 9 — Undocumented Spec §2 / §1.2 API Signature Deviations
The brief notes that `create*`/`parse*` in `bundle-schema.ts` are `async` because K12 is async. Additional deviations from spec §2 / §1.2 found during audit:
1. `src/core/tx-codec.ts:150`: `decodeSignedTx` is `async` (`Promise<DecodedSignedTx>`), spec §2.1 lists sync — required due to async K12/SchnorrQ, should be reflected in spec.
2. `src/core/review-decoder.ts:85`: `buildPlainEnglishReview` is `async`, spec §2.3 lists sync (documented in file header comment, required for async `k12-hashes` watchlist).
3. `src/core/seed-auditor.ts:131`: `checkIdentityAgainstWatchlist` is `async`, spec §2.5 lists sync (documented in file header comment).
4. `src/core/tx-codec.ts:75`: `parseAirgapSeedInput` returns extra `hints: string[]` (additive, aligns with §2.1 doc comment); `signUnsignedTxWithSeed` adds optional `index?: number` (additive); `unsignedTxId` is an undocumented extra export (and broken — see MAJOR-1).
5. `src/core/tick-lead.ts:116`: `ArchivedTransactionRecord` is defined minimally in `tick-lead.ts` rather than `offchain-types.ts` (§1.2); `NetworkTickProfile` adds `tickSnapshotMaxAgeMs` & `archiverLagWarnTicks` (additive, aligns with §5.1).
6. Spec §1.2 reuse symbols deferred from Commit 1 (needed by Commit 2/3): `offchain-anchor.ts` encoders (`encodeOffchainHeartbeatAnchor`, `encodeOffchainExtendGraceAnchor`, `computeKitCheckTag4`, `verifyArchivedTxSignature`, `decodeRpcInputData`, `decodeRpcSignature64`), `k12.ts` heir-commit helpers, `constants.ts` `HOURS_PER_EPOCH`/`formatEpochsAsDuration`/`formatQu`.

---

### NITS

1. `src/core/bundle-schema.ts:146-152`: Dead unused helper `requireTickArray` (also casts `arr as number[]` without element validation). Remove.
2. `src/core/tick-lead.ts:165`: Unused local `const profile = resolveTickProfile(net, rpcUrl)`. Remove.
3. `src/core/qubic-keys.ts:31`: `stripped !== rawInput.replace(/\s/g, '')` is dead code (identical to `stripped = rawInput.replace(/\s+/g, '')`); lines 34 and 44 push two duplicate uppercase-letter hints for uppercase seeds. Fix condition to `/[^\x20\x09\x0a\x0d]/.test(rawInput.replace(/[^\s]/g, ''))` (detecting non-ASCII whitespace like NBSP/ZWSP) and deduplicate the uppercase hint.
4. `src/core/entropy.ts:171`: Duplicates `'QAIRGAP-DICE-V1|'` literal instead of calling `dicePreimageBytes` from `k12.ts:74`; `src/core/entropy.ts:223` has stray `export { concatBytes }`.
5. `src/core/practice-demo.ts:8`: Unused import `writeU64LE`; `L47` comment says `flags 0` while `L51` sets `buf[6] = 0x01`; `L88` `targetTicks[0] as number` assumes non-empty array if caller overrides `targetTicks`.
6. `src/core/constants.ts:74`: Unused export `DEMO_BUNDLE_KIND`.
7. `src/core/bundle-schema.ts:108-110`: Calls `utf8ToBytes(rawText)` twice on the error path; adding a fast `if (rawText.length > MAX_RAW_JSON_BYTES)` pre-check avoids allocating huge UTF-8 buffers on multi-MB DoS strings (safe because UTF-8 byte length is always `>=` UTF-16 `.length`).
8. `src/core/tx-codec.ts:236-243`: Manual loop instead of existing `bytesEqual` from `encoding.ts`.
9. `src/core/review-decoder.ts:62, 78`: Unused `hex` parameter (`void hex`) in `hexDumpRows`.

---

## Checked and CLEAN

Each front/invariant below was traced line-by-line against `QAirgap_SPEC_V2.md` and `@qubic-labs/core@1.0.3` / `@qubic-labs/schnorrq@1.0.2` with **no findings**:

1. **Front 1 — 80B Header Binary Layout, `cloneUnsignedTxWithTick`, `inputSize` Enforcement, `i64`/`u32` Decoding, & SchnorrQ Verify Path (`src/core/tx-codec.ts:116-196`):**
   - Verified offsets `0..31` (`sourcePublicKey32`), `32..63` (`destinationPublicKey32`), `64..71` (`amount` via `DataView.getBigInt64(0, true)` using `rawBytes.byteOffset + 64` — safe on subarray views), `72..75` (`tick` via `readU32LE`), `76..77` (`inputType`), `78..79` (`inputSize`), `80..` (`inputBytes`), `+64B` (`signature64`) match both spec §2.1 and `@qubic-labs/core` `buildUnsignedTransaction`.
   - `decodeUnsignedTx` enforces `rawBytes.length >= 80`, non-null source & destination keys, `0n <= amountQu <= MAX_I64`, `1 <= tick <= 0xffffffff`, `inputSize <= 880`, and exact `inputSize === rawBytes.length - 80`.
   - `decodeSignedTx` enforces exact `rawBytes.length === 80 + inputSize + 64`, verifies `schnorrqVerify(base.sourcePublicKey32, await unsignedTransactionDigest(rawUnsigned), signature64)` using `K12(raw[0..80+inputSize-1], 32)` and header bytes `0..31` (matching `signTransaction`).
   - `cloneUnsignedTxWithTick` validates `newTick` (`integer`, `1..0xffffffff`) and header integrity (`decodeUnsignedTx`), copies via `rawUnsigned.slice()`, and provably mutates **only** bytes `72..75`.
2. **Front 2 — Size Cap Before Parse, `lbl` Printable-ASCII + RTL Blocking, Canonical Base64, & Wire Key-Order Stability (`src/core/bundle-schema.ts:76-123, 218-243`, `src/core/encoding.ts:50-71`):**
   - 64KB cap (`MAX_RAW_JSON_BYTES = 65_536`) is checked **before** `JSON.parse` (`L108-112`).
   - `LBL_RE = /^[\x20-\x7E]{0,48}$/` strictly restricts to printable ASCII, blocking newlines, control chars, and Unicode RTL-override (`U+202E`).
   - `base64ToBytes` rejects whitespace, non-alphabet chars, and non-canonical trailing padding bits via strict `bytesToBase64(out) !== b64` round-trip check.
   - `canonicalJson` emits deterministic non-integer key order matching spec §8.2 wire byte counts across all 8 scenarios + 300B 3-tick (`896B`).
   - `ts[0] === baseTx.tick` and strictly ascending `u32` ticks (length 1 or 3) are enforced on `createUnsignedBundle` and `parseAndVerifyUnsignedBundle`.
3. **Front 3 — P0-1 Archive Progression Gate #1, Auto-Failover Scope, `uint32` Wraparound Guard, & Epoch Rollover Window (`src/core/tick-lead.ts:40-106, 154-182, 224-232`):**
   - For integer inputs, failover can **never** fire while `archiverProcessedTick < failedVariantTick` (`L154` returns `wait-for-archiver` unconditionally before any failover branch) or while `txRecord !== null` (`L160`).
   - Auto-failover (`auto-failover-0qu`) is strictly gated on `amountQu === 0n && isSelfTransfer` (`L176`); any value transfer (`amountQu > 0n`) or non-self `0-Qu` transfer can never auto-broadcast.
   - Balance change (`beforeBal.outgoingAmountQu !== afterBal.outgoingAmountQu || beforeBal.numberOfOutgoingTransfers !== afterBal.numberOfOutgoingTransfers`) deterministically returns `halt-balance-changed` (`L199-208`).
   - `computeTickPlan` rejects `liveTick + lead > 0xffffffff` (`L60`).
   - `epochRolloverHint` fires within ±15 min of Wednesday 12:00 UTC (`getUTCDay() === 3`, `Math.abs(minutes - 720) <= 15`).
4. **Front 4 — XOR Min-Entropy Preservation, Rejection Threshold `234` Zero-Modulo-Bias Proof, & 86B Counter-Stream Layout (`src/core/entropy.ts:176-197`, `src/core/k12.ts:79-93`):**
   - `mixed64[i] = csprng64[i] ^ diceHash64[i]` over 64 bytes guarantees `H_min(X XOR Y) >= max(H_min(X), H_min(Y))` for independent `X, Y`; verified under an all-zero broken CSPRNG.
   - `REJECTION_THRESHOLD = 234 = 9 * 26`: every residue `0..25` has exact multiplicity 9 in `0..233` (`22/256 = 8.59375%` discard), proving zero modulo bias (empirically confirmed `chi2 < 44.31` across 275,000 chars).
   - `seed55BlockInputBytes` produces exact 86-byte layout: `'QAIRGAP-SEED55-V1|'` (18B) `|| mixed64` (64B) `|| u32le(counter)` (4B).
5. **Front 5 — Numeric Threshold Table, Chi-Squared, Repeating Period, & Watchlist Normalization (`src/core/seed-auditor.ts:88-200, 242-291`):**
   - Every numeric threshold (`LOW_SHANNON_ENTROPY`, `LOW_UNIQUE_CHARS`, `LONG_CHAR_RUN`, `REPEATING_PERIOD`, `ALPHABET_SEQUENCE` cutoff values, `SKEWED_CHAR_DISTRIBUTION` `maxFreq` and `chi2` `52.62` / `37.70`) for both `qubic55` and `hex64` matches spec §7.1 verbatim.
   - `repeatingPeriodRatio` loops `p = 1..11`, `i = p..len-1`, dividing by `len - p` (matches P1-7 fix).
   - `chiSquared` sums `(O - E)^2 / E` over all 26 (`qubic55`) or 16 (`hex64`) alphabet symbols.
   - `parseWatchlistSnapshot` validates Qubic checksums via `verifyIdentity` (`identities` uppercased) and `/^[0-9a-f]{64}$/` (`k12-hashes` lowercased), matching `watchlistHashHex` (`K12("QAIRGAP-WL-V1|" || identityUpper, 32)` lowercase).
6. **Front 6 — Raw-Byte Trust Model, All 6 QKP1 Opcodes, Watchlist Alert, Non-Mainnet Replay Warning, & Unknown/Malformed Handling (`src/core/review-decoder.ts:85-337`):**
   - Source, destination, amount, `inputType`, `inputSize`, `inputBytes`, and all QKP1 fields are decoded strictly from raw `baseTx` bytes (`DecodedUnsignedTx`).
   - All 6 QKP1 opcodes (`0x01..0x06`) are decoded with plain-English headlines and rows; `0x01..0x04` escalate to `danger` + `requiresExplicitDangerAck = true` on `amountQu > 0n || !isSelfTransfer`.
   - `watchlistAlert` checks both `sourceIdentity` and `destinationIdentity` and escalates to `danger` + `requiresExplicitDangerAck = true`.
   - `nonMainnetReplayWarning` fires iff `net !== 'm'` (P0-4).
   - Unknown `inputType` (including `20819`, `999`), `inputType === 0` with `inputSize > 0`, and malformed `20811` all classify as `unknown-custom` with `danger`, `requiresExplicitDangerAck = true`, and 16-byte-row hex + ASCII dump.
7. **Front 7 — QKP1 Decoder Robustness (`src/core/offchain-anchor.ts:41-183`, `src/core/offchain-types.ts:13-33`):**
   - Verified **never throws** on non-`Uint8Array`, truncated buffers, wrong magic/version/opcode, or out-of-range fields — always returns `null`.
   - Exact per-opcode byte lengths verified: `0x01` = 64B, `0x02` = 64B, `0x03` = 56B, `0x04` = 84B, `0x05` = 52B, `0x06` = 20B.
   - Exact range validations verified: `grace 2..52`, `nudge 1..12`, `challenge 1..12`, `vacation (extraGraceEpochs) 1..26` (and `=== 0` on `0x01`), `epochHint <= 9999`, `vaultNonce >= 1n`, non-zero 32B commitments/pubkeys/digests on `0x01..0x05`.
8. **Front 8 — Practice Demo Fixtures (`src/core/practice-demo.ts:21-127`):**
   - `DEMO_SEED` has explicit 55-char runtime assertion (`27 + 28 = 55`, lowercase `[a-z]`, audits `FAIL` so users cannot mistake it for strong).
   - `buildDemoHeartbeatPayload` builds a valid 64B QKP1 `0x01` payload (`grace=4`, `nudge=2`, `challenge=2`, `extraGrace=0`, `nonce=1n`, `epochHint=232`, non-zero commitment).
   - `buildDemoUnsignedBundle` and `buildDemoSignedBundle` both set `demo: true`. (Subject to BLOCKER-1 for tamper-resistance of `demo: true`.)
9. **Front 9 — Test Determinism (`src/__tests__/*.test.ts`):**
   - Zero `Math.random()`, zero `Date.now()`, zero wall-clock `new Date()` across all 7 test suites. Fixed `mulberry32` seeds and fixed `Date.UTC(...)` timestamps ensure 100% deterministic execution across runs.

---

## Final Verdict

**`BUILD-READY-WITH-FIXES`**

### Mandatory Fix Checklist Before Proceeding to Commit 2 / Commit 3
1. **[BLOCKER-1]** Bind `demo` into `unsignedBundleChecksum` and `signedBundleChecksum`; disallow empty `lbl: ""` collision (`k12.ts`, `bundle-schema.ts`).
2. **[BLOCKER-2]** Fix `evaluateFailoverSafety` to scan all unattempted variants (don't abandon ready `t3` when `t2` expires/is risky) and require a valid pre-failure `beforeBal` (plus `latestOutgoingTransferTick` check) on value-transfer failover (`tick-lead.ts`).
3. **[MAJOR-1..10]** Fix `unsignedTxId` digest call (`tx-codec.ts`), NULL-ID check in `encodeUnsignedTx` (`tx-codec.ts`), strict `typeof entry.s === 'string'` check (`bundle-schema.ts`), `WRONG_BUNDLE_KIND` vs `INVALID_STRUCTURE`/`SENSITIVE_KIT_DETECTED` ordering (`bundle-schema.ts`), `sigs[0].t === baseTx.tick` check ordering (`bundle-schema.ts`), directional `longestAlphabetSequence` (`seed-auditor.ts`), 7-char `'zxcvbnm'` in `QWERTY_WALKS` (`seed-auditor.ts`), `hex64` watchlist/identity handling (`seed-auditor.ts`, `qubic-keys.ts`), URL-hostname localhost check in `resolveTickProfile` (`tick-lead.ts`), and `p ∈ 1..16` + wave-transition dice validation (`entropy.ts`).
