import type { Reply } from '../../core/persistence.ts'

export const PASSIVE_WINDOW_SECONDS = 3300
export const PASSIVE_LIMIT = 4
export class QQPassiveUnavailable extends Error {}
export function nextMsgSeq(previous: number, timestamp: number, now: number, limit = PASSIVE_LIMIT): number {
  if (now - timestamp >= PASSIVE_WINDOW_SECONDS) throw new QQPassiveUnavailable('QQ passive reply window expired')
  if (previous >= limit) throw new QQPassiveUnavailable('QQ passive reply limit reached')
  return previous + 1
}
export function reserveReply(replies: Reply[], anchoredId: string | undefined, now = Date.now()): Reply {
  const reply = replies.find(row => row.id === anchoredId)
  if (!reply) throw new QQPassiveUnavailable('QQ passive reply unavailable')
  reply.seq = nextMsgSeq(reply.seq, reply.at / 1000, now / 1000, reply.group ? 5 : PASSIVE_LIMIT)
  return { ...reply }
}
