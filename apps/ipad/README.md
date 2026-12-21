# iPad spike

An Expo app that runs message-summarize on an iPad: it connects to WhatsApp when opened, reads what arrived, summarizes it with the Claude API and sends the digest to the account's own chat. This is a spike: it lives on its own branch, outside the product's scope, until it is evaluated (decision 25 in `docs/decisiones.md`).

## What works now

- **The repo's core runs in the app as is.** `metro.config.js` adds `../../src` to the bundle and resolves its `./x.js` imports to `x.ts`. `spike/fixture-digest.ts` renders a made-up digest with `composeDigest` and the Spanish renderer, the same code the daemon uses.
- **Baileys 7 bundles for Hermes.** Node built-ins map to React Native polyfills or to `shims/`. Baileys' `whatsapp-rust-bridge` is WebAssembly, which Hermes lacks; `shims/whatsapp-rust-bridge.ts` is a pure-JS port of the four functions Baileys imports from it.
- **The shims match the originals.** `npm run verify:shims` compares the bridge port with the real WebAssembly module (200 random cases) and the zlib shim with `node:zlib`.

## What is not tested yet

Nothing has run on a device. The bundle compiles to Hermes bytecode, but the native modules (quick-crypto, SQLite, Keychain) only run in a development build on an iPad or simulator. Connecting to WhatsApp needs a test number, never a personal one.

## Commands

```bash
npm install
```

```bash
npm run verify:shims
```

```bash
npm run bundle:ios
```

Builds for the iPad go through EAS Build and TestFlight; they need an Apple Developer account and an Expo account.
