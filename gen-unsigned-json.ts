// Emit the unsigned demo bundle as a .json file for the "Load File Instead" test path.
import { writeFileSync } from 'node:fs'
import { buildDemoUnsignedBundle, DEMO_LIVE_TICK } from './src/core/practice-demo'

const b = await buildDemoUnsignedBundle({
  targetTicks: [DEMO_LIVE_TICK + 120, DEMO_LIVE_TICK + 240, DEMO_LIVE_TICK + 360],
})
writeFileSync('dist/unsigned-demo-bundle.json', b.json)
console.log('json bytes:', b.byteLength, '| transport:', b.transport, '| ts:', b.bundle.ts.join(','))