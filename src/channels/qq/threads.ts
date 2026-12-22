import { defaultGroupMode } from '../../protocol.ts'
import type { ChannelData, Inbound, Job, QQGroup, QQReference, QQThread } from '../../core/persistence.ts'

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\s/.test(value)
    ? value : undefined
}

// Only transport metadata can select a previous answer. Never trust the quoted
// content, another member's msg_idx, or the inbound message's own ID.
export function incomingReference(data: any): QQReference | undefined {
  const ext = data.message_scene?.ext
  const refs = Array.isArray(ext) ? ext.filter(s => typeof s === 'string' && s.startsWith('ref_msg_idx=')) : []
  const index = identifier(refs[0]?.slice('ref_msg_idx='.length))
  const rawId = data.message_reference?.message_id
  const messageId = identifier(rawId)
  if (refs.length > 1 || (refs.length && !index) || (rawId != null && !messageId)) return
  if (index || messageId) return { index, messageId }
}

export function outgoingReference(response: any): QQReference | undefined {
  const messageId = identifier(response.id)
  const index = identifier(response.ext_info?.ref_idx)
  if (messageId || index) return { index, messageId }
}

export function resolveThread(group: QQGroup, event: Inbound): QQThread | undefined {
  const mode = group.mode ?? defaultGroupMode
  const ref = event.reference
  if (ref?.index || ref?.messageId) {
    const matches = group.links?.filter(link =>
      (!ref.index || ref.index === link.index) && (!ref.messageId || ref.messageId === link.messageId))
    if (matches?.length === 1) {
      const { thread } = matches[0]
      if (thread.bot === group.bot && thread.mode === mode &&
          (mode !== 'member' || thread.root === event.peer)) return thread
    }
  }
  if (!event.mentioned || !event.group) return
  const root = mode === 'group' ? event.group : mode === 'member' ? event.peer : event.wireId ?? event.id
  return { mode, bot: group.bot, root }
}

// Five components keep private-chat selection from ever exposing a group chat.
// Preserve the original group key for users who select shared group mode.
export function threadKey(credential: string, group: string, thread: QQThread) {
  const target = thread.mode === 'group' ? group : JSON.stringify([group, thread.root])
  return JSON.stringify(['qq', credential, thread.bot, thread.mode === 'group' ? 'group' : 'group-' + thread.mode, target])
}

export function currentThread(group: QQGroup | undefined, thread: QQThread) {
  return group?.enabled && group.bot === thread.bot && (group.mode ?? defaultGroupMode) === thread.mode
}

export function rememberAnswer(data: ChannelData, job: Job, ref: QQReference) {
  const group = job.group && data.qqSettings?.groups[job.group]
  if (!group || !job.thread || !job.author || !currentThread(group, job.thread)) return
  if (job.author !== group.owner && !Object.hasOwn(group.members, job.author)) return
  const links = group.links ??= []
  links.push({ ...ref, author: job.author, thread: job.thread })
  if (links.length > 512) links.splice(0, links.length - 512)
}
