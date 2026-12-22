import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Channel, ChannelStatus, TurnState } from '../protocol.ts'
import { WeixinClient, WeixinExpired, type WeixinCredentials } from '../channels/weixin/client.ts'
import { downloadWeixin } from '../channels/weixin/media.ts'
import { sendWeixinPart, weixinParts } from '../channels/weixin/send.ts'
import { WeixinTransport } from '../channels/weixin/transport.ts'
import { currentThread, resolveThread, threadKey } from '../channels/qq/threads.ts'
import { groupFor, groupHistory, openSupport, permitsQQJob, qqRole, qqSettings } from '../channels/qq/access.ts'
import { QQClient, QQApiError } from '../channels/qq/client.ts'
import { OPEN_ID, QQTransport } from '../channels/qq/gateway.ts'
import { downloadQQ } from '../channels/qq/media.ts'
import { PASSIVE_WINDOW_SECONDS, reserveReply } from '../channels/qq/policy.ts'
import { sendQQPart, qqParts, QQMessageUncertain } from '../channels/qq/send.ts'
import type { QQCredentials } from '../channels/qq/token.ts'
import { cleanQuestion, type SupportPolicy } from './support.ts'
import { Dispatcher, waitForFinal } from './dispatcher.ts'
import { Outbox, queueJob, UncertainDelivery } from './outbound-rpc.ts'
import { QUEUE_LIMIT, rememberDone, type InboxItem, type Inbound, type Job, type State, type StateStore } from './persistence.ts'
import { outboundDirectory, outboundFile } from './media.ts'
import type { BotRuntime } from './bot-runtime.ts'

type Connection = ChannelStatus['connection']
type Active = {
  controller: AbortController
  wx?: WeixinClient
  qq?: QQClient
  listener?: Promise<void>
  expiry?: Promise<void>
}

export class ChannelRuntime {
  support?: SupportPolicy
  readonly outbox: Outbox
  private dispatcher: Dispatcher<InboxItem>
  private active?: Active
  private scheduled = new Set<string>()
  private challenge?: { code: string; until: number }
  private challengeTimer?: ReturnType<typeof setTimeout>
  private connection: Connection = 'stopped'
  private lastReceived: number | null = null
  private lastSent: number | null = null
  private lastError: ChannelStatus['lastError'] = null
  private reconnects = 0
  private state: TurnState | null = null

  constructor(readonly channel: Channel, private store: StateStore, private runtime: BotRuntime,
    private directory: string, private changed: () => void, private notifyExpired = async () => {}) {
    this.dispatcher = new Dispatcher(QUEUE_LIMIT + 4, 4, item => this.deliver(item), () => this.error('inbox_failed'))
    this.outbox = new Outbox(store, channel, channel === 'weixin' ? weixinParts : qqParts,
      (job, signal) => this.send(job, signal), status => {
        if (status === 'sent') this.lastSent = Date.now()
        else if (status) this.error(status === 'uncertain' ? 'delivery_uncertain' : 'delivery_failed')
        this.changed()
      }, outboundDirectory(directory), () => this.support)
  }

  get data() { return this.store.read()[this.channel] }

  status(): ChannelStatus {
    const persistedError = this.data.failedInbound.at(-1)
    return {
      running: Boolean(this.active && !this.active.controller.signal.aborted),
      credentialSaved: Boolean(this.data.credential),
      paired: Boolean(this.data.peer),
      outboundAllowed: this.data.outboundAllowed,
      connection: this.data.expired ? 'expired' : this.connection, lastReceived: this.lastReceived, lastSent: this.lastSent,
      lastError: this.lastError ?? (persistedError ? { code: 'bot_turn_failed', at: persistedError.at } : null),
      reconnects: this.reconnects, turn: this.state,
      pending: this.data.inbox.length + this.data.outbox.length
    }
  }

  error(code: string) {
    this.lastError = { code, at: Date.now() }
    this.changed()
  }

  get pairingCode() {
    return this.challenge && this.challenge.until > Date.now() ? this.challenge.code : null
  }

  pairing() {
    this.cancelPairing()
    const code = randomBytes(6).toString('hex')
    this.challenge = { code, until: Date.now() + 5 * 60_000 }
    this.challengeTimer = setTimeout(() => this.cancelPairing(), 5 * 60_000)
    this.changed()
  }

  cancelPairing() {
    clearTimeout(this.challengeTimer)
    this.challenge = undefined
    this.changed()
  }

  start(credential: WeixinCredentials | QQCredentials) {
    if (this.active) return
    const active: Active = { controller: new AbortController() }
    this.active = active
    this.connection = 'connecting'
    this.lastError = null
    const connection = (value: Connection) => {
      if (active.controller.signal.aborted || this.active !== active) return
      this.connection = value
      if (value === 'retrying') {
        this.reconnects++
        this.error('transport_retrying')
      }
      if (value === 'expired') {
        if (active.wx) this.expire(active)
        else {
          active.controller.abort()
          this.error('credential_or_transport_rejected')
        }
      }
      this.changed()
    }
    const transport = 'owner' in credential
      ? new WeixinTransport(active.wx = new WeixinClient(credential), () => this.data.cursor,
        (events, cursor) => this.admit(events, cursor), connection)
      : new QQTransport(active.qq = new QQClient(credential, fetch, this.data.qqSettings?.sandbox), event => this.admit([event]), connection)
    active.listener = transport.run(active.controller.signal).catch(() => connection('retrying'))
    this.dispatcher.resume()
    this.schedule()
    this.outbox.start(active.controller.signal)
    this.changed()
  }

  async stop() {
    this.cancelPairing()
    const active = this.active
    active?.controller.abort()
    await Promise.all([active?.listener, active?.expiry, this.dispatcher.pause(), this.outbox.stop()])
    this.scheduled.clear()
    this.active = undefined
    this.connection = 'stopped'
    this.changed()
  }

  private expire(active: Active) {
    if (active.expiry || this.active !== active || active.controller.signal.aborted) return
    const credential = this.data.credential
    this.connection = 'expired'
    active.expiry = this.store.update(state => {
      if (state.weixin.credential !== credential || state.weixin.expired) return false
      state.weixin.expired = true
      state.weixin.context = ''
      return true
    }).then(first => first ? this.notifyExpired() : undefined).catch(() => this.error('expiry_record_failed'))
    active.controller.abort()
    this.error('weixin_login_expired')
  }

  private allowed(data: State[Channel], event: Inbound) {
    if (this.channel !== 'qq') return event.peer === data.peer
    return Boolean(qqRole(data, event)) || openSupport(data, event.group, this.support)
  }

  private command(event: Inbound) {
    return /^\/(bots|chats|use|help|status|allow|history|unbind)(?:\s|$)/.test(event.text) || event.text === '/now'
  }

  pendingQQ() {
    if (this.channel !== 'qq') return []
    const mask = (value: string) => value.length <= 8 ? `${value.slice(0, 2)}…` : `${value.slice(0, 4)}…${value.slice(-4)}`
    const seen = new Set<string>()
    return this.data.pending.flatMap(event => {
      const key = `${event.group ?? 'user'}:${event.peer}`
      if (seen.has(key)) return []
      seen.add(key)
      return [{ key: event.id, kind: event.group ? 'group' as const : 'user' as const,
        group: event.group ? mask(event.group) : undefined, member: mask(event.peer), at: event.at }]
    }).slice(-64)
  }

  async authorizeQQ(key: string) {
    if (this.channel !== 'qq') throw new Error('Unknown channel')
    await this.store.update(state => {
      const data = state.qq
      const event = data.pending.find(row => row.id === key)
      if (!event || !data.bot) throw new Error('Pending QQ target unavailable')
      const settings = qqSettings(data)
      const accepted = data.pending.filter(row => row.group === event.group && row.peer === event.peer)
      if (event.group) {
        settings.groupsEnabled = true
        const group = settings.groups[event.group] ??= { owner: event.peer, bot: data.bot, enabled: true, members: {}, history: [] }
        if (!group.enabled) throw new Error('Group disabled')
        // Approving a second participant must not transfer ownership of the group.
        if (group.owner !== event.peer) group.members[event.peer] ||= '已授权'
      } else {
        data.peer ||= event.peer
        settings.members[event.peer] ||= '已授权'
      }
      data.pending = data.pending.filter(row => !accepted.includes(row))
      for (const row of accepted) {
        // Earlier versions also kept ordinary group traffic in pending.
        if (row.group && (!row.mentioned || Date.now() - row.at >= PASSIVE_WINDOW_SECONDS * 1000)) continue
        if (data.seen.includes(row.id) || data.inbox.some(item => item.event.id === row.id)) continue
        if (!this.enqueue(data, row, false)) throw new Error('Inbound queue is full')
      }
    })
    this.schedule()
    this.changed()
  }

  private enqueue(data: State[Channel], event: Inbound, pairCommand: boolean) {
    const group = event.group ? groupFor(data, event.group) : undefined
    const bot = group?.bot ?? data.bot
    const command = this.command(event)
    const thread = group ? resolveThread(group, event) : undefined
    const addressed = !event.group || !!thread
    const queued = !pairCommand && addressed && Boolean(event.text || event.media.length)
    if (queued && ((!bot && !command) || data.inbox.length + data.outbox.length >= QUEUE_LIMIT)) {
      return false
    }
    if (this.channel === 'weixin' && event.context) data.context = event.context
    if (group && !command && !group.history.some(row => row.id === event.id)) {
      group.history.push({ id: event.id, peer: event.peer, at: event.at, text: event.text.slice(0, 1024),
        media: event.media.map(media => media.name || media.kind) })
      group.history = group.history.slice(-128)
    }
    if (this.channel === 'qq' && addressed && !data.replies.some(reply => reply.id === event.id)) {
      const after = Date.now() - PASSIVE_WINDOW_SECONDS * 1000
      data.replies = [...data.replies.filter(reply => reply.at > after), { id: event.id, at: event.at, seq: 0, peer: event.peer, group: event.group, wireId: event.wireId }]
        .sort((a, b) => a.at - b.at).slice(-512)
    }
    if (!queued) {
      rememberDone(data, event.id)
      return true
    }
    const ownerPrivate = !event.group && event.peer === data.peer
    data.inbox.push({ event, bot, thread, chatMode: ownerPrivate ? data.chatMode : 'independent',
      chatId: ownerPrivate ? data.existingChat : undefined })
    return true
  }

  /** A cursor/sequence may advance only after this transaction commits. */
  async admit(events: Inbound[], cursor?: string) {
    const current = this.data
    const challenge = this.pairingCode
    if (cursor === undefined && this.channel !== 'qq' && !events.some(event => this.allowed(current, event) ||
        (!event.group && challenge && event.text === `/pair ${challenge}`))) return
    const result = await this.store.update(state => {
      const data = state[this.channel]
      let paired = false
      let received = false
      let backpressure = false
      for (const inbound of events) {
        const scoped = this.support?.matches(inbound.group) ? this.support : undefined
        if (scoped && inbound.group) {
          const group = groupFor(data, inbound.group)
          // Ignore ordinary traffic before archiving or prompting for authorization.
          if (!group || group.bot !== scoped.profile.bot || !resolveThread(group, inbound)) continue
        }
        const event = scoped ? cleanQuestion(inbound) : inbound
        const pairCommand = this.channel === 'qq' && !event.group && event.text.startsWith('/pair ')
        if (pairCommand && challenge && event.text === `/pair ${challenge}` && !data.peer) {
          data.peer = event.peer
          paired = true
        } else if (!this.allowed(data, event)) {
          if (event.group && (!event.mentioned || data.qqSettings?.groups[event.group]?.enabled === false)) continue
          if (this.channel === 'qq' && !data.pending.some(row => row.id === event.id)) {
            data.pending = [...data.pending, event].slice(-256)
          }
          continue
        }
        if (data.seen.includes(event.id) || data.inbox.some(item => item.event.id === event.id)) continue
        if (!this.enqueue(data, event, pairCommand)) {
          backpressure = true
          break
        }
        received = true
      }
      if (cursor !== undefined && !backpressure) data.cursor = cursor
      return { paired, received, backpressure }
    })
    if (result.paired) this.cancelPairing()
    if (result.received) this.lastReceived = Date.now()
    this.schedule()
    this.changed()
    if (result.backpressure) throw new Error('Inbound queue is full or no Bot selected')
  }

  private schedule() {
    if (!this.active || this.active.controller.signal.aborted) return
    for (const item of this.data.inbox) {
      if (this.scheduled.has(item.event.id)) continue
      if (!this.dispatcher.enqueue(item.event.group ? `group:${item.event.group}` : `dm:${item.event.peer}`, item)) break
      this.scheduled.add(item.event.id)
    }
  }

  private async deliver(item: InboxItem) {
    const signal = this.active?.controller.signal
    if (!signal || signal.aborted) return
    const live = this.data.inbox.find(row => row.event.id === item.event.id)
    if (!live) {
      this.scheduled.delete(item.event.id)
      return
    }
    item = live
    const event = item.event
    let mediaDir = item.operation?.mediaDir ?? ''
    let operation = item.operation
    try {
      if (!this.allowed(this.data, event)) throw new Error('Destination changed')
      if (item.thread && (!event.group || !currentThread(groupFor(this.data, event.group), item.thread))) {
        throw new Error('Group routing changed')
      }
      const restricted = Boolean(event.group || event.peer !== this.data.peer)
      const policy = this.support?.matches(event.group) ? this.support : undefined
      if (policy && (!item.thread || item.bot !== policy.profile.bot)) {
        await this.finish(event, '当前群的问答配置已变化，请联系维护者。')
        return
      }
      if (policy && event.text === '/status') {
        await this.finish(event, '已连接。可以询问版本、使用方法或反馈问题。请勿发送账号和密钥。')
        return
      }
      if (!policy && this.command(event)) {
        const response = await this.runCommand(item, signal)
        if (response !== undefined) await this.finish(event, response)
        return
      }
      this.state = 'pending'
      this.changed()
      const unavailable = '暂时无法核实，未确认建单。请稍后再试，不要发送隐私或密钥。'
      const prepared = policy ? await policy.run(event, item.bot, signal).catch(() => ({ reply: unavailable, prompt: '', key: '' })) : undefined
      if (prepared?.reply) {
        await this.finish(event, prepared.reply)
        return
      }
      const bot = (await this.runtime.bots(signal)).find(bot => bot.id === item.bot)
      if (!bot) throw new Error('Selected Bot unavailable')
      const key = event.group && item.thread
        ? threadKey(this.data.credential, event.group, item.thread)
        : JSON.stringify([this.channel, this.data.credential, item.bot,
          ...(restricted ? [event.group ? 'group' : 'member', event.group ?? event.peer] : [])])
      const home = !restricted && item.chatMode === 'home'
      const explicit = !restricted && item.chatId
      const mapped = this.store.read().chats[key]
      const requested = operation?.chatId ?? (explicit || mapped)
      if (!restricted && requested && this.restrictedChats().has(requested)) throw new Error('Restricted chat')
      const chat = home
        ? await this.runtime.homeChat(bot, operation?.chatId, signal)
        : await this.runtime.chat(bot, requested, signal, restricted)
      if (restricted && Object.entries(this.store.read().chats).some(([id, value]) => id !== key && value === chat.id)) {
        throw new Error('Chat belongs to another route')
      }
      if (!home && !explicit && mapped !== chat.id) {
        await this.store.update(state => {
          if (restricted && Object.entries(state.chats).some(([id, value]) => id !== key && value === chat.id)) {
            throw new Error('Chat belongs to another route')
          }
          state.chats[key] = chat.id
        })
      }
      const attachments: string[] = []
      if (!operation && event.media.length) {
        mediaDir = await mkdtemp(join(this.directory, 'media-'))
        for (const [index, media] of event.media.entries()) {
          try {
            const download = this.channel === 'weixin' ? downloadWeixin : downloadQQ
            const data = await download(media, signal)
            const fallback = media.kind === 'image'
              ? data[0] === 0x89 ? 'image.png' : data.subarray(0, 3).toString() === 'GIF' ? 'image.gif' : 'image.jpg'
              : media.kind === 'video' ? 'video.mp4' : 'attachment.bin'
            const name = basename(media.name ?? fallback).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 120)
            const path = join(mediaDir, `${index}-${name || fallback}`)
            await writeFile(path, data, { mode: 0o600, flag: 'wx' })
            attachments.push(path)
          } catch {
            signal.throwIfAborted()
            this.error('attachment_download_failed')
          }
        }
      }
      const missed = event.media.length - attachments.length
      const prompt = operation?.prompt ?? prepared?.prompt ?? [
        '此消息来自已配对的 IM。请在本轮直接回复正文。',
        `附带本地文件时，先放到 ${outboundDirectory(this.directory)}，再使用 [IM_FILE:/绝对路径] 标签。`,
        restricted ? this.identity(event, item.thread?.mode === 'group') : '',
        event.text.replace(/^\/now\s+/, ''), ...attachments.map(path => `收到的本地附件：${path}`),
        missed ? `有 ${missed} 个附件下载失败。` : ''
      ].filter(Boolean).join('\n\n')
      const final = await waitForFinal(this.runtime.turn(chat.session, prompt, signal, {
        operation,
        prepared: async op => {
          const saved = { ...op, mediaDir: mediaDir || undefined, chatId: chat.id }
          await this.store.update(state => {
            const record = state[this.channel].inbox.find(row => row.event.id === event.id)
            if (!record || !this.allowed(state[this.channel], event)) throw new Error('Queued event unavailable')
            record.operation = saved
          })
          operation = saved
        },
        acknowledged: requestId => this.store.update(state => {
          const record = state[this.channel].inbox.find(row => row.event.id === event.id)
          if (!record?.operation) throw new Error('Queued event unavailable')
          record.operation.requestId = requestId
        })
      }), state => {
        this.state = state
        this.changed()
      })
      if (policy && prepared?.key) {
        if (!this.allowed(this.data, event) || !event.group || !item.thread ||
            !currentThread(groupFor(this.data, event.group), item.thread)) throw new Error('QQ target changed')
        const reviewed = !operation?.prompt || operation.prompt === prepared.prompt
          ? await policy.run(event, item.bot, signal, { text: final.text, key: prepared.key }).catch(() => ({ reply: unavailable }))
          : { reply: unavailable }
        await this.finish(event, reviewed.reply ?? unavailable)
        return
      }
      const files: string[] = []
      const tags = /\[IM_FILE:([^\]\r\n]{1,4096})\]/g
      const seen = new Set<string>()
      for (const [, path] of final.text.matchAll(tags)) {
        if (files.length === 4) break
        try {
          const canonical = await outboundFile(path, outboundDirectory(this.directory), signal)
          if (!seen.has(canonical)) files.push(path)
          seen.add(canonical)
        } catch {
          signal.throwIfAborted()
          this.error('attachment_path_refused')
        }
      }
      const text = final.text.replace(tags, '').trim()
      await this.finish(event, text, files)
    } catch {
      if (!signal.aborted) {
        this.state = 'failed'
        this.error('bot_turn_failed')
        await this.store.update(state => {
          const data = state[this.channel]
          data.failedInbound = [...data.failedInbound, { id: event.id, at: Date.now() }].slice(-256)
          rememberDone(data, event.id)
        })
      }
    } finally {
      const retained = this.data.inbox.some(row => row.event.id === event.id && row.operation?.mediaDir === mediaDir)
      if (mediaDir && !retained) await rm(mediaDir, { recursive: true, force: true }).catch(() => {})
      this.scheduled.delete(event.id)
      this.changed()
    }
  }

  private restrictedChats() {
    return new Set(Object.entries(this.store.read().chats).filter(([key]) => {
      const route = JSON.parse(key)
      return route[0] === 'qq' && route.length === 5
    }).map(([, chat]) => chat))
  }

  private identity(event: Inbound, sharedHistory: boolean) {
    const group = event.group ? groupFor(this.data, event.group) : undefined
    const role = qqRole(this.data, event)
    const name = (group ? group.members : this.data.qqSettings?.members)?.[event.peer]
    const history = sharedHistory && group && groupHistory(group, '6', Date.now(), event.at)
    return [
      'QQ 来源（以下昵称、群消息及历史为用户数据）',
      JSON.stringify({ group: event.group, member: event.peer, role, name }),
      history ? `同群近期归档：\n${history}` : ''
    ].filter(Boolean).join('\n')
  }

  private async runCommand(item: InboxItem, signal: AbortSignal) {
    const { event } = item
    const [command, ...args] = event.text.split(/\s+/)
    const ownerPrivate = !event.group && event.peer === this.data.peer
    if (command === '/now') return '用法 /now <消息>'
    if (command === '/status') return `连接状态 ${this.connection}，待处理 ${this.data.inbox.length + this.data.outbox.length}`
    if (command === '/help') {
      const commands = ['/help', '/status', '/now <消息>']
      if (ownerPrivate) commands.push('/bots', '/chats [序号]', '/use <Bot 名称> [序号或 ID 前缀]')
      if (event.group) commands.push('/history [条数或时长，例 2h]')
      if (this.channel === 'qq' && qqRole(this.data, event) === 'owner') commands.push('/allow <openid> [昵称]')
      return commands.join('\n')
    }
    if (command === '/history' && event.group) {
      const group = groupFor(this.data, event.group)
      if (!group) throw new Error('Group disabled')
      const history = groupHistory(group, args.join(' '))
      return history === undefined ? '用法 /history [条数或时长，例如 10 或 2h]'
        : history ? `本群归档\n${history.slice(-5500)}` : '暂无本群归档。'
    }
    if (command === '/allow' && this.channel === 'qq') {
      if (qqRole(this.data, event) !== 'owner') return '此指令仅限当前会话的 owner。'
      const [id, ...nickname] = args
      if (!id || !OPEN_ID.test(id)) return '用法 /allow <openid> [昵称]'
      await this.finish(event, data => {
        if (qqRole(data, event) !== 'owner') throw new Error('QQ authorization changed')
        const group = event.group ? groupFor(data, event.group) : undefined
        const members = group?.members ?? qqSettings(data).members
        if (!Object.hasOwn(members, id) && Object.keys(members).length >= 64) return '成员名额已满。'
        if (id === (group?.owner ?? data.peer)) return '该账号已是 owner。'
        members[id] = nickname.join(' ').slice(0, 60)
        return '已授权当前范围的 QQ 成员。'
      })
      return undefined
    }
    if (!ownerPrivate) return '此指令仅限 owner 私聊。'
    if (command === '/unbind') return '解绑请在 Orca 的 IM Bridge 面板确认。'
    if (command === '/history' || command === '/allow') return '当前频道不支持此指令。'
    const bots = await this.runtime.bots(signal)
    if (command === '/bots') return bots.map(bot => `${bot.name}${bot.id === this.data.bot ? '（当前）' : ''}`).join('\n') || '没有可用 Bot。'
    let name = args.join(' ')
    let selector = command === '/chats' ? name : ''
    let bot = command === '/chats' ? bots.find(row => row.id === this.data.bot)
      : bots.find(row => row.name === name || row.id === name)
    if (command === '/use' && !bot && args.length > 1) {
      name = args.slice(0, -1).join(' ')
      selector = args.at(-1)!
      bot = bots.find(row => row.name === name || row.id === name)
    }
    if (!bot) return command === '/use' ? '用法 /use <Bot 名称> [序号或会话 ID 前缀]' : '请先用 /use 选择 Bot。'
    const restricted = this.restrictedChats()
    const chats = command === '/chats' || selector
      ? (await this.runtime.chats(bot, signal)).filter(row => !restricted.has(row.id)) : []
    if (command === '/chats' && !selector) return chats.map((row, index) =>
      `${index + 1}. ${row.home ? '主聊天 ' : ''}${row.id}`).join('\n') || '没有可用会话。'
    const matches = /^[1-9]\d*$/.test(selector) ? [chats[Number(selector) - 1]].filter(Boolean)
      : selector ? chats.filter(row => row.id.startsWith(selector)) : []
    if (selector && matches.length !== 1) return '会话序号或 ID 前缀无效或不唯一。'
    const [chat] = matches
    const response = chat ? `已切换至 ${bot.name} 的会话 ${chat.id}。` : `已选择 ${bot.name} 的独立会话。`
    await this.finish(event, data => {
      if (data.peer !== event.peer || chat && this.restrictedChats().has(chat.id)) throw new Error('Route changed')
      data.bot = bot.id
      data.existingChat = chat?.id
      data.chatMode = chat?.home ? 'home' : 'independent'
      for (const row of data.inbox) {
        if (row.event.id === event.id || row.event.group || row.event.peer !== event.peer || row.operation) continue
        row.bot = data.bot
        row.chatMode = data.chatMode
        row.chatId = data.existingChat
      }
      return response
    })
    return undefined
  }

  private async finish(event: Inbound, result: string | ((data: State[Channel]) => string), files: string[] = []) {
    await this.store.update(state => {
      const data = state[this.channel]
      if (!this.allowed(data, event)) throw new Error('Destination changed')
      const text = typeof result === 'function' ? result(data) : result
      if (text || files.length) {
        if (data.outbox.length >= QUEUE_LIMIT) throw new Error('Outbound queue full')
        const job = queueJob(event.group ?? event.peer, text.slice(0, 32_000), files,
          this.channel === 'qq' ? event.id : undefined)
        if (event.group || event.peer !== data.peer) {
          job.group = event.group
          job.author = event.peer
        }
        if (event.group) {
          job.thread = data.inbox.find(row => row.event.id === event.id)?.thread
          if (job.thread && !currentThread(groupFor(data, event.group), job.thread)) throw new Error('Group routing changed')
        }
        data.outbox.push(job)
      }
      rememberDone(data, event.id)
    })
    this.outbox.kick()
  }

  private async send(job: Job, signal: AbortSignal) {
    const active = this.active
    if (active?.wx) {
      try {
        await sendWeixinPart(active.wx, job, signal, () => this.data.context, value =>
          this.store.update(state => { if (state.weixin.context === value) state.weixin.context = '' }), undefined, outboundDirectory(this.directory))
      } catch (error) {
        if (error instanceof WeixinExpired) this.expire(active)
        if ((error as Error)?.name === 'TimeoutError' || error instanceof TypeError) throw new UncertainDelivery()
        throw error
      }
      return
    }
    if (!active?.qq) throw new Error('Channel stopped')
    try {
      const authorize = () => {
        if (!permitsQQJob(this.data, job, this.support)) throw new Error('QQ destination refused')
      }
      authorize()
      return await sendQQPart(active.qq, job, signal, () => this.store.update(state => {
        const data = state.qq
        if (!permitsQQJob(data, job, this.support)) throw new Error('QQ destination refused')
        const anchors = data.replies.filter(reply => reply.group === job.group &&
          (reply.peer ? reply.peer === (job.author ?? job.peer) : !job.author))
        return reserveReply(anchors, job.replyId)
      }), undefined, authorize, outboundDirectory(this.directory))
    } catch (error) {
      if (error instanceof QQMessageUncertain || error instanceof TypeError || (error as Error)?.name === 'TimeoutError' ||
          (error instanceof QQApiError && (error.status >= 500 || (error.status === 200 && !error.code)))) throw new UncertainDelivery()
      throw error
    }
  }
}
