/**
 * Pure-JS stand-in for `whatsapp-rust-bridge`, the WebAssembly module Baileys 7 imports. Hermes (the JavaScript engine
 * of React Native on iOS) has no WebAssembly, so Metro resolves the package to this file instead. It implements only
 * what Baileys 7.0.0 imports from the bridge: `hkdf`, `md5`, `expandAppStateKeys` and `LTHashAntiTampering`.
 *
 * Built on `createHmac` and `createHash`, which react-native-quick-crypto provides in the app and node:crypto provides
 * in the equivalence test (`spike/verify-bridge-shim.ts`), so both run this same code.
 */
import { createHash, createHmac } from 'node:crypto'

export interface HkdfInfo {
  salt?: Uint8Array | undefined
  info?: string | undefined
}

const HASH_LEN = 32

/** HKDF with SHA-256 (RFC 5869), synchronous like the bridge's. */
export function hkdf(buffer: Uint8Array, expandedLength: number, info: HkdfInfo): Uint8Array {
  const salt = info.salt && info.salt.length > 0 ? info.salt : new Uint8Array(HASH_LEN)
  const prk = createHmac('sha256', salt).update(buffer).digest()
  const infoBytes = new TextEncoder().encode(info.info ?? '')
  const out = new Uint8Array(expandedLength)
  let previous = new Uint8Array(0)
  let offset = 0
  for (let counter = 1; offset < expandedLength; counter++) {
    const block = new Uint8Array(
      createHmac('sha256', prk)
        .update(previous)
        .update(infoBytes)
        .update(new Uint8Array([counter]))
        .digest(),
    )
    out.set(block.subarray(0, Math.min(block.length, expandedLength - offset)), offset)
    offset += block.length
    previous = block
  }
  return out
}

export function md5(buffer: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('md5').update(buffer).digest())
}

export interface ExpandedAppStateKeys {
  readonly indexKey: Uint8Array
  readonly valueEncryptionKey: Uint8Array
  readonly valueMacKey: Uint8Array
  readonly snapshotMacKey: Uint8Array
  readonly patchMacKey: Uint8Array
}

/** The five app-state keys, as Baileys 6 derived them in JS: 160 bytes of HKDF, cut in five. */
export function expandAppStateKeys(keyData: Uint8Array): ExpandedAppStateKeys {
  const expanded = hkdf(keyData, 160, { info: 'WhatsApp Mutation Keys' })
  return {
    indexKey: expanded.slice(0, 32),
    valueEncryptionKey: expanded.slice(32, 64),
    valueMacKey: expanded.slice(64, 96),
    snapshotMacKey: expanded.slice(96, 128),
    patchMacKey: expanded.slice(128, 160),
  }
}

const LT_HASH_SALT = 'WhatsApp Patch Integrity'
const LT_HASH_LEN = 128

/** Summation hash over 16-bit little-endian words, as Baileys 6 implemented it in JS. */
export class LTHashAntiTampering {
  subtractThenAdd(base: Uint8Array, subtract: Uint8Array[], add: Uint8Array[]): Uint8Array {
    let acc: Uint8Array = new Uint8Array(base)
    for (const item of subtract) acc = this.combine(acc, item, -1)
    for (const item of add) acc = this.combine(acc, item, 1)
    return acc
  }

  private combine(acc: Uint8Array, item: Uint8Array, sign: 1 | -1): Uint8Array {
    const expanded = hkdf(item, LT_HASH_LEN, { info: LT_HASH_SALT })
    const a = new DataView(acc.buffer, acc.byteOffset, acc.byteLength)
    const b = new DataView(expanded.buffer, expanded.byteOffset, expanded.byteLength)
    const out = new Uint8Array(acc.byteLength)
    const o = new DataView(out.buffer)
    for (let i = 0; i < acc.byteLength; i += 2) {
      o.setUint16(i, (a.getUint16(i, true) + sign * b.getUint16(i, true)) & 0xffff, true)
    }
    return out
  }

  free(): void {}
}

export const __wasmSimdActive = false
