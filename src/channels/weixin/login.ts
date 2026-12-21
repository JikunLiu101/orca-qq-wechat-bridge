import { setTimeout as delay } from 'node:timers/promises'
import { BASE, ilinkOrigin, WeixinClient, type WeixinCredentials } from './client.ts'
import { encodeQrMatrix, renderQrPng } from './qrcode.ts'
import type { Snapshot } from '../../protocol.ts'

const QR_STATUS = {
  wait: '等待扫码', scaned: '已扫码，请在手机确认', scaned_but_redirect: '已扫码，切换登录节点',
  need_verifycode: '请输入微信显示的验证码'
}

export async function weixinLogin(
  client: WeixinClient, signal: AbortSignal, show: (qr: Snapshot['qr']) => void,
  verification: (signal: AbortSignal) => Promise<string>
): Promise<WeixinCredentials> {
  const session = AbortSignal.any([signal, AbortSignal.timeout(8 * 60_000)])
  for (let refresh = 0; refresh <= 3; refresh++) {
    const qr = await client.request('get_bot_qrcode?bot_type=3', session, { body: { local_token_list: [] } })
    if (typeof qr.qrcode !== 'string' || !qr.qrcode || typeof qr.qrcode_img_content !== 'string') {
      throw new Error('iLink QR unavailable')
    }
    const png = renderQrPng(encodeQrMatrix(qr.qrcode_img_content)).toString('base64')
    let previous = ''
    const publish = (status: string) => {
      if (previous === status) return
      previous = status
      show({ status, png })
    }
    publish(QR_STATUS.wait)

    let base = BASE
    let code = ''
    while (!session.aborted) {
      const query = new URLSearchParams({ qrcode: qr.qrcode })
      if (code) query.set('verify_code', code)
      const answer = await client.request(`get_qrcode_status?${query}`, session, { base, ms: 35_000 })
        .catch(error => {
          if (!session.aborted && error?.name === 'TimeoutError') return { status: 'wait' }
          throw error
        })
      session.throwIfAborted()
      code = ''
      switch (answer.status) {
        case 'expired':
        case 'verify_code_blocked':
          break
        case 'confirmed':
          if (![answer.bot_token, answer.ilink_bot_id, answer.ilink_user_id].every(value =>
            typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/\s/.test(value)
          )) throw new Error('iLink binding incomplete')
          return {
            token: answer.bot_token, owner: answer.ilink_user_id, account: answer.ilink_bot_id,
            base: ilinkOrigin(answer.baseurl || base)
          }
        case 'scaned_but_redirect':
          base = ilinkOrigin(`https://${answer.redirect_host}`)
          publish(QR_STATUS.scaned_but_redirect)
          continue
        case 'need_verifycode':
          publish(QR_STATUS.need_verifycode)
          code = await verification(session)
          continue
        case 'scaned':
        case 'wait':
          publish(QR_STATUS[answer.status as 'wait' | 'scaned'])
          await delay(1000, undefined, { signal: session })
          continue
        default:
          throw new Error('iLink QR status unavailable')
      }
      break
    }
    session.throwIfAborted()
  }
  throw new Error('iLink QR expired')
}
