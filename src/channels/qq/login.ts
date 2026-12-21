import { encodeQrMatrix, renderQrPng } from '../weixin/qrcode.ts'
import { loadQQConnector } from './connector.ts'
import type { Snapshot } from '../../protocol.ts'
import type { QQCredentials } from './token.ts'

export function qqCredentials(appId: unknown, secret: unknown): QQCredentials {
  if (typeof appId !== 'string' || !/^\d{4,32}$/.test(appId) ||
      typeof secret !== 'string' || !/^[!-~]{8,256}$/.test(secret)) {
    throw new Error('QQ credentials invalid')
  }
  return { appId, secret }
}

export class QQScanTimeout extends Error {}
export class QQConnectorUnavailable extends Error {}

export async function qqLogin(signal: AbortSignal, show: (qr: Snapshot['qr']) => void,
  load = loadQQConnector): Promise<QQCredentials> {
  signal.throwIfAborted()
  let connector
  try {
    connector = await load()
  } catch {
    throw new QQConnectorUnavailable()
  }
  const controller = new AbortController()
  const attempt = AbortSignal.any([signal, controller.signal])
  const onAbort = () => result.reject(attempt.reason)
  const result = Promise.withResolvers<QQCredentials>()
  attempt.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new QQScanTimeout()), 8 * 60_000)
  try {
    connector.startQrConnect({
      onQrDisplayed(url: string) {
        if (attempt.aborted) return
        try {
          const png = renderQrPng(encodeQrMatrix(url)).toString('base64')
          show({ status: '请用手机 QQ 扫码并选择机器人', png })
        } catch {
          result.reject(new Error('QQ QR unavailable'))
        }
      },
      onQrExpired() {
        if (!attempt.aborted) show({ status: '二维码已过期，正在刷新…' })
      },
      onSuccess(credentials: { appId: string; appSecret: string }[]) {
        if (attempt.aborted) return
        try {
          if (credentials.length !== 1) throw new Error()
          const { appId, appSecret } = credentials[0]
          result.resolve(qqCredentials(appId, appSecret))
        } catch {
          result.reject(new Error('QQ binding incomplete'))
        }
      },
      onFailure() { result.reject(new Error('QQ scan failed')) }
    }, { displayQrCodeToConsole: false, signal: attempt })
    return await result.promise
  } finally {
    clearTimeout(timer)
    attempt.removeEventListener('abort', onAbort)
    controller.abort()
  }
}
