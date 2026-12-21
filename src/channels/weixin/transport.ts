import { setTimeout as delay } from 'node:timers/promises'
import type { Inbound } from '../../core/persistence.ts'
import { responseCodes, WeixinClient, WeixinExpired } from './client.ts'
import { parseInbound } from './poll.ts'

export class WeixinTransport {
  constructor(readonly client: WeixinClient, private readonly cursor: () => string,
    private readonly admit: (events: Inbound[], cursor: string) => Promise<void>,
    private readonly status: (state: 'connected' | 'retrying' | 'expired') => void,
    private readonly wait = delay) {}

  async run(signal: AbortSignal) {
    let pollMs = 35_000
    let retry = 1000
    while (!signal.aborted) {
      try {
        const cursor = this.cursor()
        const response = await this.client.updates(cursor, pollMs, signal)
        if (signal.aborted) return
        const codes = responseCodes(response)
        if (codes.includes(-14)) throw new WeixinExpired()
        if (codes.some(code => code !== 0)) throw new Error('iLink polling failed')
        if (Number.isInteger(response.longpolling_timeout_ms)) {
          pollMs = Math.min(65_000, Math.max(5000, response.longpolling_timeout_ms + 2000))
        }
        this.status('connected')
        const events = Array.isArray(response.msgs) ? response.msgs.flatMap((raw: unknown) => {
          const event = parseInbound(raw, this.client.credentials!.owner)
          return event ? [event] : []
        }) : []
        const next = typeof response.get_updates_buf === 'string' ? response.get_updates_buf : cursor
        if (events.length || next !== cursor) await this.admit(events, next)
        retry = 1000
        if (!events.length) await this.wait(250, undefined, { signal })
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof WeixinExpired) {
          this.status('expired')
          return
        }
        if ((error as Error)?.name === 'TimeoutError') continue
        this.status('retrying')
        await this.wait(retry, undefined, { signal }).catch(() => {})
        retry = Math.min(retry * 2, 30_000)
      }
    }
  }
}
