# QAirgap Pre-Ship Audit (Retroactive) — `docs/HOWTO.md`, `README.md`, and `v0.1.0` Release Packaging

**Audit date:** 2026-12-26  
**Repo / HEAD audited:** `/home/zuqka/qairgap` at `145c48da3fec632d51ed3370b99a4215c136fb92` (tag `v0.1.0`)  
**Verdict:** **`REBUILD-RELEASE`** (**doc fixes first** — ship `docs/HOWTO.md` + `README.md` fixes immediately, then fix Tailwind v4 build determinism + `SHA256SUMS.txt` paths and replace `v0.1.0` release assets or cut `v0.1.1`)

> **Important risk note:** The shipped `v0.1.0` bundles (`QAirgap_Watch.html` `04bbe5a6…`, `QAirgap_Signer.html` `ead6f758…`) contain **100% byte-identical JavaScript** to HEAD `145c48d`, pass all 145 tests + `tsc --noEmit` + §13.1 assertions, and have **zero security blockers**. The `REBUILD-RELEASE` verdict is driven by **reproducible-build verification failure** on tag `v0.1.0` (Tailwind v4 scans committed `index.html`/`docs/` and changes the inline CSS by +1,244 B on rebuild) and a **broken `dist/` path prefix inside the released `SHA256SUMS.txt`** (which breaks `sha256sum -c SHA256SUMS.txt`).

---

## Executive Summary of Findings

| ID | Severity | Area | Location | Summary |
|---|---|---|---|---|
| **M1** | **major** | A1 + A2 (Security) | `docs/HOWTO.md:156-158`, `README.md:52-54` vs `watch.html:6` | **False Watch CSP claim:** both docs claim Watch CSP allows only mainnet + local-testnet endpoints; actual CSP is `connect-src https: http://127.0.0.1:* http://localhost:*` (any HTTPS origin, per spec §10.2). `README.md:21` contradicts `README.md:53`. |
| **M2** | **major** | A1 + A4 (Walkthrough) | `docs/HOWTO.md:47-48,133-138` vs `src/core/practice-demo.ts:22`, `src/signer/SignerApp.tsx:188,250`, `src/core/tx-codec.ts:233` | **Practice Mode walkthrough is uncompletable from the doc:** Watch builds for `DEMO_SEED`, and Signer enforces `WRONG_KEY`, yet `DEMO_SEED` (`qairgapdemopracticemodeonlyxxxxxxxxxxxxxxxxxxxxxxxxxxxx`) is never shown in HOWTO, README, Watch, or Signer (and Signer's `Try Practice Run — Fake Test Tx` button only calls `setPractice(true)` instead of `runPractice()`). |
| **M3** | **major** | A1 (UI/Flow) | `docs/HOWTO.md:63` vs `src/watch/WatchApp.tsx:281-286,824-825` | **Non-existent tick picker documented:** HOWTO claims `"Single-target: one shot at the tick you pick (≥ 60 ticks out recommended)"`. Watch has no tick/lead input — button is `Single Time Slot (~4–8 min)` and hardcodes `defaultSingleLeadTicks` (`+240` mainnet / `+30` local testnet); 60 ticks is the mainnet broadcast-ready margin. |
| **M4** | **major** | A1 (UI/Flow) | `docs/HOWTO.md:71-82` vs `src/signer/SignerApp.tsx:220-298` | **Signer steps are backwards & omit mandatory Pre-Flight Checklist:** Opening Signer blocks on a 3-checkbox Pre-Flight Checklist; then you MUST scan/load the unsigned bundle *before* `SeedUnlockPanel` appears (you cannot unlock the seed first), and signing requires two clicks (`Sign Transaction` → `Sign N time slot(s) now`). |
| **M5** | **major** | A3 (Packaging) | `src/styles.css:1`, `dist/` vs `v0.1.0` release `SHA256SUMS.txt` | **Reproducible-build failure on tag `v0.1.0`:** Running `npm run build` at `145c48d` produces different hashes (`959cbaf2…` Watch, `cff03b88…` Signer) than published `04bbe5a6…` / `ead6f758…`. Root cause: bare `@import "tailwindcss";` scans committed `index.html` (`84a553d`), `docs/HOWTO.md`, and untracked files, growing inline CSS on line 80 by +1,244 B (JS is byte-identical). |
| **m1** | **minor** | A3 (Packaging) + A1/A2 | Release `SHA256SUMS.txt`, `docs/HOWTO.md:30,166`, `README.md:22,68` | **`SHA256SUMS.txt` has `dist/` path prefixes** (`dist/QAirgap_Signer.html`, `dist/QAirgap_Watch.html`), breaking `sha256sum -c SHA256SUMS.txt` on downloaded release assets; HOWTO cites `dist/SHA256SUMS.txt` even though `dist/` is gitignored and the release asset is `SHA256SUMS.txt`. |
| **m2** | **minor** | A1 (Network UI) | `docs/HOWTO.md:42-43` vs `src/watch/WatchApp.tsx:441-499` | **Preset button labels & custom RPC validation:** Preset buttons render raw IDs (`mainnet`, `local-testnet`, `custom`), not `Qubic Mainnet`/`Local Testnet` (only the header badge shows those); and custom RPC URL is **not** validated live (no syntax/scheme/reachability check before saving). |
| **m3** | **minor** | A1 + A2 (Location) | `docs/HOWTO.md:47,133` vs `README.md:45`, `src/watch/WatchApp.tsx:421-433` | **Practice Mode toggle location wrong in HOWTO:** HOWTO says `(step 1 card)` / `in step 1`; it is actually in the **top header bar** (consistent with `README.md:45`). |
| **m4** | **minor** | A1 (UI/Filenames) | `docs/HOWTO.md:66-67,81-82,88-90` vs `src/watch/WatchApp.tsx:876-877`, `src/signer/SignerApp.tsx:295-296`, `src/shared-ui/QrScannerModal.tsx:169-256` | **Button labels & signed filename wrong:** Neither app has a `Download .json` button (Watch: `Download .qubic-unsigned.json` → `qairgap-unsigned.qubic-unsigned.json`; Signer: `Download File` → `QAirgap_signed.json` / `QAirgap_signed_DEMO.json` — **`.qubic-signed.json` does not exist**). Scanner's `Load File Instead (.json)` and `Paste Text` are collapsed inside `<details>` after clicking `Take Photo of QR Code` / `Scan Signed QR`. |
| **m5** | **minor** | A1 (UI control) | `docs/HOWTO.md:56-57` vs `src/watch/WatchApp.tsx:371-383,921-951` | **≥ 50% confirmation is a modal, not a checkbox:** Clicking `Build Unsigned QR` opens a `Big transfer` modal with `Yes, build it` / `Cancel` buttons. |
| **m6** | **minor** | A1 (Copy/Paste) | `docs/HOWTO.md:76,92` vs `src/shared-ui/QrDisplay.tsx:40-86` | **No "copy JSON" control exists on Watch or Signer:** `QrDisplay` only renders the QR image, `Fullscreen Large QR`, the JSON download button, and `Save QR image`. To paste JSON, users must download the `.json` file and copy its text externally. |
| **m7** | **minor** | A1 (Checkboxes) | `docs/HOWTO.md:97-105,152` vs `src/watch/BroadcastPanel.tsx:131-145,557-593`, `src/core/bundle-schema.ts:471` | **Checkbox scope nuances:** (a) `NETWORK MISMATCH` only shows a blocking checkbox for `mainnet ↔ local-testnet` (`hardNetMismatch`); mismatches involving `custom` (`c`) show an amber badge with **no checkbox**. (b) `NOT THE BUNDLE BUILT THIS SESSION` only fires when a bundle was built in the *current* Watch tab (`expectedBaseB64 !== undefined`); reloading or using a second device suppresses it. |
| **m8** | **minor** | A1 (Troubleshooting) | `docs/HOWTO.md:150,152` vs `src/watch/WatchApp.tsx:879-896`, `src/signer/SignerApp.tsx:214,479` | **Troubleshooting inaccuracies:** (a) Countdown bar never turns red (always `bg-emerald-500`, and at 0 says `"Target tick reached — sign & broadcast now."`). (b) Signer has no prominent top NETWORK badge before loading a bundle (only a 10px footer profile label and a non-mainnet warning inside `TxReviewCard` after loading). |
| **m9** | **minor** | A1 (QKeep manual) | `docs/HOWTO.md:126-127` vs `src/watch/WatchApp.tsx:313-315,336,639-676` | **Manual QKeep fields omit timing & passphrase flag:** Manual entry only accepts nonce, beneficiary commitment, and kit tag; `grace=4`, `nudge=2`, `challenge=2`, and `flags=0` are hardcoded. Passphrase-locked vaults (`flags=1`) or custom windows should load from blockchain or paste JSON. |
| **m10** | **minor** | A1 (Failover scope) | `docs/HOWTO.md:60-61,113` vs `src/core/tick-lead.ts:183,195` | **0-Qu auto-failover is self-transfer only:** Auto-rebroadcast triggers only when `amountQu === 0n && isSelfTransfer` (0-Qu transfers to another wallet also require balance proof + manual confirmation). Also `+120/+240/+360` is mainnet; local testnet uses `+30/+60/+90`. |
| **m11** | **minor** | A2 (`README.md`) | `README.md:38-44,70` | **`README.md` inconsistencies:** (a) Step 5 repeats the reversed Signer order ("unlock the seed, scan...") and omits Pre-Flight Checklist; (b) line 70 cites `QAIRGAP_SPEC_V2.md` (wrong case — committed file is `QAirgap_SPEC_V2.md`); (c) README never links to `docs/HOWTO.md`. |
| **m12** | **minor** | A4 (Completeness) | `docs/HOWTO.md` (multiple sections) | **First-time-user omissions:** mid-flow reload/phone-death recovery & dedup/balance check, broadcast expiry thresholds (60 ready / 35 hard-expire) & Wednesday 12:00 UTC epoch rollover, never reuse a Mainnet seed on Testnet (P0-4), exact `localStorage` persistence & private-mode degradation, custom RPC HTTPS/CORS rules, QR 950B/`file-required` fallback, and current E2E/photo-moiré device-test caveats (`TESTING.md`). |
| **n1–n5** | **nit** | A1 / A2 / A3 | Various (see §Nits) | Internal dev commentary (`OPPO lifeline`, `C3 review`), `Send Slot N Now` (`N` = tick number), `Confirmed!` vs `Confirmed on-chain!`, Watch address checksum error message text, untracked `.github/workflows/pages.yml` vs branch `index.html`. |

---

## Detailed Findings

### Blockers
**None** in the shipped `v0.1.0` runtime security or core transaction/broadcast code.

---

### Majors

#### M1 — False Watch CSP claim in `docs/HOWTO.md` and `README.md` (A1, A2)
- **Locations:**
  - `docs/HOWTO.md:156-158`: `"reads tick/balance/archive over HTTPS (rpc.qubic.org, api.qubic.org; loopback for testnet), broadcasts the signed bundle. CSP allows those only."`
  - `README.md:52-54`: `"CSP allows only the mainnet + local-testnet RPC endpoints."` (contradicts `README.md:21`, which correctly says `CSP connect-src https: + form-action 'none', spec §10.2`)
  - Also echoed in code comment `src/watch/WatchApp.tsx:11-12`.
- **Actual code (`watch.html:6`, verified in shipped `dist/QAirgap_Watch.html` and `index.html`):**
  ```html
  connect-src https: http://127.0.0.1:* http://localhost:*;
  ```
- **Why it matters:** Overstating CSP restrictions is a security-documentation error. `connect-src https:` intentionally allows **any** HTTPS origin so custom RPC URLs work (spec §10.2 Option A).
- **Concrete fix:**
  - In `docs/HOWTO.md:156-158`: change to `"reads tick/balance/archive and broadcasts over HTTPS (defaults: rpc.qubic.org, api.qubic.org) or loopback HTTP for local testnet. CSP (connect-src https: http://127.0.0.1:* http://localhost:*, form-action 'none') permits HTTPS RPC endpoints (including custom RPCs) and loopback only — no non-loopback HTTP."`
  - In `README.md:53`: change to `"CSP allows HTTPS RPC endpoints (including custom RPCs) and loopback testnet only (connect-src https: http://127.0.0.1:* http://localhost:*; form-action 'none')."`

#### M2 — Practice Mode walkthrough cannot be completed from `docs/HOWTO.md` (A1, A4)
- **Locations:**
  - `docs/HOWTO.md:47-48` ("builds a fake demo bundle against the demo seed — walk the entire flow with zero money at risk. Recommended first.")
  - `docs/HOWTO.md:133-138` ("Scan it back through the Signer with the demo seed → Watch shows PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)")
  - `src/core/practice-demo.ts:22`: `export const DEMO_SEED = 'qairgapdemopracticemodeonly' + 'x'.repeat(28)`
  - `src/core/tx-codec.ts:233`: `signUnsignedTxWithSeed` hard-rejects any seed whose derived public key does not match `baseTx.sourceIdentity` (`WRONG_KEY`).
  - `src/signer/SignerApp.tsx:188,250`: `runPractice()` (which unlocks `DEMO_SEED` and builds a demo signed bundle) is dead/unreferenced; the button `Try Practice Run — Fake Test Tx` at line 250 only calls `onClick={() => setPractice(true)}`.
- **Why it matters:** A user following the HOWTO's recommended first step gets Watch's demo unsigned bundle, scans it into Signer, and is asked for a 55-letter seed. Neither Watch, Signer, `docs/HOWTO.md`, nor `README.md` ever displays `DEMO_SEED`, so any seed they type fails with `WRONG_KEY`.
- **Concrete fix:**
  - **Immediate doc fix (`docs/HOWTO.md` §5):** Print the exact public Practice Mode demo seed (both raw `qairgapdemopracticemodeonlyxxxxxxxxxxxxxxxxxxxxxxxxxxxx` and 11×5 grouped `qairg apdem oprac ticem odeon lyxxx xxxxx xxxxx xxxxx xxxxx xxxxx`) and note that it is a publicly known worthless test seed — never send real Qu to its address.
  - **Code follow-up (next release):** Wire `SignerApp.tsx:250` to `runPractice()` and/or add a `"Use Demo Seed"` button in `SeedUnlockPanel` when `bundle.demo === true`.

#### M3 — Non-existent single-target tick picker described in `docs/HOWTO.md` (A1)
- **Locations:**
  - `docs/HOWTO.md:63`: `"- Single-target: one shot at the tick you pick (≥ 60 ticks out recommended)."`
  - `src/watch/WatchApp.tsx:281-286,824-825`: UI button is **`Single Time Slot (~4–8 min)`**; `computeTickPlan` is called without `customLeadTicks`, so it always uses `profile.defaultSingleLeadTicks` (`+240` ticks on mainnet, `+30` ticks on local testnet, `src/core/constants.ts:26,38`).
- **Why it matters:** Users will look for a tick/offset input field that does not exist in `WatchApp.tsx`. Meanwhile `≥ 60` ticks is `MAINNET_PROFILE.broadcastReadyMinTicks` (`src/core/constants.ts:29`, broadcast eligibility threshold), not a user-entered build setting.
- **Concrete fix:** Update `docs/HOWTO.md:63` to:
  `"- **Single Time Slot (~4–8 min)**: one shot at a fixed lead (+240 ticks on mainnet, +30 on local testnet; on broadcast, ≥ 60 ticks remaining is ready, 35–59 prompts a risky-tick warning, < 35 expires)."`

#### M4 — Signer workflow order is reversed and omits the mandatory Pre-Flight Checklist (A1, A2)
- **Locations:**
  - `docs/HOWTO.md:71-82` (steps 4–7) and `README.md:38-41` (step 5)
  - `src/signer/SignerApp.tsx:220-239` (Pre-Flight Checklist), `257-287` (Scan → Review → Unlock → Sign), `290-303` (Signed QR + Download + Wipe)
- **Actual Signer flow in `SignerApp.tsx`:**
  1. Complete the 3-checkbox **Pre-Flight Checklist** (`1. Turn on Airplane Mode`, `2. Turn OFF Wi-Fi & Bluetooth`, `3. Make sure nobody can see your screen`) — the entire Sign UI is hidden (`!preflightDone ? null : ...`) until all 3 are checked.
  2. Click **`Take Photo of QR Code`** (which opens the scanner modal with `Take Photo of QR Code`, `Live Camera Scanner` if available, and collapsible `Load File Instead (.json) / Paste Text`).
  3. Review the plain-English `TxReviewCard` (and check the danger acknowledgment box if flagged).
  4. **Only now** does `SeedUnlockPanel` appear — enter the 55-letter seed (paper 11×5 grouping accepted) and click **`Sign Transaction`** to validate/unlock it.
  5. Click the newly revealed **`Sign 3 time slots now`** (or **`Sign 1 time slot now`**) button to produce the signed QR.
  6. After scanning/downloading (`Download File` → `QAirgap_signed.json`), click **`Wipe Seed & Done`** to clear the seed from memory.
- **Concrete fix:** Rewrite `docs/HOWTO.md` steps 4–7 (and `README.md` Quick start step 5) to match the exact order and button labels above.

#### M5 — Reproducible-build failure on tag `v0.1.0` due to unscoped Tailwind v4 content scanning (A3)
- **Locations:**
  - `src/styles.css:1` (`@import "tailwindcss";`)
  - Released `v0.1.0` assets & `SHA256SUMS.txt` vs `npm run build` at HEAD `145c48d` (tag `v0.1.0`)
- **Observed measurements:**
  - **Pre-build / shipped `v0.1.0` (built 22:17, before `84a553d` + `145c48d`):**
    - `QAirgap_Watch.html`: `798,653 B`, sha256 `04bbe5a67825ad32437f7af3023e4c671dff60c980e293c14d6720285e5e878b` (matches `index.html` and live GitHub Pages)
    - `QAirgap_Signer.html`: `779,342 B`, sha256 `ead6f758696611c4bf46bdec5fff9eca5a4b647153513e8702902e473ee68fc5`
  - **Rebuilt at HEAD `145c48d` (`npm run build`):**
    - `dist/QAirgap_Watch.html`: `799,897 B` (+1,244 B), sha256 `959cbaf21761feb30c9c6a7fcb6d6fca03bfa9a5cb32a6eb32bb1a11c8dd8190`
    - `dist/QAirgap_Signer.html`: `780,586 B` (+1,244 B), sha256 `cff03b882809e8dd94115f2852aa736088a8db780fa34272671dbf624a0a7030`
- **Forensic diff:** Line-by-line comparison against shipped `index.html` and downloaded release `QAirgap_Signer.html` proved that **all HTML and JavaScript lines are 100% byte-identical** on both bundles. The **only** change is Line 80 (inline `<style>`): `21,587 B → 22,831 B` (+13 utility classes: `.bg-purple-500`, `.bg-sky-500`, `.filter!`, `.gap-0`, `.grow`, `.h-1`, `.inline-block`, `.invert`, `.max-w-2xl`, `.mx-0`, `.py-0`, `.resize`, `.transform`, plus `--tw-rotate-*`/`--tw-skew-*` properties). Because `src/styles.css` has bare `@import "tailwindcss";`, Tailwind v4 scans every non-gitignored file in the repo root — including committed `index.html` (798 KB of minified JS/CSS added in `84a553d`), `docs/HOWTO.md` (`145c48d`), and any untracked workspace files (`docs/legacy/`, `VERIFICATION_BRIEF_HOWTO.md`, etc.).
- **Why it matters:** Independent auditors cloning tag `v0.1.0` and running `npm run build` cannot reproduce the hashes in `SHA256SUMS.txt`. For an offline crypto signer, build reproducibility is a primary trust check.
- **Concrete fix:**
  1. Scope Tailwind scanning in `src/styles.css:1`:
     ```css
     @import "tailwindcss" source("../src");
     ```
  2. Verify two builds (clean worktree vs extra markdown files in root) produce byte-identical sha256 hashes.
  3. Rebuild both HTMLs, update `index.html`, regenerate `SHA256SUMS.txt` without `dist/` prefixes (see `m1`), and replace `v0.1.0` release assets (or tag `v0.1.1`).

---

### Minors

#### m1 — `SHA256SUMS.txt` has `dist/` path prefixes and doc path mismatch (A3, A1, A2)
- **Locations:** Release asset `SHA256SUMS.txt`, `docs/HOWTO.md:30,166`, `README.md:22,68`, `TESTING.md:10`.
- **Evidence:** Downloaded release `SHA256SUMS.txt` contains:
  ```text
  ead6f758696611c4bf46bdec5fff9eca5a4b647153513e8702902e473ee68fc5  dist/QAirgap_Signer.html
  04bbe5a67825ad32437f7af3023e4c671dff60c980e293c14d6720285e5e878b  dist/QAirgap_Watch.html
  ```
  When a user downloads the 3 flat release assets (`QAirgap_Signer.html`, `QAirgap_Watch.html`, `SHA256SUMS.txt`) and runs `sha256sum -c SHA256SUMS.txt`, it fails with `dist/QAirgap_Signer.html: No such file or directory`. Meanwhile `docs/HOWTO.md:30,166` refers to `dist/SHA256SUMS.txt`, which does not exist in git (`dist/` is in `.gitignore`).
- **Concrete fix:** Generate release checksums with `(cd dist && sha256sum QAirgap_Signer.html QAirgap_Watch.html > SHA256SUMS.txt)` (update the command in `README.md:68` & `TESTING.md:10`), and in `docs/HOWTO.md:30,166` refer to the release asset `SHA256SUMS.txt` with `sha256sum -c SHA256SUMS.txt`.

#### m2 — Network preset button labels & false "validates it live" claim (A1)
- **Locations:** `docs/HOWTO.md:42-43` vs `src/watch/WatchApp.tsx:441-499`.
- **Evidence:**
  1. Preset buttons render raw preset IDs: `mainnet`, `local-testnet`, `custom` (`WatchApp.tsx:441-471`), NOT `Qubic Mainnet` / `Local Testnet` (those appear in the top-right badge after selection; also `LOCAL_TESTNET_PRESET.networkLabel` in `src/net/rpc-client.ts:104` is `'Local Testnet (AIO dev-kit)'` while `WatchApp.tsx:467` sets `'Local Testnet'`).
  2. Custom RPC input (`WatchApp.tsx:473-499`) has **zero** live validation — no URL parse check, no scheme check (non-loopback `http://` fails silently via CSP), and no connectivity probe before `Save network`; errors only appear later in the header tick status (`RPC error: ...`) on the next poll.
- **Concrete fix:** Update `docs/HOWTO.md:42-43` to name the actual preset buttons (`mainnet` / `local-testnet` / `custom`) and state `"Custom HTTPS RPC URLs (or loopback http://127.0.0.1 / localhost) are supported — after clicking Save network, verify the header shows a green dot with the live Epoch & Tick."`

#### m3 — Practice Mode toggle location wrong in `docs/HOWTO.md` (A1, A2)
- **Locations:** `docs/HOWTO.md:47` (`(step 1 card)`), `docs/HOWTO.md:133` (`in step 1`) vs `src/watch/WatchApp.tsx:421-433` (top `<header>` bar) and `README.md:45` (`Watch top bar`).
- **Concrete fix:** Change both occurrences in `docs/HOWTO.md` to **"top header bar"** (matching `README.md` and `WatchApp.tsx`).

#### m4 — Download button labels, `.qubic-signed.json` filename, and hidden scanner disclosure (A1)
- **Locations:** `docs/HOWTO.md:66-67,74-76,81-82,88-90` vs `src/watch/WatchApp.tsx:876-877`, `src/signer/SignerApp.tsx:295-296`, `src/shared-ui/QrScannerModal.tsx:169-256`.
- **Evidence:**
  - Watch download button: **`Download .qubic-unsigned.json`** → saves `qairgap-unsigned.qubic-unsigned.json` (plus `Save QR image` → `.png`).
  - Signer download button: **`Download File`** → saves **`QAirgap_signed.json`** (or **`QAirgap_signed_DEMO.json`** in Practice Mode). **`.qubic-signed.json` does not exist anywhere in the codebase.**
  - In `QrScannerModal.tsx`, `Load File Instead (.json)` and the paste box (`Use pasted text`) are inside a collapsed `<details>` disclosure labeled **`Load File Instead (.json) / Paste Text`** below `Take Photo of QR Code` and `Live Camera Scanner`.
- **Concrete fix:** Quote the exact labels and filenames (`Download .qubic-unsigned.json` / `qairgap-unsigned.qubic-unsigned.json`, `Download File` / `QAirgap_signed.json`, and expand `Load File Instead (.json) / Paste Text` inside the scanner modal).

#### m5 — ≥ 50% balance confirmation is a modal dialog, not a checkbox (A1)
- **Locations:** `docs/HOWTO.md:56-57` vs `src/watch/WatchApp.tsx:371-383,921-951`.
- **Evidence:** When `amountQu * 2n >= balance.balanceQu`, clicking `Build Unsigned QR` opens a **`Big transfer`** modal with **`Yes, build it`** / **`Cancel`** buttons.
- **Concrete fix:** Replace `"explicit confirmation checkbox"` with `"explicit confirmation dialog (Big transfer → Yes, build it)"`.

#### m6 — No "copy JSON" UI exists on Watch or Signer (A1, A2)
- **Locations:** `docs/HOWTO.md:76,92`, `README.md:40` vs `src/shared-ui/QrDisplay.tsx:40-86`.
- **Evidence:** `QrDisplay` renders no raw JSON text box and no Copy button. Users cannot directly "copy the signed JSON from the Signer" without first clicking `Download File` (`QAirgap_signed.json`) and opening the file in a text editor.
- **Concrete fix:** Clarify in Step 10 (and Step 5) that to use Paste, download the `.json` file first and copy its text contents (or decode the QR with a scanner).

#### m7 — Broadcast warning checkbox scope (`NETWORK MISMATCH` custom RPC & `NOT THE BUNDLE BUILT THIS SESSION`) (A1)
- **Locations:** `docs/HOWTO.md:97-105,152` vs `src/watch/BroadcastPanel.tsx:131-145,557-593`, `src/core/bundle-schema.ts:471`.
- **Evidence:**
  1. `hardNetMismatch` is true **only** for `m ↔ t` (`BroadcastPanel.tsx:132-134`). If either side is `custom` (`c`), Watch displays a non-blocking amber badge (`BroadcastPanel.tsx:567-571`) with **no checkbox**.
  2. `matchesActiveSession` (`bundle-schema.ts:471`) returns `null` (not `false`) when `expectedBaseB64 === undefined` (e.g., after a page refresh or when scanning on a different device than the one that built the bundle). Thus `NOT THE BUNDLE BUILT THIS SESSION` only appears when a *different* bundle was built earlier in the **same open tab**.
- **Concrete fix:** State in Step 11 that `NETWORK MISMATCH` requires a checkbox between Mainnet and Local Testnet (custom RPC shows an informational amber warning), and clarify when `NOT THE BUNDLE BUILT THIS SESSION` fires (same-tab comparison only — always verify From/To/amount after a reload or on another device).

#### m8 — Troubleshooting table inaccuracies (countdown color & Signer network badge) (A1)
- **Locations:** `docs/HOWTO.md:150,152` vs `src/watch/WatchApp.tsx:879-896`, `src/signer/SignerApp.tsx:214,479`, `src/core/review-decoder.ts:249`.
- **Evidence:**
  - `Bundle countdown stuck / red`: Watch's progress bar is always `bg-emerald-500` (never turns red), and at expiry displays `"Target tick reached — sign & broadcast now."` Only the top header RPC status dot turns red on RPC poll error. Also users cannot "build too close" (lead is fixed); expiry happens if signing/scanning takes too long.
  - `Wrong network sent`: Signer has no top NETWORK badge — only a 10px footer (`Mainnet profile` / `Local Testnet profile` / `Custom profile`, updated only after loading an unsigned bundle) plus a prominent amber replay warning in `TxReviewCard` for any non-mainnet bundle.
- **Concrete fix:** Update both troubleshooting rows to match actual UI cues (header red dot / countdown hitting 0; Watch top-right network badge + Signer `TxReviewCard` non-mainnet warning banner).

#### m9 — QKeep manual entry omits grace/nudge/challenge/passphrase-flag inputs (A1, A4)
- **Locations:** `docs/HOWTO.md:126-127` vs `src/watch/WatchApp.tsx:313-315,336,639-676`.
- **Evidence:** `Manual public-only fields` only exposes inputs for `Vault nonce`, `Beneficiary commitment`, and `Kit check tag`. `grace` (4), `nudge` (2), `challenge` (2), and `flags` (0) are hardcoded when `vault === null`.
- **Concrete fix:** Add a note in §4: *"Manual entry uses default windows (grace 4 / nudge 2 / challenge 2) and bearer flags (0); use **Load My Vault From Blockchain** or paste an archived QKP1 tx JSON to preserve custom windows and passphrase-locked kit flags."*

#### m10 — 0-Qu auto-failover is self-transfer only; mainnet vs testnet offsets (A1)
- **Locations:** `docs/HOWTO.md:60-61,113` vs `src/core/tick-lead.ts:183,195`, `src/core/constants.ts:27,39`.
- **Evidence:** `evaluateFailoverSafety` only emits `auto-failover-0qu` when `amountQu === 0n && isSelfTransfer` (non-self 0-Qu transfers also require balance proof + manual confirm). Safety-net offsets `+120/+240/+360` are mainnet (`MAINNET_PROFILE`); local testnet uses `+30/+60/+90` (`TESTNET_PROFILE`).
- **Concrete fix:** Clarify `"0-Qu self-transfers"` for auto-rebroadcast and note `"(+30/+60/+90 on Local Testnet)"` alongside `+120/+240/+360`.

#### m11 — `README.md` consistency issues (A2)
- **Locations:** `README.md:38-41,70` (plus `README.md:53` already tracked under **M1**).
- **Evidence:**
  1. Quick start step 5 has the same reversed Signer order ("unlock the seed, scan...") and omits the Pre-Flight Checklist.
  2. Line 70 references `QAIRGAP_SPEC_V2.md`, whereas the committed file is `QAirgap_SPEC_V2.md` (breaks on case-sensitive Linux/GitHub links).
  3. `README.md` does not link to `docs/HOWTO.md`.
- **Concrete fix:** Fix case to `QAirgap_SPEC_V2.md`, fix step 5 order, and add a prominent link to `docs/HOWTO.md` under Quick start.

#### m12 — `docs/HOWTO.md` first-time-user completeness gaps (A4)
Omissions a first-time user should know before moving real Qu:
1. **Phone/browser reload or crash mid-flow:**
   - Reloading Watch *before* Send loses the unsigned bundle session state (safe — you can still scan the signed bundle and Send, just double-check From/To/amount because session-match won't warn).
   - Reloading Watch *during* tracking stops the poller and clears the in-memory `beforeBal` proof, **but** the attempt was already persisted in 24h dedup storage *before* the RPC call. Re-scanning will show `DUPLICATE` — for **paid transfers**, check your balance or `explorer.qubic.org` before confirming any re-broadcast!
2. **Exact bundle expiry & timing rules + Wednesday 12:00 UTC epoch rollover:**
   - Mainnet Auto-Retry slots span ~2–4 / ~4–8 / ~6–12 min (`+120/+240/+360` at ~1–2 s/tick); Single Time Slot is ~4–8 min (`+240`). Broadcast eligibility on mainnet: `≥ 60` ticks = ready, `35–59` = `Target tick very close` modal (`Send anyway`), `< 35` = hard-expired (no funds moved — rebuild).
   - Avoid signing time-sensitive bundles within ±15 min of Qubic's weekly **Wednesday 12:00 UTC** epoch transition (ticks pause and future-tick queues reset).
3. **Testnet vs Mainnet seed-isolation rule (P0-4):** Never enter a real Mainnet seed into a Testnet signing flow — Qubic has no chain ID, so a Testnet signature is cryptographically valid on Mainnet.
4. **Where settings and state persist (and private-mode / `file://` caveat):**
   - Watch stores only two `localStorage` keys (zero secrets): `qairgap.network.settings.v1` and `qairgap.broadcast.dedup.v1`. Watched address, vault state, and active bundle are RAM-only. In private browsing or restricted `file://` contexts, `localStorage` may not persist across reloads (dedup degrades to in-memory for the current tab).
   - Signer stores **nothing** persistently (RAM-only; use `Wipe Seed & Done` or close the tab).
5. **What "session match" actually verifies:** Explains `bundle.b === expectedBaseB64` (same-tab only; no warning on a fresh tab or second device).
6. **Custom RPC rules:** Must be `https://` (or loopback `http://127.0.0.1` / `localhost`) with CORS headers allowing the Watch origin.
7. **Large-payload fallback (`file-required`):** Bundles > 950 wire bytes or `inputSize > 300` display `transport: file (too big for QR)` — transfer via `.json` file instead of QR.
8. **Other Signer tabs & seed ergonomics:** Mention `Create Seed` (dice entropy) and `Check Seed` (offline randomness/watchlist audit) bottom tabs, 11×5 paper seed grouping, and auto-mask on tab switch.
9. **Current device/E2E test status (`TESTING.md`):** Note that mainnet E2E is still pending and photographing a laptop screen QR can hit moiré (prefer `Live Camera Scanner` or `.json` file transfer when scanning off a monitor).

---

### Nits

- **n1 (`docs/HOWTO.md:88-90`):** Internal dev phrasing (`the OPPO lifeline`, `the C3 review fixed a bug where it wrote the QR image with a .json extension`) can be tightened for end-user readers (just state `"Download File saves real JSON text; Save QR image saves a PNG."`).
- **n2 (`docs/HOWTO.md:113` vs `src/watch/BroadcastPanel.tsx:813`):** `Send Slot N Now` actually renders the **tick number** (`Send Slot 45,123,240 Now`), not slot index `2`/`3`.
- **n3 (`README.md:42` vs `src/watch/BroadcastPanel.tsx:403`):** Quick start quotes `` `Confirmed!` `` whereas the status line renders `Confirmed on-chain!`.
- **n4 (`src/watch/WatchApp.tsx:529`):** When a 60-char uppercase address fails the K12 checksum, the inline error still reads `"Must be exactly 60 uppercase A–Z characters."` (even though `isValidQubicAddress` properly rejects bad checksums). Also `docs/HOWTO.md:148` paraphrases `"Variant expired"` vs actual `"Variant at tick X expired: ..."` / `"All remaining variants expired — rebuild with a fresh tick."`.
- **n5 (`git status` / `.github/workflows/pages.yml` vs `index.html`):** `.github/workflows/pages.yml` is currently untracked locally while Pages is served from committed root `index.html` (`84a553d`). Whenever Watch is rebuilt for a release, remember to update `index.html` (or commit and switch to the Actions workflow) so Pages never drifts from the release asset.

---

## A3 Gate & Release Verification Log

| Gate / Check | Result | Evidence |
|---|---|---|
| `npx tsc --noEmit` | **PASS** | 0 errors |
| `npx vitest run` | **PASS** | 11/11 test files, 145/145 tests passed (`20.17s`), incl. `build-isolation.test.ts` |
| `npm run build` | **PASS** | Both `QAirgap_Signer.html` and `QAirgap_Watch.html` built & passed all §13.1 assertions |
| `package.json` version vs tag/release | **PASS** | `"0.1.0"` matches git tag `v0.1.0` and GitHub Release `v0.1.0` (`QAirgap v0.1.0 — Commit 3`, non-draft) |
| Live GitHub Pages URL | **PASS** | `https://zuqka73.github.io/qairgap/` → HTTP 200, sha256 `04bbe5a67825ad32437f7af3023e4c671dff60c980e293c14d6720285e5e878b` (matches `index.html` and Release `QAirgap_Watch.html`) |
| Release `v0.1.0` assets | **PASS (sizes/hashes)** | `QAirgap_Watch.html` (798,653 B, `04bbe5a6…`), `QAirgap_Signer.html` (779,342 B, `ead6f758…`), `SHA256SUMS.txt` (181 B, `6ae03627…`) — all live |
| Byte-stability on rebuild from `v0.1.0` | **FAIL (M5)** | Rebuilt Watch `959cbaf2…` (799,897 B) & Signer `cff03b88…` (780,586 B); **JS 100% byte-identical**, inline Tailwind CSS line 80 +1,244 B |
| `SHA256SUMS.txt` usability | **FAIL (m1)** | Entries prefixed with `dist/` (`dist/QAirgap_Signer.html`, `dist/QAirgap_Watch.html`), breaks `sha256sum -c` on downloaded assets |

---

## Checked and CLEAN

Every claim below was directly verified against the shipped source and live endpoints with no discrepancy:

1. **≥ 1 Qu free check-in readiness (`checkinReady`):** `src/net/rpc-helpers.ts:47-49` (`balanceQu >= 1n`), UI pill (`src/watch/WatchApp.tsx:548-550`: `"✓ Free check-in ready (≥ 1 Qu)"` / `"Needs ≥ 1 Qu for free check-in"`), and hard-block on build (`src/watch/WatchApp.tsx:320-324`).
2. **Mainnet 3-slot safety net offsets `+120/+240/+360`:** `src/core/constants.ts:27` (`MAINNET_PROFILE.safetyNetOffsets = [120, 240, 360]`), `maxRecommendedLeadTicks = 420`, `archiverLagWarnTicks = 60`.
3. **Only ONE slot broadcast at a time (BLOCKER-1):** `src/watch/BroadcastPanel.tsx:318-355` (`onSendClick` selects earliest `ready` unattempted variant only; `activeTxIdRef` tracks a single active slot; `inFlightRef` mutex guards poll loop).
4. **Archive-gated failover + balance-proof summary (BLOCKER-2 / MAJOR-1):** `src/watch/BroadcastPanel.tsx:297-315,421-482,780-824` snapshots `beforeBal` prior to paid broadcast, gates failover on `archiverTick >= active.tick`, passes `beforeBal`/`afterBal` into `evaluateFailoverSafety` (`src/core/tick-lead.ts:155-245`), auto-rebroadcasts 0-Qu self-transfers, and pauses paid transfers for explicit `Send Slot <tick> Now` confirmation showing `balanceProofSummary`.
5. **24h dedup memory (`dedup-store.ts`):** `src/net/dedup-store.ts:77-97` enforces `24 * 60 * 60 * 1000` TTL on `markBroadcastAttempt`, `wasBroadcast`, and `getBroadcastRecord`, backed by `localStorage` key `qairgap.broadcast.dedup.v1` with in-memory fallback.
6. **Demo bundles can never broadcast, verified at parse time (BLOCKER-4):** `demo` flag is bound into the K12 checksum preimage (`src/core/k12.ts:44,64`), verified in `parseAndVerifySignedBundle` (`src/core/bundle-schema.ts:449`), and transitions directly to terminal `demo-complete` state in `src/watch/BroadcastPanel.tsx:183` where `Send to Qubic Network` is never rendered.
7. **Download is real JSON text (BLOCKER-6):** `src/shared-ui/QrDisplay.tsx:64-75` constructs `new Blob([data], { type: 'application/json' })`; QR PNG is a separate `Save QR image` link (`QrDisplay.tsx:78-83`).
8. **K12 checksum validated as you type (MINOR-4):** `isValidQubicAddress` (`src/net/rpc-helpers.ts:10-20`) calls `@qubic-labs/core` `publicKeyFromIdentity`, empirically verified via Node to reject single-character typos (`identity60 checksum mismatch`) and 60-`A` strings.
9. **Self-sent 0-Qu transfers only for QKeep vault load (BLOCKER-5):** `src/watch/WatchApp.tsx:188-199` passes `sourceFilter: addrClean`, `destinationFilter: addrClean`, `inputTypeFilter: QKP1_INPUT_TYPE` (`20811`), and enforces `tx.source === addrClean && tx.destination === addrClean && tx.amountQu === 0n` client-side (also preserves `EXTEND_GRACE` 0x02 and `flags`).
10. **`QAirgapReceiptV1` schema & fields:** `src/watch/BroadcastPanel.tsx:241-270` emits `schema: 'QAirgapReceiptV1'` with `confirmedAt`, `confirmedEpoch`, `network`, and `transactions[0]` containing `tick`, `txId`, `amountQu`, `sourceIdentity`, `destinationIdentity`, `inputType`, `inputSize`, `inputDataHex`, `signatureHex`, `signedTxK12Hex`, `moneyFlew`, `endpointUsed`, `attempts`, `explorerUrl`.
11. **Signer `connect-src 'none'` + zero network modules asserted at build:** `signer.html:6` sets `connect-src 'none'; media-src 'none'; form-action 'none'`; `scripts/build-airgap.mjs:88-95,142-164` hard-asserts zero `src/net/` modules in Rollup graph, CSP directives, and zero forbidden network tells; independently re-verified by `src/__tests__/build-isolation.test.ts`.
12. **Verified exact UI labels:** `Network` (`WatchApp.tsx:409`), `Load My Vault From Blockchain` (`WatchApp.tsx:617`), `Build Unsigned QR` (`WatchApp.tsx:848`), `Scan Signed QR` (`BroadcastPanel.tsx:521`), `Send to Qubic Network` (`BroadcastPanel.tsx:624`), `Auto-Retry Safety Window (Recommended)` (`WatchApp.tsx:824`), `Download Receipt (.json)` (`BroadcastPanel.tsx:697`), `PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)` (`BroadcastPanel.tsx:541`), `DUPLICATE` checkbox (`BroadcastPanel.tsx:583-593`), and `SENSITIVE_KIT_DETECTED` pre-dispatch rejection (`bundle-schema.ts:253,397`).
13. **Version `v0.1.0`, GitHub Release URL, and GitHub Pages URL:** All live, consistent, and serving the verified `04bbe5a6…` / `ead6f758…` artifacts.

---

## Recommended Action Sequence (Doc Fixes First)

1. **Doc PR / commit (immediate):** Fix `M1`, `M2`, `M3`, `M4`, `m1` (doc refs), `m2`–`m12`, and `n1`–`n4` in `docs/HOWTO.md` and `README.md`.
2. **Packaging / reproducibility commit (`REBUILD-RELEASE`):**
   - Pin Tailwind v4 scan scope in `src/styles.css:1` (`@import "tailwindcss" source("../src");`).
   - Run `npm run typecheck && npm test && npm run build` and confirm byte-stability across dirty/clean trees.
   - Copy `dist/QAirgap_Watch.html` → `index.html`.
   - Generate `dist/SHA256SUMS.txt` without `dist/` prefixes: `(cd dist && sha256sum QAirgap_Signer.html QAirgap_Watch.html > SHA256SUMS.txt)`.
   - Replace `v0.1.0` release assets (or cut `v0.1.1`, optionally wiring `SignerApp.tsx:250` to `runPractice()` at the same time).
