# QAirgap How-To — Complete Walkthrough

> Version this doc describes: **v0.1.1** (works the same on any later 0.1.x unless noted).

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
  [v0.1.1 release](https://github.com/zuqka73/qairgap/releases/tag/v0.1.1) and open it.

**Signer (offline app):**
- Download `QAirgap_Signer.html` from the same release onto the machine that will
  sign (laptop, desktop — ideally offline or airplane-mode).
- Double-click it → opens in your browser. That's the whole install. No server,
  no extension, no build step.

**Verify integrity:** download `SHA256SUMS.txt` from the same release, then in the
same folder run `sha256sum -c SHA256SUMS.txt` — both files must report `OK`.
(Builds are reproducible: anyone can clone the tag and `npm run build` to
regenerate byte-identical artifacts.)

> **Phone note:** the Watch app needs a browser camera for QR scanning. On phones,
> open it via the https Pages URL (camera works). Opening a local `file://` copy on
> some phones blocks the camera — use the Pages URL, or the file/paste fallbacks below.

---

## 2. First run (2 minutes)

1. Open Watch. Top-right → **Network** settings.
2. Preset buttons are labeled `mainnet`, `local-testnet`, `custom` (the selected
   one also shows in the top-right badge, e.g. "Qubic Mainnet"). **Custom** accepts
   an HTTPS RPC URL (or loopback `http://127.0.0.1` / `http://localhost`) — there
   is no live validation on save; after clicking **Save network**, confirm the
   header shows a green dot with a live Epoch & Tick. Custom endpoints must send
   CORS headers allowing the Watch origin.
3. Enter your **watched address** (60 chars, uppercase A–Z). The app validates the
   K12 checksum as you type — a format-OK address with a bad checksum says
   "K12 checksum invalid (typo?)". Balance + free-check-in readiness appear once
   valid (Qubic needs ≥ 1 Qu in the wallet before it accepts a free 0-Qu check-in).
4. **Practice Mode** toggle (top header bar): builds a fake demo bundle against the
   public demo seed — walk the entire flow with zero money at risk. Recommended first.

---

## 3. Send Qu (the real flow)

### On Watch (online machine)

1. Step 1 card → mode **Send Qu** → recipient address + amount.
   A live human-readable preview appears. Amounts ≥ 50% of balance open a
   **"Big transfer"** confirmation dialog (**Yes, build it** / **Cancel**).
2. Pick a window:
   - **Auto-Retry Safety Window (Recommended)**: 3 signing slots at +120/+240/+360
     ticks (~2–4 / ~4–8 / ~6–12 min out; on Local Testnet +30/+60/+90). Only ONE is
     broadcast at a time; if the archive proves a slot missed, the next fires
     automatically for **0-Qu self-transfers**, or after your explicit confirmation
     for anything else.
   - **Single Time Slot (~4–8 min)**: one shot at a fixed lead (+240 ticks mainnet,
     +30 local testnet — there is no custom tick input). At broadcast time:
     ≥ 60 ticks remaining = ready; 35–59 = "Target tick very close" warning
     (**Send anyway**); < 35 = expired, rebuild.
3. **Build Unsigned QR** → the app fetches a fresh live tick, builds the unsigned
   bundle, and shows a QR + countdown + **Download .qubic-unsigned.json**
   (saves `qairgap-unsigned.qubic-unsigned.json`) + **Save QR image**.

### On the Signer (offline machine) — exact order

4. Open `QAirgap_Signer.html`. The first thing you see is the **Pre-Flight
   Checklist** — tick all 3 (airplane mode, Wi-Fi/BT off, screen not visible to
   anyone). The rest of the UI stays hidden until all 3 are checked.
5. Load the unsigned bundle **first** (the seed unlock only appears after a bundle
   loads): **Take Photo of QR Code** opens the scanner — camera, or expand
   **Load File Instead (.json) / Paste Text** for the file/paste routes.
6. Review the **plain-English card**: From / To / amount / tick / input type.
   Verify To and amount against the Watch screen — this is your air-gap check.
   (A non-mainnet bundle shows an amber replay warning right here.)
7. **Now** the seed panel appears: enter your 55-letter seed (paper 11×5 grouping
   accepted) → **Sign Transaction** validates/unlocks it.
8. Click the revealed **Sign 3 time slots now** (or **Sign 1 time slot now**) →
   the signed QR appears with **Download File** (saves `QAirgap_signed.json`, or
   `QAirgap_signed_DEMO.json` in practice mode) + **Save QR image**.
9. Finished? Click **Wipe Seed & Done** to clear the seed from memory.

### Getting the signed bundle back to Watch

10. **QR both ways (fastest):** Watch's **Scan Signed QR** → camera scans the
    Signer screen. On a phone this works over the Pages URL. Photographing a
    monitor can hit moiré — prefer the live camera or the file route.
11. **File transfer:** Signer → **Download File** → move `QAirgap_signed.json` to
    the phone (USB / WhatsApp / email) → Watch → **Scan Signed QR** → expand
    **Load File Instead (.json) / Paste Text** → select the file.
12. **Paste:** there is no copy-JSON button — open the downloaded file in a text
    editor, copy its contents, paste into the Watch paste box.

### On Watch — verify, send, track

13. Watch verifies the bundle (SchnorrQ verify + checksums). Warnings you may see:
    - **NETWORK MISMATCH** — a blocking checkbox appears only when signing for one
      network while the app shows the other (mainnet ↔ local-testnet). A custom-RPC
      mismatch shows an informational amber badge without a checkbox. Qubic has no
      chain ID — a mismatched bundle IS broadcastable; check the box only if you
      mean it.
    - **NOT THE BUNDLE BUILT THIS SESSION** — fires only when a *different* bundle
      was built earlier in the same open tab. After a page reload or on another
      device there is no session to compare — always verify From/To/amount yourself.
    - **DUPLICATE** — a variant was broadcast within the last 24h (dedup memory).
      0-Qu re-broadcasts are feeless-idempotent; for paid transfers, check your
      balance or explorer.qubic.org before confirming.
14. **Send to Qubic Network.** Exactly ONE eligibility-checked slot broadcasts.
    Status walks you through: waiting for tick → waiting for archive →
    **Confirmed on-chain!** (explorer link + **Download Receipt (.json)**, a
    `QAirgapReceiptV1` with txId, identities, input data, signature, endpoint,
    attempts).
15. If a slot misses and the archive proves it: **0-Qu self-transfers**
    auto-rebroadcast at the next slot. Everything else (paid transfers, 0-Qu to
    *other* wallets) pauses for your explicit **Send Slot <tick> Now** confirmation
    after showing the balance-proof summary — money never double-flies without you.

---

## 4. QKeep Check-In (vault heartbeat via Watch)

Same flow, different builder:

1. Step 1 card → mode **QKeep Check-In** → **Load My Vault From Blockchain**.
2. Watch reads your vault's latest QKP1 heartbeat anchor **from the public archive**
   (self-sent 0-Qu transfers only — attacker-sent decoys are filtered out) and
   pre-fills nonce / beneficiary commitment / kit check tag. No secrets involved.
3. You can also paste an archived heartbeat JSON, or enter fields manually.
   **Manual entry only exposes nonce, beneficiary commitment, and kit tag** —
   timing windows default to grace 4 / nudge 2 / challenge 2 and the bearer flag
   to 0. Custom windows or passphrase-locked vaults: use **Load My Vault From
   Blockchain** or paste the archived tx JSON instead.
4. Build → sign offline → scan back → Send, exactly like Send Qu.
5. The broadcast is a **0-Qu self-transfer** carrying the QKP1 HEARTBEAT anchor —
   identical on-chain shape to what the QKeep extension sends.

> The QKeep extension itself remains the one-click path. QAirgap's check-in mode is
> for when you want the extension off the equation (fresh device, extension broken,
> or pure air-gap discipline).

---

## 5. Practice Mode (zero-money rehearsal)

Toggle **Practice Mode** in the Watch header bar → builds a demo bundle (fixed
practice tick, demo seed, `demo: true`).

On the Signer, either load the demo unsigned bundle normally, or click
**Try Practice Run — Fake Test Tx** which runs the whole demo end-to-end
automatically (unlocks the demo seed, builds, signs, shows the result).

The demo seed is **public and worthless** — it ships in the open-source repo:

```
qairgapdemopracticemodeonlyxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Grouped 11×5 for paper entry:

```
qairg apdem oprac ticem odeon lyxxx xxxxx xxxxx xxxxx xxxxx xxxxx
```

Never send real Qu to the address it derives. Watch shows
**PRACTICE MODE — FAKE DEMO TRANSACTION (NEVER SENT ON-CHAIN)** and completes the
loop without any RPC write. Demo bundles can never broadcast — the `demo` flag is
bound into the K12 checksum and verified at parse time, not just displayed.

---

## 6. Rules worth knowing before real money

- **Seed isolation:** Qubic has no chain ID — a testnet signature is
  cryptographically valid on mainnet. Never type your mainnet seed into a
  testnet signing flow.
- **Epoch rollover:** Qubic's weekly epoch transition (Wednesdays ~12:00 UTC)
  pauses ticks and resets future-tick queues. Avoid signing time-sensitive
  bundles within ±15 min of it.
- **Bundle expiry:** built bundles die at their target tick. If signing takes too
  long, the countdown hits 0 ("Target tick reached — sign & broadcast now.") and
  you rebuild. Nothing moves on-chain from an expired bundle.
- **Reload mid-flow:** reloading Watch stops tracking. For paid transfers, the
  broadcast attempt is already in the 24h dedup memory — re-scanning shows
  DUPLICATE; check your balance before confirming a re-broadcast.
- **What persists:** Watch stores exactly two localStorage keys (network settings,
  broadcast dedup) — zero secrets. Watched address, vault state, and the active
  bundle are RAM-only. Private browsing may not persist localStorage (dedup
  degrades to in-memory for the tab). The Signer stores nothing — RAM only.
- **Big bundles:** payloads over ~950 wire bytes can't fit a QR — Watch says
  `transport: file` and you move the `.json` file instead.

---

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| Camera won't open on phone | Open Watch via the https Pages URL (not `file://`). Or expand **Load File Instead (.json) / Paste Text** in the scanner. |
| QR scan fails on a photo | Hold steady, fill the frame, good light. Photographing a monitor can moiré — use the live camera or file transfer. |
| "Variant expired" on Send | The target tick passed. Rebuild — builds always use a *fresh* live tick. |
| "Needs ≥ 1 Qu for free check-in" | True: Qubic drops 0-Qu txs from empty wallets. Send ≥ 1 Qu first. |
| Address red after paste | Read the error: wrong length/charset vs "K12 checksum invalid" (typo in one character). |
| Signer seems blank / steps confusing | Complete the 3-checkbox Pre-Flight Checklist first; load the bundle BEFORE the seed panel appears. |
| Wrong network suspicion | Check Watch's top-right network badge; on the Signer, a non-mainnet bundle shows an amber warning in the review card. |
| Custom RPC not connecting | Must be HTTPS (or loopback http://127.0.0.1/localhost) with CORS allowing the Watch origin; check the header dot after Save. |

---

## 8. What touches the network (security summary)

- **Watch:** reads tick/balance/archive and broadcasts over HTTPS (defaults:
  `rpc.qubic.org`, `api.qubic.org`) or loopback HTTP for local testnet. Its CSP
  (`connect-src https: http://127.0.0.1:* http://localhost:*`, `form-action 'none'`)
  permits any HTTPS RPC endpoint — including custom ones — and loopback only for
  plain HTTP. Holds **public addresses only** — no seed, ever.
- **Signer:** `connect-src 'none'` — the build *asserts* zero network modules are
  bundled. Airplane-mode safe. Holds **only your seed**, in memory, until you wipe
  it or close the tab.
- **QR / files:** carry public data + signatures only. The unsigned bundle contains
  the public tx + K12 checksum; the signed bundle adds 64-byte SchnorrQ signatures.
- **Dedup memory:** Watch remembers broadcast attempts for 24h (localStorage) to
  warn on re-broadcasts. No secrets stored.

Checksums for both artifacts: `SHA256SUMS.txt` (release asset — `sha256sum -c` compatible).