/**
 * QAirgap Watch entry point — mounts the online Watch app (spec §12.3).
 * Unlike the Signer, the Watch bundle DOES contain src/net/ modules and its CSP
 * allows the mainnet/local-testnet RPC endpoints (build-isolation assertions are
 * the inverse of the Signer's — see scripts/build-airgap.mjs).
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles.css'
import { WatchApp } from './WatchApp'

const container = document.getElementById('root')
if (!container) throw new Error('QAirgap Watch: #root container missing from watch.html')
createRoot(container).render(
  <StrictMode>
    <WatchApp />
  </StrictMode>,
)