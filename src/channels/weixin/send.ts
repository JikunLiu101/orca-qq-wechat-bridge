import { setTimeout as delay } from 'node:timers/promises'
import { chunks } from '../../core/media.ts'
import type { Job } from '../../core/persistence.ts'
import { responseCodes, WeixinExpired, type WeixinClient } from './client.ts'
import { uploadWeixin } from './media.ts'

export function weixinParts(job: Job) { return chunks(job.text, 2000).length + job.files.length }

export async function sendWeixinPart(client: WeixinClient, job: Job, signal: AbortSignal,
  context: () => string, dropContext: (value: string) => Promise<void>, wait = delay, directory?: string) {
  const parts = chunks(job.text, 2000)
  const item = job.next < parts.length ? { type: 1, text_item: { text: parts[job.next] } }
    : await uploadWeixin(client, job.peer, job.files[job.next - parts.length], signal, directory)
  const id = `orca-wx-${job.id}-${job.next}`
  let token = context()
  let tokenless = false
  for (let attempt = 0; attempt < 3; attempt++) {
    const body = { msg: {
      from_user_id: '', to_user_id: job.peer, client_id: id, message_type: 2,
      message_state: 2, item_list: [item], ...(token ? { context_token: token } : {})
    } }
    let response
    try {
      response = await client.request('sendmessage', signal, { body })
    } catch (error) {
      if (signal.aborted || error instanceof WeixinExpired || attempt === 2) throw error
      await wait(1000 * (attempt + 1), undefined, { signal })
      continue
    }
    const codes = responseCodes(response)
    if (codes.every(code => code === 0)) return
    const stale = codes.includes(-14) || (codes.includes(-2) &&
      ['unknown error', 'prepare failed'].includes(String(response.errmsg ?? '').toLowerCase()))
    if (stale && token && !tokenless) {
      await dropContext(token)
      tokenless = true
      token = ''
      attempt--
      continue
    }
    if (stale || !codes.includes(-2) || attempt === 2) throw new Error('iLink message refused')
    await wait(3000 * (attempt + 1), undefined, { signal })
  }
}
