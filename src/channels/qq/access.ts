import type { SupportPolicy } from '../../core/support.ts'
import { currentThread } from './threads.ts'
import type { ChannelData, Inbound, Job, QQGroup, QQSettings } from '../../core/persistence.ts'

export function qqSettings(data: ChannelData) {
  return data.qqSettings ??= { groupsEnabled: false, groups: {}, members: {}, sandbox: false } satisfies QQSettings
}

export function groupFor(data: ChannelData, group: string): QQGroup | undefined {
  return data.qqSettings?.groupsEnabled && data.qqSettings.groups[group]?.enabled
    ? data.qqSettings.groups[group] : undefined
}

export function qqRole(data: ChannelData, event: Pick<Inbound, 'peer' | 'group'>) {
  if (!data.peer) return undefined
  const group = event.group ? groupFor(data, event.group) : undefined
  if (event.group && !group) return undefined
  if (event.peer === (group ? group.owner : data.peer)) return 'owner'
  const members = group ? group.members : data.qqSettings?.members
  return members && Object.hasOwn(members, event.peer) ? 'member' : undefined
}

// Being able to ask for support is not an administrative or private-chat role.
export function openSupport(data: ChannelData, id?: string, policy?: SupportPolicy) {
  const group = id && groupFor(data, id)
  return !!(data.peer && id && group && !group.membersOnly && policy?.coversAll(id, group.bot))
}

export function permitsQQJob(data: ChannelData, job: Job, policy?: SupportPolicy) {
  if (job.thread && (!job.group || !currentThread(groupFor(data, job.group), job.thread))) return false
  if (job.proactive) return !job.group && job.peer === data.peer && data.outboundAllowed
  if (job.author && job.replyId && job.thread && job.peer === job.group && !job.files.length &&
      openSupport(data, job.group, policy)) return true
  return job.author
    ? job.peer === (job.group ?? job.author) && Boolean(qqRole(data, { group: job.group, peer: job.author }))
    : !job.group && job.peer === data.peer
}

export function groupHistory(group: QQGroup, arg: string, now = Date.now(), before?: number) {
  let limit = 10
  let since = 0
  if (/^[1-9]\d{0,2}$/.test(arg)) limit = Math.min(30, Number(arg))
  else if (arg) {
    const m = /^([1-9]\d{0,2})([mhd])$/.exec(arg)
    if (!m) return undefined
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]]!
    since = now - Number(m[1]) * unit
    limit = 30
  }
  return group.history.filter(row => row.at >= since && (before === undefined || row.at < before))
    .filter(row => row.peer === group.owner || Object.hasOwn(group.members, row.peer)).slice(-limit)
    .map(row => {
      return JSON.stringify({ at: new Date(row.at).toISOString(), member: row.peer,
        name: group.members[row.peer] || (row.peer === group.owner ? '群 owner' : undefined),
        text: row.text, attachments: row.media })
    }).join('\n')
}
