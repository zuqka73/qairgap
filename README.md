# QAirgap

Air-gapped Qubic transaction signing. Two single-file HTML apps talk to each
through QR codes — the private key never touches an online machine.

```
┌─────────────────┐   unsigned bundle QR / .qubic-unsigned.json   ┌──────────────────┐
│  QAirgap_Watch  │ ────────────────────────────────────────────► │  QAirgap_Signer  │
│  (online app)   │                                                │  (offline app)   │
│  builds txs,    │ ◄──────────────────────────────────────────── │  signs with seed, │
│  broadcasts,    │   signed bundle QR (photo / file / paste)     │  zero network     │
│  tracks confirm │                                                │  (CSP 'none')    │
└─────────────────┘                                                └──────────────────┘
```

## Files

| File | Role | Network |
|---|---|---|
| `dist/QAirgap_Watch.html` | Online companion: build unsigned bundles (Send Qu / QKeep Check-In), scan + verify signed bundles, broadcast, archive-gated tracking | HTTPS RPC + loopback testnet (CSP `connect-src https:` + `form-action 'none'`, spec §10.2) |
| `dist/QAirgap_Signer.html` | Offline signer: unlock seed, review txs in plain English, SchnorrQ-sign, emit signed QR | **none** — `connect-src 'none'`, airplane-mode safe |
| `dist/SHA256SUMS.txt` | Checksums for both artifacts | — |

**Online Watch (default):** https://zuqka73.github.io/qairgap/ — read-only HTTPS,
zero secrets ever enter the Watch app (public addresses only).
Downloadable single-file HTMLs are attached to GitHub Releases for self-hosting.

## Quick start

1. Open the Watch app (Pages URL, or open `QAirgap_Watch.html` locally).
2. Enter the watched 60-char address → balance + check-in readiness appear.
3. **Send Qu**: recipient + amount (live human-readable preview, ≥50% confirmation).
   **QKeep Check-In**: "Load My Vault From Blockchain" reads your vault's latest
   QKP1 heartbeat straight from the archive — no secrets needed.
4. Pick a window (Auto-Retry Safety Window recommended) → **Build Unsigned QR**
   → fresh tick → QR + countdown + `.qubic-unsigned.json` download.
5. On the **air-gapped machine**, open `QAirgap_Signer.html`: complete the 3-box
   **Pre-Flight Checklist**, load the unsigned bundle (photo / file / paste),
   review the plain-English card, THEN unlock the seed and sign
   (**Sign Transaction** → **Sign N time slots now**).
6. Back on Watch: **Scan Signed QR** → verify → **Send to Qubic Network** →
   live polling → `Confirmed on-chain!` with explorer link + receipt download.

Full walkthrough: **[docs/HOWTO.md](docs/HOWTO.md)**.

**Practice Mode** (Watch top bar) builds fake demo transactions at tick
86,000,000 — test the whole flow without touching mainnet.

## Security model

- **Signer**: single file, CSP `connect-src 'none'` + `media-src 'none'`, zero
  `src/net/` modules (build-time assertion), zero network tells. Works in
  airplane mode from `file://` or any local copy.
- **Watch**: zero secrets by design — public addresses, RPC endpoints, and
  localStorage only (network preset + broadcast dedup). CSP: `connect-src https:`
  (any HTTPS RPC endpoint, including custom) + loopback `http://127.0.0.1:*` /
  `http://localhost:*` only for plain HTTP, `form-action 'none'` (spec §10.2).
- **Bundle integrity**: K12 checksums on every bundle; sensitive recovery-kit
  JSON is hard-rejected before parsing (`SENSITIVE_KIT_DETECTED`).
- **Failover**: archive-gated P0-1 double-spend lock — 0-Qu heartbeats auto
  re-broadcast on the next safety-net variant (feeless, idempotent, probe-
  validated on mainnet Dec 25/26); paid transfers require manual confirmation.

## Development

```bash
npm install
npm run typecheck        # tsc --noEmit, strict
npm test                 # vitest, 11 suites
npm run build            # emits BOTH single-file HTMLs + §13.1 assertions
(cd dist && sha256sum QAirgap_Signer.html QAirgap_Watch.html > SHA256SUMS.txt)
```

Spec: `QAirgap_SPEC_V2.md` (82 KB, committed). Test documentation: `TESTING.md`.

## Mainnet probe validation (Dec 25/26, 2026)

Tick-lead safety net validated live: `+120/+240/+360/+480` all **INCLUDED at
the exact target tick** (`moneyFlew=true`, zero drift). Halt-era probes dropped
during the 7h chain stall → feeless idempotent re-broadcast is mandatory, not
optional. Constants: `maxRecommendedLeadTicks=420`, safety-net offsets
`[120,240,360]`, `archiverLagWarnTicks=60`.