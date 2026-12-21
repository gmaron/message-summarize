/** Checks the zlib shim (pako) against node:zlib on random data. Run with: npx tsx spike/verify-zlib-shim.ts */
import { randomBytes } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { createInflate, inflate } from '../shims/zlib'

const data = Buffer.concat([randomBytes(50_000), Buffer.alloc(200_000, 7)])
const packed = deflateSync(data)

inflate(packed, (err, out) => {
  if (err || !out || !Buffer.from(out).equals(data)) throw new Error('inflate differs from node:zlib')
  const chunks: Buffer[] = []
  const stream = createInflate()
  stream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)))
  stream.on('end', () => {
    if (!Buffer.concat(chunks).equals(data)) throw new Error('createInflate differs from node:zlib')
    console.log('OK: zlib shim matches node:zlib')
  })
  for (let i = 0; i < packed.length; i += 4096) stream.write(packed.subarray(i, i + 4096))
  stream.end()
})
