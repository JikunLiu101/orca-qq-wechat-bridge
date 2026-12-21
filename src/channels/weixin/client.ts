import { randomBytes } from 'node:crypto'
import { limitedBody, timeout } from '../../core/media.ts'

export const BASE = 'https://ilinkai.weixin.qq.com'
export const CDN = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const CDN_HOSTS = ['novac2c.cdn.weixin.qq.com', 'ilinkai.weixin.qq.com', 'wx.qlogo.cn',
  'thirdwx.qlogo.cn', 'res.wx.qq.com', 'mmbiz.qpic.cn', 'mmbiz.qlogo.cn']
export type WeixinCredentials = { owner: string; account: string; token: string; base: string }

export function ilinkOrigin(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' ||
      url.search || url.hash || !url.hostname.endsWith('.weixin.qq.com')) throw new Error('iLink origin refused')
  return url.origin
}

/** Node's JSON reviver source preserves the wire representation of uint64 IDs. */
export function parseWeixinJson(text: string) {
  return JSON.parse(text, (key, value, context?: { source?: string }) => {
    if (['message_id', 'msg_id', 'svr_id', 'seq'].includes(key) && typeof value === 'number') {
      if (context?.source && /^\d+$/.test(context.source)) return context.source
      if (!Number.isSafeInteger(value)) throw new Error('iLink response ID unavailable')
      return String(value)
    }
    return value
  })
}

export class WeixinClient {
  constructor(readonly credentials?: WeixinCredentials, readonly fetcher = fetch) {}

  async request(path: string, signal: AbortSignal, opts: { base?: string; body?: object; ms?: number } = {}) {
    const headers: Record<string, string> = {
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String((2 << 16) | (4 << 8) | 10)
    }
    if (opts.body) {
      headers['Content-Type'] = 'application/json'
      headers.AuthorizationType = 'ilink_bot_token'
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
      if (this.credentials) headers.Authorization = `Bearer ${this.credentials.token}`
    }
    const origin = ilinkOrigin(opts.base ?? this.credentials?.base ?? BASE)
    const response = await this.fetcher(new URL(`/ilink/bot/${path}`, origin), {
      method: opts.body ? 'POST' : 'GET', headers, redirect: 'error', signal: timeout(signal, opts.ms ?? 15_000),
      body: opts.body && JSON.stringify({
        ...opts.body, base_info: { channel_version: '2.4.10', bot_agent: 'OpenClaw' }
      })
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 401) throw new WeixinExpired()
      throw new WeixinHttpError(response.status)
    }
    return parseWeixinJson((await limitedBody(response, 4 * 1024 * 1024)).toString('utf8'))
  }

  updates(cursor: string, ms: number, signal: AbortSignal) {
    return this.request('getupdates', signal, { body: { get_updates_buf: cursor }, ms })
  }
}

export class WeixinExpired extends Error {}
export class WeixinHttpError extends Error {
  constructor(readonly status: number) { super(`iLink HTTP ${status}`) }
}
export const responseCodes = (data: any) => [data.ret ?? 0, data.errcode ?? 0]
