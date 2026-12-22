import { setTimeout as delay } from 'node:timers/promises'
import type { Inbound, Media } from '../../core/persistence.ts'
import { incomingReference } from './threads.ts'
import { QQClient } from './client.ts'

const FATAL_CLOSE = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915])
export const OPEN_ID = /^[A-Za-z0-9_-]{16,128}$/
export const C2C_INTENT = 1 << 25

function stripSelf(text: string, id: string) {
  return text.replaceAll('<@' + id + '>', '').replaceAll('<@!' + id + '>', '')
}

export function parseQQEvent(packet: any): Inbound | undefined {
  const direct = packet?.t === 'GROUP_AT_MESSAGE_CREATE'
  const inGroup = direct || packet?.t === 'GROUP_MESSAGE_CREATE'
  if (!inGroup && packet?.t !== 'C2C_MESSAGE_CREATE') return undefined
  const data = packet.d
  const peer = inGroup ? data?.author?.member_openid : data?.author?.user_openid
  const group = inGroup ? data?.group_openid : undefined
  if (inGroup && (typeof group !== 'string' || !OPEN_ID.test(group))) return undefined
  if (typeof peer !== 'string' || !OPEN_ID.test(peer) || typeof data.id !== 'string' ||
      !data.id || data.id.length > 256) return undefined
  if (inGroup && data.author.bot === true) return undefined
  const timestamp = Date.parse(data.timestamp)
  const now = Date.now()
  const media: Media[] = Array.isArray(data.attachments) ? data.attachments.slice(0, 4).flatMap((file: any) =>
    typeof file?.url === 'string' && file.url.length <= 8192 ? [{
      url: file.url.startsWith('//') ? `https:${file.url}` : file.url.includes('://') ? file.url : `https://${file.url}`,
      kind: 'file', name: typeof file.filename === 'string' ? file.filename.slice(0, 160) : undefined
    }] : []) : []
  const content = typeof data.content === 'string' ? data.content : ''
  const self = inGroup && Array.isArray(data.mentions)
    ? data.mentions.find((item: any) => item?.is_you === true && item.scope !== 'all' && item.member_openid !== 'all')
    : undefined
  const mentioned = direct || Boolean(self)
  let text = content.trim().slice(0, 32_000)
  if (self && typeof self.member_openid === 'string' && OPEN_ID.test(self.member_openid)) {
    text = stripSelf(text, self.member_openid).trim()
  } else if (direct) {
    text = text.replace(/^<@!?\d+>\s*/, '')
  }
  return {
    id: inGroup ? JSON.stringify([group, data.id]) : data.id, peer, text,
    ...(inGroup && { group, mentioned, wireId: data.id, reference: incomingReference(data) }),
    media, at: Number.isFinite(timestamp) ? Math.min(now, timestamp) : now
  }
}

export class QQTransport {
  private identities = new Map<string, { id: string; until: number }>()
  private session = ''
  private seq: number | null = null
  private retryResume = false

  constructor(readonly client: QQClient, private admit: (inbound: Inbound) => Promise<void>,
    private status: (state: 'connected' | 'retrying' | 'expired') => void,
    private socket: (url: URL) => WebSocket = url => new WebSocket(url),
    private wait = delay) {}

  // Full-scope dispatches can omit mentions. OpenIDs are scoped to a group,
  // so a tag alone (or a different group's ID) must never wake the bot.
  private async resolveMention(event: Inbound, signal: AbortSignal) {
    const group = event.group
    if (!group || event.mentioned || !/<@!?[A-Za-z0-9_-]{16,128}>/.test(event.text)) return
    let cached = this.identities.get(group)
    if (!cached || cached.until <= Date.now()) {
      let id = ''
      try {
        const state = await this.client.api('/v2/groups/' + group + '/bot_state', signal)
        if (typeof state.member_openid === 'string' && OPEN_ID.test(state.member_openid)) id = state.member_openid
      } catch {
        signal.throwIfAborted()
      }
      cached = { id, until: Date.now() + (id ? 600_000 : 15_000) }
      if (this.identities.size >= 128) this.identities.delete(this.identities.keys().next().value!)
      this.identities.set(group, cached)
    }
    if (!cached.id) return
    const text = stripSelf(event.text, cached.id)
    if (text !== event.text) {
      event.mentioned = true
      event.text = text.trim()
    }
  }

  private reset() {
    this.session = ''
    this.seq = null
    this.retryResume = false
  }

  async run(signal: AbortSignal) {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        const url = await this.client.gateway(signal)
        const token = await this.client.tokens.get(signal)
        signal.throwIfAborted()
        const { code, ready } = await this.connect(url, token, signal)
        if (signal.aborted) return
        if (FATAL_CLOSE.has(code)) {
          this.status('expired')
          return
        }
        if (code === 4004) {
          this.reset()
          await this.client.tokens.get(signal, token)
        }
        if (ready && code !== 4004) backoff = 1000
      } catch {
        if (signal.aborted) return
      }
      this.status('retrying')
      await this.wait(backoff, undefined, { signal }).catch(() => {})
      backoff = Math.min(backoff * 2, 60_000)
    }
  }

  connect(url: URL, token: string, signal: AbortSignal): Promise<{ code: number; ready: boolean }> {
    signal.throwIfAborted()
    const ws = this.socket(url)
    const resuming = Boolean(this.session && this.seq !== null)
    return new Promise(resolve => {
      let phase: 'hello' | 'auth' | 'ready' = 'hello'
      let ack = true
      let heartbeat: ReturnType<typeof setInterval> | undefined
      let deadline = setTimeout(() => end(0), 12_000)
      let pending = Promise.resolve()
      let backlog = 0
      let done = false

      const end = (code: number, keepResume = false) => {
        if (done) return
        done = true
        clearTimeout(deadline)
        clearInterval(heartbeat)
        signal.removeEventListener('abort', abort)
        ws.removeEventListener('message', onMessage)
        ws.removeEventListener('close', onClose)
        ws.removeEventListener('error', onError)
        try { ws.close() } catch {}
        void pending.then(() => {
          if (!keepResume && ([4004, 4006, 4007].includes(code) || (resuming && phase !== 'ready' && code !== 4009))) {
            this.reset()
          }
          resolve({ code, ready: phase === 'ready' })
        })
      }
      const abort = () => end(0, true)
      const onClose = (event: CloseEvent) => end(event.code)
      const onError = () => end(0)
      const send = (op: number, d: unknown) => {
        try { ws.send(JSON.stringify({ op, d })) } catch { end(0) }
      }
      const beat = () => {
        if (!ack) return end(0)
        ack = false
        send(1, this.seq)
      }
      const onMessage = (event: MessageEvent) => {
        try {
          if (typeof event.data !== 'string' || event.data.length > 1024 * 1024) return end(0)
          const packet = JSON.parse(event.data)
          if (phase === 'hello') {
            const interval = packet.d?.heartbeat_interval
            if (packet.op !== 10 || !Number.isInteger(interval) || interval < 1 || interval > 180_000) return end(0)
            phase = 'auth'
            clearTimeout(deadline)
            deadline = setTimeout(() => end(0), 35_000)
            heartbeat = setInterval(beat, interval)
            const auth = { token: `QQBot ${token}` }
            send(resuming ? 6 : 2, resuming
              ? { ...auth, session_id: this.session, seq: this.seq }
              : { ...auth, intents: C2C_INTENT, shard: [0, 1] })
            return
          }
          if (packet.op === 11) ack = true
          if (packet.op === 1) send(1, this.seq)
          if (packet.op === 7) return end(0, true)
          if (packet.op === 9) {
            if (packet.d === true && this.session && !this.retryResume) this.retryResume = true
            else this.reset()
            return end(0, true)
          }
          if (packet.op !== 0) return
          if (packet.t === 'READY' && typeof packet.d?.session_id === 'string' && packet.d.session_id) {
            this.session = packet.d.session_id
            this.seq = null
          }
          if ((packet.t === 'READY' && this.session && !resuming) || (packet.t === 'RESUMED' && resuming)) {
            phase = 'ready'
            this.retryResume = false
            clearTimeout(deadline)
            this.status('connected')
          }
          if (phase !== 'ready' && !resuming) return
          if (backlog >= 64) return end(0, true)
          const message = parseQQEvent(packet)
          backlog++
          pending = pending.then(async () => {
            if (done) return
            if (message) {
              await this.resolveMention(message, signal)
              if (done) return
              await this.admit(message)
            }
            if (Number.isSafeInteger(packet.s) && packet.s >= 0 && (this.seq === null || packet.s > this.seq)) {
              this.seq = packet.s
            }
          }).catch(() => { end(0, true) }).finally(() => { backlog-- })
        } catch { end(0) }
      }
      ws.addEventListener('message', onMessage)
      ws.addEventListener('close', onClose)
      ws.addEventListener('error', onError)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
}
