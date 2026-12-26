# QAirgap — Testing & Gates

## Mandatory per-milestone gates (spec §13.3)

```bash
npm run typecheck    # tsc --noEmit — 0 errors (strict + exactOptionalPropertyTypes)
npm test             # vitest run — all suites green
npm run build        # emits BOTH HTMLs + runs §13.1 CSP/module/network assertions
sha256sum dist/QAirgap_Signer.html dist/QAirgap_Watch.html > dist/SHA256SUMS.txt
```

Current state (Dec 26, 2026): typecheck clean · **145/145 tests, 11 suites** ·
both bundles build with all assertions passing · checksums in `dist/SHA256SUMS.txt`.

## Test suites

| Suite | File | Covers |
|---|---|---|
| 1 | `k12-and-schnorrq-golden.test.ts` | K12 golden vectors, heir preimage, schnorrq parity vs QKeep/qubic-core |
| 2 | `tx-codec-fuzz.test.ts` | 10K-combo wire fuzz (mulberry32, deterministic), byte-exact §8.2 wire counts |
| 3 | `bundle-schema-and-qr.test.ts` | Bundle create/parse/verify, checksums, sensitive-kit rejection, QR transport |
| 4 | `dice-entropy.test.ts` | Dice entropy: chi² < 44.31 uniformity, rejection band |
| 5 | `seed-auditor.test.ts` | Seed auditor: weak-pattern detection, hex64 paths |
| 6 | `tick-lead.test.ts` | Tick-lead profiles, failover matrix (P0-1 archive-gated lock) |
| 7 | `review-decoder.test.ts` | Review decoder: plain-English rendering incl. QKP1 anchors |
| 8 | `build-isolation.test.ts` | Bundler §13.1 assertions — Signer (zero net) + Watch (net present, CSP inverse) |
| 9 | `offchain-encode.test.ts` | QKP1 HEARTBEAT encoder: round-trip, demo byte-parity, validation |
| 10 | `review-fixes.test.ts` | Commit-2 review regressions (decoder/transport fixes) |
| 11 | `review-fixes-c3.test.ts` | Commit-3 adversarial review (neon-high) regressions — one test per BLOCKER/MAJOR/MINOR finding ID |

Component-only Commit-3 fixes without a unit boundary (verified manually in the
built app): BLOCKER-1/2 broadcast + failover flow (core contracts pinned by
suite 11's `evaluateVariantEligibility`/`evaluateFailoverSafety` tests), BLOCKER-6
JSON download (Blob now carries the JSON text, QR PNG is a separate control),
MAJOR-3 From/To rendering + ack gates (data pinned by suite 11 MAJOR-3 test).

## Physical mobile device-test gate (Commit 2, spec §15)

Status: **partially passed** — Dec 26, 2026, OPPO Find N5 + Samsung Browser.

- ✅ Signer opens from `file://` (downloaded) and LAN HTTP; seed unlock, review
  card, signing, and signed-QR emission all work.
- ✅ File/paste scan paths work end-to-end.
- ⚠️ Photo-QR scan of a **laptop screen** QR: jsQR failed 10×; ZXing (shipped
  since `23d539b`) also failed on the same photo. Forensics: OpenCV decoded the
  exact same photo perfectly — the QR and photo were fine; screen-moiré defeats
  in-browser JS decoders at this angle. **Not a blocker** (file/paste paths are
  first-class), but photo-scan robustness remains open. Candidate fix:
  OpenCV-WASM fallback decoder (proven against the exact failing photo).
- ⏳ Live-camera scan path: untested on device since the ZXing swap.
- ⏳ iOS Safari (Files app) + Android Chrome airplane-mode runs: pending.

## Mainnet E2E gate (Commit 3, spec §15)

Pending — requires the air-gapped Signer + funded test identity:

1. [ ] 1 standard transfer: Watch builds (small amount, e.g. 100 Qu) → Signer
       signs on airplane-mode phone → Watch scans signed QR → broadcast →
       `Confirmed!` with `moneyFlew=true` on explorer.qubic.org.
2. [ ] 1 QKP1 heartbeat check-in: Tab B vault load → build → sign → broadcast →
       archive confirms (0-Qu, idempotent).
3. [ ] Verify safety-net behavior: miss variant 1 → archive-gated failover to
       variant 2 (auto for 0-Qu).
4. [ ] Record txIds + receipts in `TESTING.md` / kb.