/**
 * Day 3 of the spike: proves that Baileys loads under Hermes and that its key derivations run with the shims.
 * It does not connect: connecting needs the test number and comes later.
 */
import makeWASocket, { Curve, hkdf, md5 } from 'baileys'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'

export function probeBaileys(): string[] {
  const seed = new Uint8Array(32).map((_, i) => i)
  const keys = Curve.generateKeyPair()
  return [
    `makeWASocket: ${typeof makeWASocket}`,
    `Curve25519: clave pública de ${keys.public.length} bytes`,
    `HKDF: ${Buffer.from(hkdf(seed, 16, { info: 'probe' })).toString('hex')}`,
    `MD5: ${Buffer.from(md5(seed)).toString('hex')}`,
    `App state: indexKey de ${expandAppStateKeys(seed).indexKey.length} bytes`,
  ]
}
