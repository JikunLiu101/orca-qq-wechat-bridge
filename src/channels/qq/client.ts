import { limitedBody, serviceUrl, timeout } from '../../core/media.ts'
import { QQToken, type QQCredentials } from './token.ts'

const API = 'https://api.sgroup.qq.com'
const SANDBOX = 'https://sandbox.api.sgroup.qq.com'
const GATEWAY_HOSTS = ['api.sgroup.qq.com', 'api.bot.qq.com', 'gateway.sgroup.qq.com', 'sandbox.api.sgroup.qq.com', 'sandbox.gateway.sgroup.qq.com']
const AUTH_ERRORS = [11244, 11245, 40000001]

export class QQApiError extends Error {
  constructor(readonly status: number, readonly code: number) { super('QQ API rejected request') }
}

export class QQClient {
  readonly tokens: QQToken
  constructor(credentials: QQCredentials, readonly fetcher = fetch, private sandbox = false) {
    this.tokens = new QQToken(credentials, fetcher)
  }

  async gateway(signal: AbortSignal) {
    const data = await this.api('/gateway', signal)
    if (typeof data.url !== 'string') throw new Error('QQ gateway unavailable')
    return serviceUrl(data.url, GATEWAY_HOSTS, 'wss:')
  }

  async api(path: string, signal: AbortSignal, body?: object, authorize?: () => void) {
    let token = await this.tokens.get(signal)
    for (let attempt = 0; attempt < 2; attempt++) {
      authorize?.()
      const response = await this.fetcher(`${this.sandbox ? SANDBOX : API}${path}`, {
        method: body ? 'POST' : 'GET', headers: {
          Authorization: `QQBot ${token}`, 'Content-Type': 'application/json'
        }, body: body && JSON.stringify(body), redirect: 'error', signal: timeout(signal, body ? 45_000 : 12_000)
      })
      const data = await limitedBody(response, 1024 * 1024).then(value => {
        try { return JSON.parse(value.toString('utf8')) } catch { return null }
      })
      const code = Number(data?.code ?? 0)
      if (attempt === 0 && (response.status === 401 || (response.status < 500 && AUTH_ERRORS.includes(code)))) {
        token = await this.tokens.get(signal, token)
        continue
      }
      if (!response.ok || code || !data) throw new QQApiError(response.status, code)
      return data
    }
    throw new Error('QQ authorization failed')
  }
}
