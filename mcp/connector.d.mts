export interface ConnectorOptions {
  readonly url: string
  readonly token: string
  readonly account?: string
  readonly resolveHost?: boolean
  readonly answerWaitMs?: number
}
export function createConnector(options: ConnectorOptions): {
  handle(method: string, params?: unknown): Promise<object>
}
