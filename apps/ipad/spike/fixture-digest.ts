/**
 * Day 1 of the spike: the digest of a made-up day, built by the same domain and rendering code the daemon uses.
 * No WhatsApp and no LLM: the summaries are written by hand. Runs in Node and in the app.
 */
import { splitIntoParts } from '../../../src/domain/chunk.js'
import { type ChatResult, composeDigest } from '../../../src/domain/sections.js'
import { createRenderers } from '../../../src/infrastructure/rendering/index.js'

const HOUR = 3_600_000

const RESULTS: readonly ChatResult[] = [
  {
    name: 'Colegio, 3° B',
    messageCount: 41,
    unsaved: false,
    summary: {
      summary: 'Recuerdan la salida del jueves y piden la autorización firmada.',
      todos: ['Firmar la autorización antes del miércoles'],
      needsReply: false,
      priority: 'medium',
    },
  },
  {
    name: 'Marta Ferreyra',
    messageCount: 6,
    unsaved: false,
    summary: {
      summary: 'Pregunta si el sábado sigue en pie el almuerzo.',
      todos: [],
      needsReply: true,
      priority: 'high',
    },
  },
  {
    name: 'Fútbol de los martes',
    messageCount: 23,
    unsaved: false,
    summary: {
      summary: 'Arman el equipo para la semana; nada para hacer.',
      todos: [],
      needsReply: false,
      priority: 'low',
    },
  },
]

export function fixtureDigest(now: number = Date.now()): string[] {
  const renderers = createRenderers('es', 'America/Argentina/Buenos_Aires')
  const { deliveryLines } = renderers.digest.render({
    sections: composeDigest(RESULTS, false),
    errors: 0,
    since: now - 12 * HOUR,
    until: now,
    unreadOnly: true,
    hideRest: false,
    platformName: 'WhatsApp',
  })
  return splitIntoParts(deliveryLines)
}
