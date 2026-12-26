// Generate the unsigned demo bundle QR PNG for the Commit 2 mobile device test.
import QRCode from 'qrcode'
import { writeFileSync } from 'node:fs'
import { buildDemoUnsignedBundle, DEMO_LIVE_TICK, groupSeed55, DEMO_SEED } from './src/core/practice-demo'

const bundle = await buildDemoUnsignedBundle({
  targetTicks: [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360],
})
console.log('json bytes:', bundle.byteLength, '| transport:', bundle.transport, '| ts:', bundle.bundle.ts.join(','))
await QRCode.toFile('/home/zuqka/qairgap/dist/unsigned-demo-bundle-qr.png', bundle.json, {
  width: 640,
  margin: 4,
  errorCorrectionLevel: 'M',
})
console.log('QR written: dist/unsigned-demo-bundle-qr.png')
console.log('DEMO_SEED grouped:', groupSeed55(DEMO_SEED))