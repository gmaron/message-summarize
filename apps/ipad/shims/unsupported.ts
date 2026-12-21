/**
 * Stands in for Node modules the app never reaches (fs, child_process, os, https): Baileys imports them only for media
 * upload, thumbnails and its own CLI paths. Any call fails loudly instead of misbehaving.
 */
const fail = (name: string) => () => {
  throw new Error(`${name} is not available in the iPad app`)
}
const handler: ProxyHandler<Record<string, unknown>> = {
  get: (_t, prop) =>
    prop === '__esModule' ? false : prop === 'promises' ? new Proxy({}, handler) : fail(String(prop)),
}
module.exports = new Proxy({}, handler)
