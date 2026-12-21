/**
 * Checks the pure-JS bridge shim (shims/whatsapp-rust-bridge.ts) against the real WebAssembly bridge, on random inputs.
 * Run with: node --experimental-strip-types spike/verify-bridge-shim.ts
 */
import { randomBytes } from 'node:crypto'
import * as real from 'whatsapp-rust-bridge'
import * as shim from '../shims/whatsapp-rust-bridge.ts'

const eq = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))
let failures = 0
const check = (name: string, ok: boolean) => {
  if (!ok) {
    failures++
    console.error(`FAIL ${name}`)
  }
}

for (let i = 0; i < 200; i++) {
  const data = randomBytes(1 + (i % 97))
  check(`md5 #${i}`, eq(real.md5(data), shim.md5(data)))

  const len = 1 + ((i * 37) % 300)
  const salt = i % 3 === 0 ? undefined : randomBytes(32)
  const info = i % 2 === 0 ? 'WhatsApp Media Keys' : undefined
  check(`hkdf #${i}`, eq(real.hkdf(data, len, { salt, info }), shim.hkdf(data, len, { salt, info })))

  const keyData = randomBytes(32)
  const r = real.expandAppStateKeys(keyData)
  const s = shim.expandAppStateKeys(keyData)
  for (const k of ['indexKey', 'valueEncryptionKey', 'valueMacKey', 'snapshotMacKey', 'patchMacKey'] as const) {
    check(`expandAppStateKeys.${k} #${i}`, eq(r[k], s[k]))
  }

  const base = randomBytes(128)
  const sub = Array.from({ length: i % 4 }, () => randomBytes(112))
  const add = Array.from({ length: (i + 1) % 5 }, () => randomBytes(112))
  const rh = new real.LTHashAntiTampering().subtractThenAdd(base, sub, add)
  const sh = new shim.LTHashAntiTampering().subtractThenAdd(base, sub, add)
  check(`LTHash #${i}`, eq(rh, sh))
}

console.log(failures === 0 ? 'OK: shim matches the WebAssembly bridge on 200 random cases' : `${failures} failures`)
process.exit(failures === 0 ? 0 : 1)
