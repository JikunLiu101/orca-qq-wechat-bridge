import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { readdir, rm, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { Credentials, CredentialMissing, CredentialUnavailable } from './core/credentials.ts'
import { onWindows, windowsOwned } from './core/platform.ts'
import { installWindowsWrapper, uninstallWindowsWrapper } from './core/windows-wrapper.ts'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { channels, defaultGroupMode, requestEvent, stateEvent, type Channel, type Snapshot } from './protocol.ts'
import { outboundDirectory } from './core/media.ts'
import { BotRuntime, type Bot } from './core/bot-runtime.ts'
import { SupportPolicy } from './core/support.ts'
import { ChannelRuntime } from './core/channel-runtime.ts'
import { dataDirectory, emptyChannel, privateDirectory, recoverChannel, socketPath, StateStore } from './core/persistence.ts'
import type { State } from './core/persistence.ts'
import { isChannel, OutboundRpc, type Request, type Response } from './core/outbound-rpc.ts'
import { WeixinClient, type WeixinCredentials } from './channels/weixin/client.ts'
import { weixinLogin } from './channels/weixin/login.ts'
import { qqSettings } from './channels/qq/access.ts'
import { OPEN_ID } from './channels/qq/gateway.ts'
import { QQClient } from './channels/qq/client.ts'
import { qqCredentials, qqLogin, QQConnectorUnavailable, QQScanTimeout } from './channels/qq/login.ts'
import type { QQCredentials } from './channels/qq/token.ts'

const recoveryMessage = '打开 Orca 的 IM Bridge 面板，使用原微信账号重新扫码即可恢复连接。'

let running: Bridge | undefined

export function existingChats(state: State) {
  return { weixin: state.weixin.existingChat ?? null, qq: state.qq.existingChat ?? null }
}

export default async function activate(orca: OrcaWorkerApi) {
  const rpc = new OutboundRpc(socketPath(), async request => running
    ? running.rpc(request) : { ok: false, error: 'worker_starting' })
  try {
    await rpc.start()
    const directory = dataDirectory()
    await privateDirectory(outboundDirectory(directory))
    const store = await StateStore.open(join(directory, 'state.json'))
    await store.update(state => { for (const channel of channels) recoverChannel(state, channel) })
    const referencedMedia = new Set(channels.flatMap(channel =>
      store.read()[channel].inbox.map(item => item.operation?.mediaDir).filter(Boolean)))
    // Keep the files referenced by a durable Runtime operation.
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && /^media-[A-Za-z0-9]{6}$/.test(entry.name)) {
        const path = join(directory, entry.name)
        if (referencedMedia.has(path)) continue
        const info = await lstat(path).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
        if (info?.isDirectory() && (onWindows ? await windowsOwned(path) : info.uid === process.getuid?.())) {
          await rm(path, { recursive: true, force: true })
        }
      }
    }
    running = new Bridge(orca, rpc, store, directory)
    await running.start()
  } catch {
    running = undefined
    await rpc.stop()
    orca.log?.('IM bridge initialization failed')
    throw new Error('IM bridge initialization failed')
  }
}

export async function deactivate() {
  const bridge = running
  running = undefined
  await bridge?.stop()
}

function manageLocalCommand(uninstall: boolean, signal: AbortSignal) {
  signal.throwIfAborted()
  if (onWindows) return uninstall ? uninstallWindowsWrapper() : installWindowsWrapper()
  const installer = fileURLToPath(new URL('../bin/install-wrapper', import.meta.url))
  return new Promise<void>((resolve, reject) => {
    execFile('sh', uninstall ? [installer, '--uninstall'] : [installer], { timeout: 10_000, signal },
      error => error ? reject(error) : resolve())
  })
}

export class Bridge {
  private runtime = new BotRuntime()
  private routes: Record<Channel, ChannelRuntime>
  private bots: Bot[] = []
  private protection: Snapshot['protection'] = 'unavailable'
  private credentials: Credentials
  private fallbackSaved = false
  private qr: Snapshot['qr'] = { status: '' }
  private qrSession?: { controller: AbortController; task: Promise<void>; verify?: (code: string) => void }
  private qqQr: Snapshot['qqQr'] = { status: '' }
  private qqQrSession?: { controller: AbortController; task: Promise<void> }
  private pending: Promise<unknown> = Promise.resolve()
  private publishTimer?: ReturnType<typeof setTimeout>
  private shutdown = new AbortController()
  private applyingSettings = false
  private revision = 0
  private workerSession = randomUUID()
  private retryTimer?: ReturnType<typeof setTimeout>
  private retry = { weixin: { next: 0, delay: 5000 }, qq: { next: 0, delay: 5000 } }
  private blockedCredential: Partial<Record<Channel, string>> = {}
  private lifecycle: Record<Channel, Promise<unknown>> = { weixin: Promise.resolve(), qq: Promise.resolve() }

  private exclusive<T>(channel: Channel, action: () => Promise<T>): Promise<T> {
    const result = this.lifecycle[channel].then(action)
    this.lifecycle[channel] = result.catch(() => {})
    return result
  }

  constructor(private orca: OrcaWorkerApi, private socket: OutboundRpc,
    private store: StateStore, private directory: string, private wrapper = manageLocalCommand) {
    this.credentials = new Credentials(orca.secrets, directory, () => this.keyringReady())
    this.routes = {
      weixin: new ChannelRuntime('weixin', store, this.runtime, directory, () => this.publish(),
        async () => {
          if (this.orca.host.has('notifications.show')) await this.orca.host.call('notifications.show', {
            title: 'IM Bridge 微信登录已失效', body: recoveryMessage
          }).catch(() => {})
        }),
      qq: new ChannelRuntime('qq', store, this.runtime, directory, () => this.publish())
    }
  }

  async start() {
    const support = await SupportPolicy.open(this.directory)
    // Once configured, losing the profile must never route QQ messages to a general-purpose agent.
    if (!support && this.store.read().supportRequired) throw new Error('Missing QQ support profile')
    if (support && !this.store.read().supportRequired) {
      await this.store.update(state => { state.supportRequired = true })
    }
    this.routes.qq.support = support
    await this.initializeSettings()
    await this.refreshProtection(true)
    this.orca.commands.register('qq-wechat-bridge.status', () => this.diagnostics())
    this.orca.panels.handle(requestEvent, input => this.panel(input))
    // Keep CLI discovery out of the worker activation path.
    void this.refresh().then(() => this.reconcile(), () => {}).finally(() => this.publish())
    this.scheduleRetry()
    this.orca.settings.onDidChange(() => {
      if (!this.applyingSettings) {
        this.pending = this.pending.then(() => this.applySettings()).catch(() => this.orca.log('Plugin settings could not be applied'))
      }
    })
  }

  private async initializeSettings() {
    const state = this.store.read()
    if (!state.nativeSettingsMigrated) {
      this.applyingSettings = true
      try {
        await this.orca.settings.set('weixinAutoConnect', state.weixin.enabled)
        await this.orca.settings.set('qqAutoConnect', state.qq.enabled)
        await this.orca.settings.set('qqGroupsEnabled', qqSettings(state.qq).groupsEnabled)
        await this.orca.settings.set('qqSandbox', qqSettings(state.qq).sandbox)
        await this.store.update(draft => { draft.nativeSettingsMigrated = true })
      } finally {
        this.applyingSettings = false
      }
    }
    await this.applySettings()
  }

  private async applySettings() {
    const values = await this.orca.settings.get()
    const weixinAutoConnect = values.weixinAutoConnect === true
    const qqAutoConnect = values.qqAutoConnect === true
    const groupsEnabled = values.qqGroupsEnabled === true
    const sandbox = values.qqSandbox === true
    const qq = this.routes.qq
    if (sandbox !== qqSettings(qq.data).sandbox && (qq.data.peer || qq.status().running || this.qqQr?.active)) {
      this.applyingSettings = true
      try { await this.orca.settings.set('qqSandbox', qqSettings(qq.data).sandbox) }
      finally { this.applyingSettings = false }
    }
    await this.store.update(state => {
      state.weixin.enabled = weixinAutoConnect
      state.qq.enabled = qqAutoConnect
      qqSettings(state.qq).groupsEnabled = groupsEnabled
      if (!state.qq.peer && !qq.status().running && !this.qqQr?.active) qqSettings(state.qq).sandbox = sandbox
    })
    for (const channel of channels) {
      const route = this.routes[channel]
      if (!this.store.read()[channel].enabled) await this.exclusive(channel, () => route.stop())
      else await this.autoStart(channel)
    }
    this.publish()
  }

  private async keyringReady() {
    const has = this.orca.host.has?.('secrets.protection') ?? true
    return has && await this.orca.host.call('secrets.protection', undefined)
      .then(result => result.status === 'os-keyring', () => false)
  }

  private async refreshProtection(migrate = false) {
    const ready = await this.keyringReady()
    let fallbackSaved = false
    for (const channel of channels) {
      const key = this.store.read()[channel].credential
      if (!await this.credentials.hasFallback(key)) continue
      if (migrate && ready) await this.credentials.read(key).catch(() => {})
      fallbackSaved ||= await this.credentials.hasFallback(key)
    }
    this.fallbackSaved = fallbackSaved
    this.protection = ready ? 'os-keyring' : this.credentials.supportsFallback ? 'linux-local-file' : 'unavailable'
  }

  async stop() {
    this.shutdown.abort()
    clearTimeout(this.publishTimer)
    clearTimeout(this.retryTimer)
    await this.cancelQr()
    await this.cancelQQQr()
    await this.pending.catch(() => {})
    await Promise.all(Object.values(this.lifecycle))
    try {
      await Promise.all(channels.map(channel => this.routes[channel].stop()))
      await this.store.flush()
    } finally {
      await this.socket.stop()
    }
  }

  private diagnostics() {
    return { runtime: this.runtime.mode, protection: this.protection, socket: true, channels: {
      weixin: this.routes.weixin.status(), qq: this.routes.qq.status()
    } }
  }

  private snapshot(): Snapshot {
    const { weixin, qq } = this.store.read()
    const settings = qq.qqSettings
    return {
      revision: ++this.revision,
      workerSession: this.workerSession,
      ...this.diagnostics(),
      botOptions: this.bots.map(bot => ({ value: bot.id, label: bot.name })),
      selected: {
        weixin: this.store.read().weixin.bot,
        qq: this.store.read().qq.bot
      },
      chatModes: { weixin: this.store.read().weixin.chatMode, qq: this.store.read().qq.chatMode },
      existingChats: existingChats(this.store.read()),
      qqOptions: {
        sandbox: settings?.sandbox ?? false,
        groupsEnabled: settings?.groupsEnabled ?? false,
        groups: Object.entries(settings?.groups ?? {}).map(([id, group]) => ({
          id, allMemberSupport: this.routes.qq.support?.coversAll(id, group.bot) ?? false,
          membersOnly: group.membersOnly === true, mode: group.mode ?? defaultGroupMode, bot: group.bot, owner: group.owner, enabled: group.enabled, members: Object.keys(group.members)
        })),
        members: Object.keys(settings?.members ?? {})
      },
      fallbackSaved: this.fallbackSaved,
      localCommand: {
        paths: onWindows ? [join(dataDirectory(), 'orca-qq-wechat-bridge.cmd'), dataDirectory()]
          : [join(homedir(), '.local/bin/orca-qq-wechat-bridge'), join(homedir(), '.local/share/orca-qq-wechat-bridge')],
        outbox: outboundDirectory(this.directory)
      },
      qr: this.qr, qqQr: this.qqQr, pairingCode: this.routes.qq.pairingCode,
      pendingQQ: this.routes.qq.pendingQQ()
    }
  }

  private publish() {
    if (this.shutdown.signal.aborted || this.publishTimer) return
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined
      if (this.shutdown.signal.aborted) return
      const snapshot = this.snapshot()
      this.orca.panels.post(stateEvent, snapshot)
      const connected = channels.filter(channel => snapshot.channels[channel].connection === 'connected').length
      void this.orca.host.call('statusBar.update', {
        id: 'im-status', text: `IM ${connected}/2`, tone: connected ? 'success' : 'neutral'
      }).catch(() => {})
    }, 150)
  }

  private async refresh() {
    this.bots = await this.runtime.bots(this.shutdown.signal)
  }

  private async panel(input: unknown) {
    if (!input || typeof input !== 'object' || !('action' in input)) return { ok: false, error: 'invalid_request' }
    const action = input as Record<string, unknown>
    if (action.action === 'snapshot') return { ok: true, snapshot: this.snapshot() }
    const result = this.pending.then(async () => {
      try {
        this.shutdown.signal.throwIfAborted()
        await this.action(action)
        this.publish()
        return { ok: true, snapshot: this.snapshot() }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof CredentialMissing
            ? 'credential_missing'
            : error instanceof CredentialUnavailable ? 'credential_unlock_required' : 'action_failed'
        }
      }
    })
    this.pending = result
    return result
  }

  private async action(input: Record<string, unknown>) {
    const signal = this.shutdown.signal
    const action = input.action
    if (action === 'wrapperInstall' || action === 'wrapperUninstall') {
      return this.wrapper(action === 'wrapperUninstall', signal)
    }
    if (action === 'refresh') {
      await this.refreshProtection(true)
      return this.refresh()
    }
    if (action === 'select') {
      const selectedChannel = input.channel
      if (!isChannel(selectedChannel) || !this.bots.some(bot => bot.id === input.bot)) {
        throw new Error('Bot choice unavailable')
      }
      await this.store.update(state => {
        state[selectedChannel].bot = input.bot as string
        state[selectedChannel].existingChat = undefined
      })
      await this.setEnabled(selectedChannel, true)
      await this.autoStart(selectedChannel)
      return
    }
    if (!isChannel(input.channel)) throw new Error('Unknown channel')
    const channel = input.channel
    const route = this.routes[channel]
    switch (action) {
      case 'chatMode': {
        const mode = input.mode
        if (mode !== 'independent' && mode !== 'home') throw new Error('Unknown chat mode')
        await this.store.update(state => {
          state[channel].chatMode = mode
          state[channel].existingChat = undefined
        })
        return
      }
      case 'start':
        if (!this.bots.some(bot => bot.id === this.store.read()[channel].bot)) throw new Error('Choose a Bot')
        if (channel === 'weixin') await this.cancelQr()
        await this.setEnabled(channel, true)
        await this.startRoute(channel)
        return
      case 'stop':
        if (channel === 'weixin') await this.cancelQr()
        else await this.cancelQQQr()
        await this.setEnabled(channel, false)
        await this.exclusive(channel, () => route.stop())
        return
      case 'outbound':
        if (!route.data.peer || typeof input.allowed !== 'boolean') throw new Error('No paired recipient')
        await this.store.update(state => {
          const data = state[channel]
          data.outboundAllowed = input.allowed === true
        })
        return
      case 'unbind':
        if (channel === 'weixin') await this.cancelQr()
        else await this.cancelQQQr()
        await this.replace(channel)
        return
    }
    if (channel === 'weixin' && action === 'generate') {
      await this.requireCredentialStorage()
      if (route.data.credential && !route.data.expired) throw new Error('Unbind first')
      await this.cancelQr()
      this.beginQr()
      return
    }
    if (channel === 'weixin' && action === 'cancel') return this.cancelQr()
    if (channel === 'weixin' && action === 'verify') {
      if (typeof input.code !== 'string' || !/^\d{4,12}$/.test(input.code) || !this.qrSession?.verify) {
        throw new Error('Verification code unavailable')
      }
      this.qrSession.verify(input.code)
      return
    }
    if (channel === 'qq' && action === 'sandbox') {
      if (route.data.peer || route.status().running || typeof input.enabled !== 'boolean') {
        throw new Error('Stop the unpaired QQ route before changing the environment')
      }
      await this.store.update(state => {
        if (state.qq.peer) throw new Error('QQ already paired')
        qqSettings(state.qq).sandbox = input.enabled === true
      })
      await this.orca.settings.set('qqSandbox', input.enabled === true)
      return
    }
    if (channel === 'qq' && ['groupGlobal', 'groupSave', 'memberRevoke'].includes(String(action))) {
      if (!route.data.peer) throw new Error('Pair the QQ owner first')
      const groupId = input.group
      const member = input.member
      if (action === 'groupGlobal' && typeof input.enabled !== 'boolean') throw new Error('Missing group switch')
      if (groupId !== undefined && (typeof groupId !== 'string' || !OPEN_ID.test(groupId))) throw new Error('Invalid group ID')
      await this.store.update(state => {
        const settings = qqSettings(state.qq)
        const group = typeof groupId === 'string' ? settings.groups[groupId] : undefined
        if (action === 'groupGlobal') {
          settings.groupsEnabled = input.enabled === true
          return
        }
        if (action === 'memberRevoke') {
          if (typeof member !== 'string' || !OPEN_ID.test(member) || (groupId && !group)) throw new Error('Invalid member ID')
          delete (group?.members ?? settings.members)[member]
          if (group) {
            group.history = group.history.filter(row => row.peer !== member)
            group.links = group.links?.filter(link => link.author !== member)
          }
          return
        }
        const owner = input.owner
        const bot = input.bot
        if (typeof groupId !== 'string' || typeof owner !== 'string' || !OPEN_ID.test(owner) ||
            typeof bot !== 'string' || !this.bots.some(row => row.id === bot) ||
            typeof input.enabled !== 'boolean' || (group && group.owner !== owner) ||
            (!group && Object.keys(settings.groups).length >= 16)) throw new Error('Invalid group configuration')
        const mode = input.mode ?? group?.mode ?? defaultGroupMode
        if (mode !== 'group' && mode !== 'member' && mode !== 'question') throw new Error('Invalid QQ group mode')
        if (input.membersOnly !== undefined && typeof input.membersOnly !== 'boolean') throw new Error('Invalid access scope')
        const membersOnly = input.membersOnly === undefined ? group?.membersOnly : input.membersOnly === true
        const keep = group?.bot === bot && (group.mode ?? defaultGroupMode) === mode
        settings.groups[groupId] = { owner, bot, mode, membersOnly, enabled: input.enabled, members: group?.members ?? {},
          history: group?.history ?? [], links: keep ? group.links : undefined }
      })
      if (action === 'groupGlobal') await this.orca.settings.set('qqGroupsEnabled', input.enabled === true)
      return
    }
    if (channel === 'qq' && action === 'generate') {
      await this.requireCredentialStorage()
      if (route.data.credential) throw new Error('Unbind first')
      await this.cancelQQQr()
      if (route.data.credential) throw new Error('Unbind first')
      this.beginQQQr()
      return
    }
    if (channel === 'qq' && action === 'cancel') return this.cancelQQQr()
    if (channel === 'qq' && action === 'configure') {
      await this.requireCredentialStorage()
      if (route.data.credential) throw new Error('Unbind first')
      const credential = qqCredentials(input.appId, input.secret)
      await this.cancelQQQr()
      await this.bindQQ(credential, signal)
      return
    }
    if (channel === 'qq' && action === 'pair') {
      if (route.data.peer || !this.bots.some(bot => bot.id === route.data.bot)) {
        throw new Error('Choose an unpaired QQ Bot and select an Orca Bot')
      }
      await this.startRoute(channel)
      route.pairing()
      return
    }
    if (channel === 'qq' && action === 'cancelPair') return route.cancelPairing()
    if (channel === 'qq' && action === 'authorize') {
      if (input.confirm !== true || typeof input.key !== 'string') throw new Error('Explicit QQ authorization required')
      await route.authorizeQQ(input.key)
      // Keep the group switch in sync across worker restarts.
      if (qqSettings(route.data).groupsEnabled) await this.orca.settings.set('qqGroupsEnabled', true)
      return
    }
    throw new Error('Unknown action')
  }

  private async requireCredentialStorage() {
    this.shutdown.signal.throwIfAborted()
    await this.refreshProtection()
    if (this.protection === 'unavailable') throw new CredentialUnavailable()
  }

  private async startRoute(channel: Channel) {
    return this.exclusive(channel, async () => {
      try { await this.connect(channel) } catch (error) {
        const code = error instanceof CredentialMissing ? 'saved_credential_missing'
          : error instanceof CredentialUnavailable ? 'saved_credential_unlock_required' : 'saved_credential_unavailable'
        if (error instanceof CredentialMissing) this.blockedCredential[channel] = this.routes[channel].data.credential
        this.routes[channel].error(code)
        throw error
      }
    })
  }

  private async connect(channel: Channel) {
    this.shutdown.signal.throwIfAborted()
    const route = this.routes[channel]
    if (!route.data.enabled || !this.bots.some(bot => bot.id === route.data.bot)) return
    if (route.status().running) return
    if (route.data.expired || route.status().connection === 'expired') throw new Error('Rescan with the original account')
    await route.stop()
    const key = route.data.credential
    if (!key) throw new Error('No credentials')
    const saved = await this.credentials.read(key)
    await this.refreshProtection()
    if (!saved) throw new Error('No credentials')
    let credential: WeixinCredentials | QQCredentials
    try { credential = JSON.parse(saved) } catch { throw new CredentialMissing() }
    if (!credential || typeof credential !== 'object' || (channel === 'weixin'
      ? !('owner' in credential) || credential.owner !== route.data.peer
      : !('appId' in credential))) {
      throw new CredentialMissing()
    }
    this.shutdown.signal.throwIfAborted()
    route.start(credential)
    delete this.blockedCredential[channel]
  }

  private async setEnabled(channel: Channel, enabled: boolean) {
    await this.store.update(state => { state[channel].enabled = enabled })
    this.retry[channel] = { next: 0, delay: 5000 }
    this.applyingSettings = true
    try { await this.orca.settings.set(channel === 'weixin' ? 'weixinAutoConnect' : 'qqAutoConnect', enabled) }
    finally { this.applyingSettings = false }
  }

  private canAutoStart(channel: Channel) {
    const route = this.routes[channel]
    return !this.shutdown.signal.aborted && route.data.enabled && Boolean(route.data.credential && route.data.bot) &&
      !route.data.expired && route.status().connection !== 'expired' && !route.status().running &&
      this.blockedCredential[channel] !== route.data.credential
  }

  private async autoStart(channel: Channel) {
    const route = this.routes[channel]
    if (!this.canAutoStart(channel) || !this.bots.some(bot => bot.id === route.data.bot)) return
    await this.startRoute(channel).catch(() => {})
    const retry = this.retry[channel]
    retry.next = Date.now() + retry.delay
    retry.delay = route.status().running ? 5000 : Math.min(retry.delay * 2, 60_000)
  }

  private async reconcile() {
    for (const channel of channels) {
      if (Date.now() >= this.retry[channel].next) await this.autoStart(channel)
    }
  }

  private scheduleRetry() {
    this.retryTimer = setTimeout(() => {
      this.pending = this.pending.then(async () => {
        if (this.shutdown.signal.aborted) return
        if (channels.some(channel => this.canAutoStart(channel) && Date.now() >= this.retry[channel].next)) {
          await this.refresh().catch(() => {})
          await this.reconcile()
        }
      }).catch(() => {}).finally(() => {
        if (!this.shutdown.signal.aborted) this.scheduleRetry()
      })
    }, 5000)
  }

  private async replace(channel: Channel, credentials?: WeixinCredentials | QQCredentials, signal?: AbortSignal, renew = false) {
    await this.exclusive(channel, () => this.replaceCredential(channel, credentials, signal, renew))
    delete this.blockedCredential[channel]
    await this.setEnabled(channel, Boolean(credentials))
    if (credentials) await this.autoStart(channel)
  }

  private async replaceCredential(channel: Channel, credentials?: WeixinCredentials | QQCredentials, signal?: AbortSignal, renew = false) {
    if (credentials) await this.requireCredentialStorage()
    const route = this.routes[channel]
    await route.stop()
    const old = route.data.credential
    const key = credentials ? `${channel}-${randomUUID()}` : ''
    if (credentials) await this.credentials.write(key, JSON.stringify(credentials))
    // Write a new secret before publishing its key. A crash leaves the prior
    // binding intact, or a fully committed new binding.
    let publishingKey = false
    try {
      await this.store.update(state => {
        signal?.throwIfAborted()
        if (channel === 'qq' && credentials && state.qq.credential) throw new Error('Unbind first')
        const data = state[channel]
        if (renew && (channel !== 'weixin' || !data.expired || !credentials ||
            !('owner' in credentials) || credentials.owner !== data.peer)) {
          throw new Error('Rescan with the original Weixin account')
        }
        publishingKey = true
        if (renew) {
          data.credential = key
          data.expired = false
          data.enabled = false
          data.context = data.cursor = ''
        } else {
          state[channel] = { ...emptyChannel(), credential: key, chatMode: data.chatMode,
            bot: credentials ? data.bot : '',
            peer: credentials && 'owner' in credentials ? credentials.owner : '' }
          if (channel === 'qq' && data.qqSettings?.sandbox) qqSettings(state.qq).sandbox = true
        }
        for (const id of Object.keys(state.chats)) {
          if (id.startsWith(`["${channel}",`) && JSON.parse(id).length === 3) {
            if (renew) {
              const [, , bot] = JSON.parse(id)
              state.chats[JSON.stringify([channel, key, bot])] = state.chats[id]
            }
            delete state.chats[id]
          }
        }
      })
    } catch (error) {
      // A disk error after rename can leave the new key referenced on disk.
      if (key && !publishingKey) {
        await this.credentials.delete(key).catch(() => { route.error('secret_cleanup_failed') })
      }
      throw error
    }
    if (old) await this.credentials.delete(old).catch(() => { route.error('secret_cleanup_failed') })
    await this.refreshProtection()

  }

  private beginQr() {
    const controller = new AbortController()
    const session: NonNullable<Bridge['qrSession']> = { controller, task: Promise.resolve() }
    this.qrSession = session
    const renew = this.routes.weixin.data.expired === true
    this.qr = { status: '正在请求二维码' }
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal])
    session.task = weixinLogin(new WeixinClient(), signal, qr => {
      this.qr = qr
      this.publish()
    }, verifySignal => new Promise((resolve, reject) => {
      const abort = () => { session.verify = undefined; reject(new Error('Verification cancelled')) }
      verifySignal.addEventListener('abort', abort, { once: true })
      if (verifySignal.aborted) return abort()
      session.verify = code => {
        verifySignal.removeEventListener('abort', abort)
        session.verify = undefined
        resolve(code)
      }
    })).then(async credentials => {
      signal.throwIfAborted()
      if (renew) {
        const bound = this.routes.weixin.data
        const saved = await this.credentials.read(bound.credential)
        if (!saved || credentials.owner !== bound.peer ||
            credentials.account !== (JSON.parse(saved) as WeixinCredentials).account) {
          this.qr = { status: '扫码账号与原绑定不一致，请换回原微信账号。' }
          return
        }
      }
      await this.replace('weixin', credentials, signal, renew)
      this.qr = { status: '微信已绑定，选定 Bot 后自动连接。' }
    }).catch(error => {
      this.qr = { status: signal.aborted ? '' : error instanceof CredentialMissing
        ? '读不到原凭据，请先解除绑定后重新绑定。'
        : error instanceof CredentialUnavailable
          ? '无法读取原凭据，请解锁 Orca 的系统密钥环后重试。'
          : error instanceof Error && error.message.startsWith('QQ QR login is unavailable.')
          ? '当前直装包不含 QQ 扫码组件。请手动填写 AppID 和 AppSecret，或在源码开发环境按 README 安装可选扫码组件。'
          : '扫码失败或已过期，请重新生成' }
      if (!signal.aborted) this.routes.weixin.error('qr_login_failed')
    }).finally(() => {
      if (this.qrSession === session) this.qrSession = undefined
      this.publish()
    })
  }

  private async cancelQr() {
    const session = this.qrSession
    session?.controller.abort()
    await session?.task
    this.qr = { status: '' }
  }

  private async bindQQ(credential: QQCredentials, signal: AbortSignal) {
    if (this.routes.qq.data.credential) throw new Error('Unbind first')
    await new QQClient(credential, fetch, this.routes.qq.data.qqSettings?.sandbox).gateway(signal)
    signal.throwIfAborted()
    await this.replace('qq', credential, signal)
  }

  private beginQQQr() {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal])
    const show = (qr: Snapshot['qqQr']) => {
      if (signal.aborted) return
      this.qqQr = qr
      this.publish()
    }
    show({ status: '正在请求 QQ 二维码…', active: true })
    const task = qqLogin(signal, qr => show({ ...qr, active: true })).then(async credential => {
      signal.throwIfAborted()
      show({ status: '已扫码，正在校验并保存凭据…', active: true })
      await this.bindQQ(credential, signal)
      show({ status: '' })
    }).catch(error => {
      show({ status: error instanceof QQScanTimeout
        ? '等待扫码超时，请重新生成二维码。'
        : error instanceof QQConnectorUnavailable
          ? '当前安装没有 QQ 扫码组件。可在下方手动填写 AppID 和 AppSecret；源码开发环境可按 README 安装可选扫码组件。'
        : 'QQ 扫码绑定失败，请重试。' })
    })
    const session = { controller, task }
    this.qqQrSession = session
    void task.finally(() => {
      if (this.qqQrSession === session) this.qqQrSession = undefined
    })
  }

  private async cancelQQQr() {
    const session = this.qqQrSession
    session?.controller.abort()
    await session?.task
    this.qqQr = { status: '' }
  }

  async rpc(request: Request): Promise<Response> {
    if (this.shutdown.signal.aborted) return { ok: false, error: 'worker_stopping' }
    if (request.command === 'health') return { ok: true, result: { ready: true } }
    if (request.command === 'status') return { ok: true, result: this.diagnostics() }
    if (request.command === 'receipt') {
      const data = this.store.read()[request.channel]
      const item = data.outbox.find(job => job.id === request.id)
      const receipt = data.receipts.find(row => row.id === request.id)
      if (!item && !receipt) return { ok: false, error: 'receipt_unknown' }
      return { ok: true, result: { id: request.id, status: item?.phase ?? receipt?.result } }
    }
    if (request.command !== 'send') return { ok: false, error: 'invalid_request' }
    const route = this.routes[request.channel]
    if (!route.status().running) return { ok: false, error: 'channel_stopped' }
    const response = await route.outbox.accept(request)
    this.publish()
    return response
  }
}
