/** `stream/promises` for Baileys' media download: the promise `pipeline` of readable-stream. */
import * as stream from 'readable-stream'

// readable-stream 4 exports `promises` at runtime; @types/readable-stream does not declare it.
const { promises } = stream as unknown as { promises: { pipeline: unknown; finished: unknown } }

export const pipeline = promises.pipeline
export const finished = promises.finished
