export interface ConnectorOptions {
  readonly url: string
  readonly token: string
  readonly account?: string
  readonly resolveHost?: boolean
  readonly answerWaitMs?: number
  readonly restricted?: boolean
  readonly send?: boolean
}
export function createConnector(options: ConnectorOptions): {
  handle(method: string, params?: unknown): Promise<object>
}
