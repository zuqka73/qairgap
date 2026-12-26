/**
 * QAirgap Signer entry point — mounts the offline Signer app (spec §12.2).
 * Bundle must stay 100% offline: CSP connect-src 'none', zero src/net/ modules (§13.1).
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles.css'
import { SignerApp } from './SignerApp'

const container = document.getElementById('root')
if (!container) throw new Error('QAirgap Signer: #root container missing from signer.html')
createRoot(container).render(
  <StrictMode>
    <SignerApp />
  </StrictMode>,
)