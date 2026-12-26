/**
 * QAirgap single-file bundler (spec §13.1) — adapts qkeep-extension/scripts/build-heir-tool.mjs.
 * Emits dist/QAirgap_Signer.html (Commit 2) and dist/QAirgap_Watch.html (Commit 3) with hard
 * build assertions:
 *  1. zero <script src> / <link stylesheet>; exactly 1 </script>; <link rel="icon" href="data:,"> present
 *  2. CSP meta containing connect-src 'none' AND media-src 'none'
 *  3. (Signer) rollup module graph contains zero paths matching /src\/net\//
 *  4. zero occurrences of network tells: rpc.qubic.org, api.qubic.org, broadcast-transaction,
 *     getTransactionsForIdentity, XMLHttpRequest, WebSocket, sendBeacon, window.open, href="http
 *
 * Usage: node scripts/build-airgap.mjs signer|watch
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

// Pin production build regardless of caller env: NODE_ENV=test makes vite emit the react-dom
// DEV bundle, whose dev-mode string literals contain `<link rel="stylesheet"` and trip the
// §13.1 self-containment assertions (observed: 677KB dev vs 452KB prod entry chunk).
process.env.NODE_ENV = 'production'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

const TARGETS = {
  signer: { input: 'signer.html', out: 'dist/QAirgap_Signer.html', isSigner: true },
  watch: { input: 'watch.html', out: 'dist/QAirgap_Watch.html', isSigner: false },
}

const targetKey = process.argv[2] ?? 'signer'
const target = TARGETS[targetKey]
if (!target) {
  console.error(`unknown target "${targetKey}" (expected signer|watch)`)
  process.exit(2)
}
const outputPath = resolve(repoRoot, target.out)

async function buildSingleFile() {
  const result = await build({
    configFile: false,
    root: repoRoot,
    base: './',
    logLevel: 'warn',
    resolve: { alias: { '@': resolve(repoRoot, 'src') } },
    plugins: [react(), tailwindcss()],
    build: {
      write: false,
      minify: true,
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      rollupOptions: {
        input: resolve(repoRoot, target.input),
        output: { inlineDynamicImports: true, format: 'es' },
      },
    },
  })

  const bundleOutputs = Array.isArray(result)
    ? result.flatMap((r) => ('output' in r ? r.output : []))
    : 'output' in result
      ? result.output
      : []

  const htmlAsset = bundleOutputs.find(
    (item) => item.type === 'asset' && item.fileName.endsWith(target.input),
  )
  if (!htmlAsset || htmlAsset.type !== 'asset') {
    throw new Error(`Failed to locate ${target.input} asset in standalone Vite build output`)
  }

  const cssChunks = bundleOutputs
    .filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map((item) => (typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8')))

  const jsChunks = bundleOutputs.filter((item) => item.type === 'chunk' && item.isEntry)
  if (jsChunks.length !== 1 || jsChunks[0].type !== 'chunk') {
    throw new Error(`Expected exactly 1 entry JS chunk for ${target.input}, got ${jsChunks.length}`)
  }
  const entryChunk = jsChunks[0]

  // §13.1 assertion 3: module graph — Signer must contain ZERO src/net/ modules;
  // Watch must contain AT LEAST ONE (its whole purpose is online RPC).
  // NIT-1: match both forward and back slashes (Windows rollup module paths).
  const modulePaths = Object.keys(entryChunk.modules ?? {})
  const netModules = modulePaths.filter((p) => /src[\\/]net[\\/]/.test(p))
  if (target.isSigner) {
    if (netModules.length > 0) {
      throw new Error(`§13.1 assertion 3 failed: Signer bundle contains src/net/ modules: ${netModules.join(', ')}`)
    }
  } else if (netModules.length === 0) {
    throw new Error('§13.1 assertion 3 (watch) failed: Watch bundle contains no src/net/ modules')
  }

  let html =
    typeof htmlAsset.source === 'string' ? htmlAsset.source : Buffer.from(htmlAsset.source).toString('utf8')

  const safeCss = cssChunks.join('\n').replace(/<\/style/gi, '<\\/style')
  const safeJs = entryChunk.code.replace(/<\/script/gi, '<\\/script')

  // Remove external stylesheet <link> tags and inject inline <style>
  html = html.replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>\s*/gi, () => '')
  if (safeCss.length > 0) {
    html = html.replace(/<\/head>/i, () => `  <style>\n${safeCss}\n  </style>\n  </head>`)
  }

  // Replace external entry <script type="module" src> with inline module script
  const scriptTagRegex = /<script\b[^>]*type=["']module["'][^>]*src=["'][^"']+["'][^>]*><\/script>/i
  if (!scriptTagRegex.test(html)) {
    throw new Error(`Expected <script type="module" src="..."> tag in generated ${target.input}`)
  }
  html = html.replace(scriptTagRegex, () => `<script type="module">\n${safeJs}\n</script>`)

  // Strip modulepreload hints
  html = html.replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>\s*/gi, () => '')

  // ---- §13.1 self-containment assertions ----
  if (/<script\b[^>]*\bsrc=/i.test(html)) {
    throw new Error('§13.1 assertion 1 failed: external <script src="..."> remains in HTML')
  }
  if (/<link\b[^>]*rel=["']stylesheet["']/i.test(html)) {
    throw new Error('§13.1 assertion 1 failed: external stylesheet <link> remains in HTML')
  }
  const closingScriptMatches = html.match(/<\/script>/gi) ?? []
  if (closingScriptMatches.length !== 1) {
    throw new Error(`§13.1 assertion 1 failed: expected exactly 1 </script> tag, found ${closingScriptMatches.length}`)
  }
  if (!/<link\b[^>]*rel=["']icon["'][^>]*href=["']data:,["']/i.test(html)) {
    throw new Error('§13.1 assertion 1 failed: <link rel="icon" href="data:,"> missing')
  }
  // §13.1 assertion 2: CSP meta — Signer: connect-src 'none'; Watch: connect-src
  // must allow HTTPS RPC endpoints + loopback (spec §10.2 option A) + form-action
  // 'none'. Both: media-src 'none'.
  // NOTE: content value contains single quotes ('none') — capture up to the closing DOUBLE quote only.
  const cspMatch = html.match(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]+)"/i)
  if (!cspMatch) throw new Error('§13.1 assertion 2 failed: CSP meta tag missing')
  const csp = cspMatch[1]
  if (target.isSigner) {
    if (!csp.includes("connect-src 'none'")) throw new Error("§13.1 assertion 2 failed: CSP missing connect-src 'none'")
  } else if (!csp.includes('connect-src https:')) {
    throw new Error('§13.1 assertion 2 (watch) failed: CSP connect-src missing https: scheme source')
  }
  if (!csp.includes("media-src 'none'")) throw new Error("§13.1 assertion 2 failed: CSP missing media-src 'none'")
  if (!csp.includes("form-action 'none'")) throw new Error("§13.1 assertion 2 failed: CSP missing form-action 'none'")
  // §13.1 assertion 4 (Signer): zero network tells. (Watch deliberately contains them.)
  if (target.isSigner) {
    const FORBIDDEN = [
      'rpc.qubic.org',
      'api.qubic.org',
      'broadcast-transaction',
      'getTransactionsForIdentity',
      'XMLHttpRequest',
      'WebSocket',
      'sendBeacon',
      'window.open',
      'href="http',
    ]
    for (const needle of FORBIDDEN) {
      if (html.includes(needle)) {
        throw new Error(`§13.1 assertion 4 failed: bundle contains forbidden string "${needle}"`)
      }
    }
  } else if (!html.includes('rpc.qubic.org')) {
    throw new Error('§13.1 assertion 4 (watch) failed: bundle missing rpc.qubic.org')
  }

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, html, 'utf8')

  const rawBytes = Buffer.byteLength(html, 'utf8')
  const gzBytes = gzipSync(Buffer.from(html, 'utf8')).byteLength
  console.log(
    `${target.out}  ${(rawBytes / 1024).toFixed(2)} kB │ gzip: ${(gzBytes / 1024).toFixed(2)} kB (single-file standalone, all §13.1 assertions passed)`,
  )
}

await buildSingleFile()