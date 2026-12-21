/**
 * Globals Baileys and libsignal expect from Node, installed before anything else is imported (see index.ts).
 * `install()` sets global Buffer and crypto; process comes from the `process` package.
 */
import { install } from 'react-native-quick-crypto'

install()

const g = globalThis as unknown as { process: Record<string, unknown> }
const browserProcess = require('process') as Record<string, unknown>
g.process = { ...browserProcess, ...g.process, env: { ...(browserProcess.env as object) } }
