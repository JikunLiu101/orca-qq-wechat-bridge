import { outgoingReference } from './threads.ts'
import { chunks } from '../../core/media.ts'
import type { Job, Reply } from '../../core/persistence.ts'
import { OPEN_ID } from './gateway.ts'
import { QQApiError, type QQClient } from './client.ts'
import { QQPassiveUnavailable } from './policy.ts'
import { uploadQQ } from './media.ts'

const URL_ERRORS = [11253, 40054010, 304003]
const PASSIVE_REJECTIONS = [40034005, 40034128]
const isRejected = (error: unknown, codes: number[]) => error instanceof QQApiError &&
  (error.status >= 200 && error.status < 300 || error.status === 400) && codes.includes(error.code)
export const qqParts = (job: Job) => chunks(job.text, 1800).length + job.files.length
export class QQMessageUncertain extends Error {}

export async function sendQQPart(client: QQClient, job: Job, signal: AbortSignal,
  reserve: () => Promise<Reply>, maxBytes?: number, authorize = () => {}, directory?: string) {
  if (!OPEN_ID.test(job.peer) || (job.group && job.group !== job.peer)) throw new Error('QQ destination refused')
  const parts = chunks(job.text, 1800)
  const part = job.next < parts.length ? { msg_type: 0, content: parts[job.next] }
    : await uploadQQ(client, job.peer, job.files[job.next - parts.length], signal, maxBytes, job.group, authorize, directory)
  let reply: Reply | undefined
  try {
    reply = await reserve()
  } catch (error) {
    // CLI forwarding keeps its existing requirement for an owner reply anchor.
    if (!(error instanceof QQPassiveUnavailable) || job.proactive) throw error
  }
  const path = `/v2/${job.group ? 'groups' : 'users'}/${job.peer}/messages`
  const send = async (body: typeof part & { msg_id?: string; msg_seq?: number }) => {
    authorize()
    try {
      return await client.api(path, signal, body, authorize)
    } catch (error) {
      // Preserve the existing URL-only retry after a definite passive refusal.
      const content = 'content' in body ? body.content : undefined
      if (!body.msg_id || !isRejected(error, URL_ERRORS) || !content || !/https?:\/\//i.test(content)) throw error
      authorize()
      return client.api(path, signal, { ...body, content: content.replace(/https?:\/\/\S+/gi, '[链接已省略]') }, authorize)
    }
  }
  let response
  try {
    response = await send(reply ? { ...part, msg_id: reply.wireId ?? reply.id, msg_seq: reply.seq } : part)
  } catch (error) {
    if (!reply || job.proactive || !isRejected(error, PASSIVE_REJECTIONS)) throw error
    response = await send(part)
  }
  if (typeof response.id !== 'string' || !response.id) throw new QQMessageUncertain('QQ message receipt unavailable')
  if (job.group) return outgoingReference(response)
}
