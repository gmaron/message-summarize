/**
 * Globals Baileys and libsignal expect from Node, installed before anything else is imported (see index.ts).
 * `install()` sets global Buffer and crypto; process comes from the `process` package.
 */
import { fetch as streamingFetch } from 'expo/fetch'
import { install } from 'react-native-quick-crypto'

install()

const g = globalThis as unknown as { process: Record<string, unknown>; fetch: unknown }
const browserProcess = require('process') as Record<string, unknown>
g.process = { ...browserProcess, ...g.process, env: { ...(browserProcess.env as object) } }

// Baileys downloads the history of a new link as a stream (`Readable.fromWeb(response.body)`). React Native's fetch
// has no streaming body; Expo's does.
g.fetch = streamingFetch

// Baileys gives `AbortSignal.timeout` to its requests; Hermes may not have it.
if (typeof AbortSignal.timeout !== 'function') {
  AbortSignal.timeout = (ms: number) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), ms)
    return controller.signal
  }
}
