import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Channel, ChatMode, GroupMode } from '../protocol.ts'

export const QUEUE_LIMIT = 64
import { onWindows, windowsPrivate, protectWindowsStateFile, assertWindowsPipeState } from './platform.ts'
export { dataDirectory, socketPath } from './platform.ts'

export type Media = { kind: string; url: string; key?: string; name?: string }
export type QQReference = { index?: string; messageId?: string }
export type QQThread = { mode: GroupMode; bot: string; root: string }
export type QQLink = QQReference & { thread: QQThread; author: string }
export type Inbound = { id: string; peer: string; text: string; media: Media[]; at: number; context?: string; group?: string; mentioned?: boolean; reference?: QQReference; wireId?: string }
export type AgentOperation = {
  id: string; sessionId: string; prompt: string; mediaDir?: string; requestId?: string; chatId?: string
}
export type InboxItem = { event: Inbound; bot: string; chatMode?: ChatMode; chatId?: string; thread?: QQThread; operation?: AgentOperation }
export type Job = {
  id: string; peer: string; text: string; files: string[]; next: number; phase: 'queued' | 'sending'; replyId?: string
  thread?: QQThread
  proactive?: boolean
  group?: string
  author?: string
}
export type Reply = { id: string; at: number; seq: number; peer?: string; group?: string; wireId?: string }
export type GroupEntry = { id: string; peer: string; at: number; text: string; media: string[] }
export type QQGroup = { membersOnly?: boolean; mode?: GroupMode; links?: QQLink[]; bot: string; enabled: boolean; owner: string; members: Record<string, string>; history: GroupEntry[] }
export type QQSettings = {
  groupsEnabled: boolean
  groups: Record<string, QQGroup>
  members: Record<string, string>
  sandbox: boolean
}
export type ChannelData = {
  bot: string
  existingChat?: string
  expired?: boolean
  qqSettings?: QQSettings
  chatMode: ChatMode
  enabled: boolean
  peer: string
  outboundAllowed: boolean
  credential: string
  cursor: string
  context: string
  replies: Reply[]
  inbox: InboxItem[]
  seen: string[]
  failedInbound: { id: string; at: number }[]
  outbox: Job[]
  receipts: { id: string; result: 'sent' | 'failed' | 'uncertain' }[]
  pending: Inbound[]
}
export type State = {
  version: 1
  nativeSettingsMigrated?: boolean
  supportRequired?: boolean
  bot: string
  weixin: ChannelData
  qq: ChannelData
  chats: Record<string, string>
}

export function emptyChannel(): ChannelData {
  return {
    bot: '', chatMode: 'independent',
    enabled: false, peer: '', outboundAllowed: true, credential: '', cursor: '', context: '',
    replies: [], inbox: [], seen: [], failedInbound: [], outbox: [], receipts: [], pending: []
  }
}

export function emptyState(): State {
  return { version: 1, bot: '', weixin: emptyChannel(), qq: emptyChannel(), chats: {} }
}

export async function privateDirectory(path: string) {
  if (onWindows) return windowsPrivate(path, true)
  await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error('Worker data directory must be private')
  }
}

export async function saveState(path: string, value: unknown): Promise<void> {
  await privateDirectory(dirname(path))
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = await open(temporary, 'wx', 0o600)
  try {
    try {
      // An elevated Windows token can give new files a group owner even in a
      // private directory. Verify explicit user ownership before writing data.
      if (onWindows) await protectWindowsStateFile(temporary)
      await fd.writeFile(JSON.stringify(value))
      await fd.sync()
    } finally {
      await fd.close()
    }
    await rename(temporary, path)
    if (!onWindows) {
      const directory = await open(dirname(path), 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function loadState<T>(path: string, fallback: T, kind?: 'pipe'): Promise<T> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || (!onWindows && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) {
      throw new Error('Worker state file must be private')
    }
    if (onWindows) {
      if (kind === 'pipe') await assertWindowsPipeState(path)
      else await windowsPrivate(path)
    }
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

export class StateStore {
  private pending: Promise<unknown> = Promise.resolve()
  private poisoned = false
  private readonly path: string
  private state: State

  constructor(path: string, state: State) {
    this.path = path
    this.state = state
  }

  static async open(path: string) {
    const state = await loadState(path, emptyState())
    if (state.version !== 1 || !state.weixin || !state.qq || !state.chats) {
      throw new Error('Unsupported worker state')
    }
    state.weixin.bot ??= state.bot ?? ''
    state.qq.bot ??= state.bot ?? ''
    state.weixin.chatMode ??= 'independent'
    state.qq.chatMode ??= 'independent'
    // New installs allow the local CLI to send to a paired contact. Preserve
    // an existing explicit false value from older state files.
    state.weixin.outboundAllowed ??= true
    state.qq.outboundAllowed ??= true
    state.weixin.pending ??= []
    state.qq.pending ??= []
    return new StateStore(path, state)
  }

  read(): Readonly<State> { return this.state }

  update<T>(change: (draft: State) => T): Promise<T> {
    const next = this.pending.then(async () => {
      if (this.poisoned) throw new Error('State storage unavailable')
      const draft = structuredClone(this.state)
      const result = change(draft)
      try {
        await saveState(this.path, draft)
      } catch {
        this.poisoned = true
        throw new Error('State storage unavailable')
      }
      this.state = draft
      return result
    })
    this.pending = next.catch(() => {})
    return next
  }

  async flush() { await this.pending }
}

export function rememberDone(data: ChannelData, id: string) {
  data.inbox = data.inbox.filter(item => item.event.id !== id)
  data.seen = [...data.seen, id].slice(-2048)
}

export function recoverChannel(state: State, channel: Channel) {
  const data = state[channel]
  if (channel === 'qq') {
    // QQ has no confirmed replay contract for an ambiguous send.
    for (const job of data.outbox.filter(job => job.phase === 'sending')) {
      data.receipts.push({ id: job.id, result: 'uncertain' })
    }
    data.outbox = data.outbox.filter(job => job.phase !== 'sending')
    data.receipts = data.receipts.slice(-256)
  }
}
