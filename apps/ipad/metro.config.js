// Metro for the iPad spike. Two jobs:
// 1. Bundle the repo's core (../../src) as is: it imports `./x.js` and the file is `x.ts`.
// 2. Give Baileys what it expects from Node: built-ins become React Native polyfills or shims (shims/), and the
//    WebAssembly bridge, which Hermes cannot run, becomes a pure-JS port checked by spike/verify-bridge-shim.ts.
const path = require('node:path')
const fs = require('node:fs')
const { getDefaultConfig } = require('expo/metro-config')

const repoSrc = path.resolve(__dirname, '../../src')
const shim = (name) => path.resolve(__dirname, 'shims', name)

const config = getDefaultConfig(__dirname)
config.watchFolders = [repoSrc]

const aliases = {
  assert: 'assert',
  buffer: '@craftzdog/react-native-buffer',
  crypto: 'react-native-quick-crypto',
  events: 'events',
  path: 'path-browserify',
  process: 'process',
  stream: 'readable-stream',
  util: 'util',
}
const files = {
  'whatsapp-rust-bridge': shim('whatsapp-rust-bridge.ts'),
  ws: shim('ws.ts'),
  zlib: shim('zlib.ts'),
  url: shim('url.ts'),
  'stream/promises': shim('stream-promises.ts'),
  async_hooks: shim('unsupported.ts'),
  child_process: shim('unsupported.ts'),
  fs: shim('unsupported.ts'),
  'fs/promises': shim('unsupported.ts'),
  https: shim('unsupported.ts'),
  os: shim('unsupported.ts'),
  http: shim('unsupported.ts'),
  worker_threads: shim('unsupported.ts'),
  // Optional media helpers Baileys loads on demand (thumbnails, link previews, audio waveforms): not used.
  'audio-decode': shim('unsupported.ts'),
  jimp: shim('unsupported.ts'),
  'link-preview-js': shim('unsupported.ts'),
  'music-metadata': shim('unsupported.ts'),
  sharp: shim('unsupported.ts'),
}

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const name = moduleName.startsWith('node:') ? moduleName.slice(5) : moduleName
  if (files[name]) return { type: 'sourceFile', filePath: files[name] }
  if (aliases[name]) return context.resolveRequest(context, aliases[name], platform)
  if (name.startsWith('.') && name.endsWith('.js')) {
    const ts = path.resolve(path.dirname(context.originModulePath), `${name.slice(0, -3)}.ts`)
    if (ts.startsWith(repoSrc) && fs.existsSync(ts)) return { type: 'sourceFile', filePath: ts }
  }
  return context.resolveRequest(context, name, platform)
}

module.exports = config
