# iPad spike

An Expo app that runs message-summarize on an iPad: it connects to WhatsApp when opened, reads what arrived, summarizes it with the Claude API and sends the digest to the account's own chat. This is a spike: it lives on its own branch, outside the product's scope, until it is evaluated (decision 25 in `docs/decisiones.md`).

## What works now

- **The repo's core runs in the app as is.** `metro.config.js` adds `../../src` to the bundle and resolves its `./x.js` imports to `x.ts`. `spike/fixture-digest.ts` renders a made-up digest with `composeDigest` and the Spanish renderer, the same code the daemon uses.
- **Baileys 7 bundles for Hermes.** Node built-ins map to React Native polyfills or to `shims/`. Baileys' `whatsapp-rust-bridge` is WebAssembly, which Hermes lacks; `shims/whatsapp-rust-bridge.ts` is a pure-JS port of the four functions Baileys imports from it.
- **The shims match the originals.** `npm run verify:shims` compares the bridge port with the real WebAssembly module (200 random cases) and the zlib shim with `node:zlib`.

- **Linking a test number and syncing on open** (`spike/whatsapp-session.ts`). The screen shows the linking QR; "Sincronizar" connects, pulls the whole offline queue with the core's batch puller and says when WhatsApp delivered everything. Going to the background disconnects. It sends nothing: same socket options as the daemon, no presence, no read receipts.
- **The offline-queue test** (`spike/queue-check.ts`). Send numbered messages ("1", "2", ... "300") from another phone to the test number while the app is closed; on "Sincronizar" the screen says how many arrived and which numbers are missing.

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

## TestFlight build

Builds run on EAS Build (Expo's macOS machines), so no Mac is needed. The first one must run from a computer where you can answer Apple's sign-in and two-factor prompts: EAS creates the signing certificate, the provisioning profile and the app in App Store Connect. The bundle identifier is `com.gmaron.messagesummarize.ipad` in `app.json`; change it before the first build if you want another one, because it cannot change afterwards.

```bash
npx eas-cli@latest login
```

```bash
npx eas-cli@latest init
```

```bash
npx eas-cli@latest build --platform ios --profile testflight --auto-submit
```

`init` writes the project id into `app.json`: commit it. Then, in App Store Connect, add the tester to an internal TestFlight group; she installs the TestFlight app on the iPad and accepts the invite.
