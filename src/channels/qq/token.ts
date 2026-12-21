import { limitedBody, timeout } from '../../core/media.ts'

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
export type QQCredentials = { appId: string; secret: string }

export class QQToken {
  private token = ''
  private refreshAt = 0
  private expires = 0
  private refreshing?: Promise<string>

  constructor(private credential: QQCredentials, private fetcher = fetch, private now = Date.now) {}

  get(signal: AbortSignal, rejected?: string): Promise<string> {
    if (rejected && this.token === rejected) {
      this.token = ''
      this.refreshAt = 0
    }
    if (this.token && this.now() < this.refreshAt) return Promise.resolve(this.token)
    this.refreshing ??= this.refresh(signal).catch(() => {
      if (!signal.aborted && this.token && this.now() < this.expires) {
        this.refreshAt = Math.min(this.expires, this.now() + 15_000)
        return this.token
      }
      throw new Error('QQ token unavailable')
    }).finally(() => { this.refreshing = undefined })
    return this.refreshing
  }

  private async refresh(signal: AbortSignal) {
    const started = this.now()
    const response = await this.fetcher(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: timeout(signal, 10_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.credential.appId, clientSecret: this.credential.secret })
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('QQ credential request refused')
    }
    const data = JSON.parse((await limitedBody(response, 64 * 1024)).toString('utf8'))
    const ttl = Number(data.expires_in)
    if (typeof data.access_token !== 'string' || !/^[!-~]{1,8192}$/.test(data.access_token) ||
        !Number.isFinite(ttl) || ttl <= 0) throw new Error('QQ token response invalid')
    this.token = data.access_token
    this.expires = started + ttl * 1000
    this.refreshAt = this.expires - Math.min(300_000, ttl * 500)
    return this.token
  }
}
