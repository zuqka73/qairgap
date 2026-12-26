# QAirgap How-To — Complete Walkthrough

> Version this doc describes: **v0.1.0** (Commit 3 — Watch app + broadcast pipeline).
> Works the same on any later 0.1.x unless noted.

QAirgap = air-gapped Qubic signing in two single-file HTML apps:

- **Watch** (online) — builds transactions, broadcasts, tracks confirmation. Touches
  the network. Never holds your seed.
- **Signer** (offline) — unlocks your seed, signs, emits the signed bundle. Zero
  network access (`connect-src 'none'`, airplane-mode safe). Never holds anything
  but your seed.

They talk **only through QR codes** (or JSON files). Your private key never touches
an online machine.

---

## 1. Get the apps

**Watch (online app):**
- Easiest: open **https://zuqka73.github.io/qairgap/** in any browser (phone or PC).
- Self-host: download `QAirgap_Watch.html` from the
  [v0.1.0 release](https://github.com/zuqka73/qairgap/releases/tag/v0.1.0) and open it.

**Signer (offline app):**
- Download `QAirgap_Signer.html` from the same release onto the machine that will
  sign (laptop, desktop — ideally offline or airplane-mode).
- Double-click it → opens in your browser. That's the whole install. No server,
  no extension, no build step.
- Verify integrity if you care: `dist/SHA256SUMS.txt` ships the sha256 of both files.

> **Phone note:** the Watch app needs a browser camera for QR scanning. On phones,
> open it via the https Pages URL (camera works). Opening a local `file://` copy on
> some phones blocks the camera — use the Pages URL, or the file/paste fallbacks below.

---

## 2. First run (2 minutes)

1. Open Watch. Top-right → **Network** settings.
2. Preset: **Qubic Mainnet** (default) or **Local Testnet** for practice against
   a local node. Custom RPC URL allowed — the app validates it live.
3. Enter your **watched address** (60 chars, uppercase A–Z). The app validates the
   K12 checksum as you type and shows balance + free-check-in readiness
   (Qubic needs ≥ 1 Qu in the wallet before it accepts a free 0-Qu check-in).
4. **Practice Mode** toggle (step 1 card): builds a fake demo bundle against the
   demo seed — walk the entire flow with zero money at risk. Recommended first.

---

## 3. Send Qu (the real flow)

### On Watch (online machine)

1. Step 1 card → mode **Send Qu** → recipient address + amount.
   A live human-readable preview appears; amounts ≥ 50% of balance need an
   explicit confirmation checkbox.
2. Pick a safety window:
   - **Auto-Retry Safety Window** (recommended): 3 signing slots at +120/+240/+360
     ticks. Only ONE is broadcast at a time; if the archive proves a slot missed,
     the next one fires automatically (0-Qu) or after your confirmation (paid).
   - Single-target: one shot at the tick you pick (≥ 60 ticks out recommended).
3. **Build Unsigned QR** → the app fetches a fresh live tick, builds the unsigned
   bundle, and shows a QR + countdown + a **Download .json** button
   (`yourbundle.qubic-unsigned.json`).

### On the Signer (offline machine)

4. Open `QAirgap_Signer.html`, **unlock your seed** (it never leaves this page).
5. Load the unsigned bundle — three ways, use whichever works:
   - **Scan QR** (camera) — point at the Watch screen;
   - **Load File** — the downloaded `.qubic-unsigned.json`;
   - **Paste** — paste the bundle JSON text.
6. Review the **plain-English card**: From / To / amount / tick / input type.
   Verify To and amount against the Watch screen — this is your air-gap check.
7. **Sign** → the Signer shows the signed QR + a **Download .json** button
   (`yourbundle.qubic-signed.json`).

### Getting the signed bundle back to Watch

8. **QR both ways (fastest):** Watch's Scan Signed QR → camera scans the Signer
   screen. On a phone this works over the Pages URL.
9. **File transfer (the OPPO lifeline):** Signer → Download .json → move the file
   to the phone (USB / WhatsApp / email) → Watch → Scan Signed QR → **Load File**.
   (The download is real JSON text — the C3 review fixed a bug where it wrote the
   QR *image* with a .json extension.)
10. **Paste:** copy the signed JSON from the Signer, paste into Watch's paste box.

### On Watch — verify, send, track

11. Watch verifies the signature bundle (SchnorrQ verify, session match, network
    match). Warnings you may see, all with explicit checkboxes:
    - **NETWORK MISMATCH** — bundle was built for testnet/mainnet, app is on the
      other one. Qubic has no chain ID, so a mismatched bundle is *broadcastable*;
      check the box only if you mean it.
    - **NOT THE BUNDLE BUILT THIS SESSION** — you scanned a bundle built earlier;
      verify From/To/amount shown, then check the box.
    - **DUPLICATE** — a variant was broadcast before (24h dedup memory); re-broadcast
      is feeless-idempotent for 0-Qu, so confirm you intend it.
12. **Send to Qubic Network.** Exactly ONE eligibility-checked slot broadcasts
    (never all three). Status line walks you through: waiting for tick → waiting
    for archive → confirmed.
13. **Confirmed** → explorer link + **Download Receipt (.json)**
    (`QAirgapReceiptV1`: txId, identities, input data, signature, endpoint, attempts).
14. If a slot misses and the archive proves it: 0-Qu bundles auto-rebroadcast at the
    next slot; paid transfers pause for your explicit **Send Slot N Now** confirmation
    after showing the balance-proof summary (money never double-flies without you).

---

## 4. QKeep Check-In (vault heartbeat via Watch)

Same flow, different builder:

1. Step 1 card → mode **QKeep Check-In** → **Load My Vault From Blockchain**.
2. Watch reads your vault's latest QKP1 heartbeat anchor **from the public archive**
   (self-sent 0-Qu transfers only — attacker-sent decoys are filtered out) and
   pre-fills nonce / grace / nudge / challenge / beneficiary commitment.
   No secrets involved. You can also paste an archived heartbeat JSON or type
   fields manually.
3. Build → sign offline → scan back → Send, exactly like Send Qu.
4. The broadcast is a **0-Qu self-transfer** carrying the QKP1 HEARTBEAT anchor —
   identical on-chain shape to what the QKeep extension sends.

> The QKeep extension itself remains the one-click path. QAirgap's check-in mode is
> for when you want the extension off the equation (fresh device, extension broken,
> or pure air-gap discipline).

---

## 5. Practice Mode (zero-money rehearsal)

Toggle **Practice Mode** in step 1 → builds a demo bundle (fixed practice tick,
demo seed, `demo: true`). Scan it back through the Signer with the demo seed →
Watch shows **PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)** and
completes the loop without any RPC write. Demo bundles can never broadcast —
the flag is verified at parse time, not just displayed.

---

## 6. Troubleshooting

| Symptom | Fix |
|---|---|
| Camera won't open on phone | Open Watch via the https Pages URL (not `file://`). Or use Load File / Paste. |
| QR scan fails on a photo | Hold steady, fill the frame, good light. Or paste the JSON — always works. |
| "Variant expired" on Send | The target tick passed. Rebuild — the app always builds against a *fresh* live tick. |
| "Needs ≥ 1 Qu for free check-in" | True: Qubic drops 0-Qu txs from empty wallets. Send ≥ 1 Qu first. |
| Bundle countdown stuck / red | You built too close to the target tick. Rebuild with the Auto-Retry window. |
| Signer sees nothing / blank | It's one self-contained HTML file — re-download from the release, check sha256. |
| Wrong network sent | Check the NETWORK badge on both screens before signing; mismatch shows a required checkbox. |

---

## 7. What touches the network (security summary)

- **Watch:** reads tick/balance/archive over HTTPS (`rpc.qubic.org`,
  `api.qubic.org`; loopback for testnet), broadcasts the signed bundle. CSP allows
  those only. Holds **public addresses only** — no seed, ever.
- **Signer:** `connect-src 'none'` — the build *asserts* zero network modules are
  bundled. Airplane-mode safe. Holds **only your seed**, in memory, until you close it.
- **QR / files:** carry public data + signatures only. The unsigned bundle contains
  the public tx + K12 checksum; the signed bundle adds 64-byte SchnorrQ signatures.
- **Dedup memory:** Watch remembers broadcast attempts for 24h (localStorage) to
  warn on re-broadcasts. No secrets stored.

Checksums for both artifacts: `dist/SHA256SUMS.txt` (shipped with the release).