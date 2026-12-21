import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { diskWait, rpcStatePath, rpcTempRoot } from './helpers/platform.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { weixinLogin } from '../src/channels/weixin/login.ts'
import { qqLogin, QQConnectorUnavailable } from '../src/channels/qq/login.ts'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { BotRuntime } from '../src/core/bot-runtime.ts'
import { ChannelRuntime } from '../src/core/channel-runtime.ts'
import { WeixinTransport } from '../src/channels/weixin/transport.ts'
import { QQTransport } from '../src/channels/qq/gateway.ts'
import type { Snapshot } from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'

const { dataDirectory, connector, loadConnector } = vi.hoisted(() => ({
  dataDirectory: vi.fn<() => string>(), connector: vi.fn(), loadConnector: vi.fn()
}))
vi.mock(import('../src/core/persistence.ts'), async original => ({
  ...await original(), dataDirectory, socketPath: () => rpcStatePath(dataDirectory())
}))
vi.mock(import('../src/channels/qq/connector.ts'), () => ({ loadQQConnector: loadConnector }))
vi.mock(import('../src/channels/weixin/login.ts'), () => ({ weixinLogin: vi.fn() }))
const loginWeixin = vi.mocked(weixinLogin)
const credentials = { appId: '12345678', appSecret: 'fixture-app-secret' }

test('QQ QR reports an actionable message when its optional connector is missing', async () => {
  const load = async () => { throw new Error('module not found') }
  await expect(qqLogin(new AbortController().signal, () => {}, load))
    .rejects.toBeInstanceOf(QQConnectorUnavailable)
})

let root: string
let directory: string
let panel: (action: object) => Promise<{ ok: boolean; snapshot: Snapshot }>
let secrets: Map<string, string>
let setSecret: (key: string, value: string) => Promise<void>
let nativeSettings: Record<string, unknown>
let settingsChanged: (() => void) | undefined
let keyringReady: boolean
let secretReads: ReturnType<typeof vi.fn<(key: string) => string | undefined>>
const update = (action: string, extra = {}) => panel({ channel: 'qq', action, ...extra })
const snapshot = async () => (await update('snapshot')).snapshot
const callbacks = () => connector.mock.lastCall![0]

beforeEach(async () => {
  vi.useFakeTimers()
  root = await mkdtemp(join(rpcTempRoot, 'orca-qq-login-'))
  directory = join(root, 'state')
  dataDirectory.mockReturnValue(directory)
  connector.mockReset().mockReturnValue(() => {})
  loadConnector.mockReset().mockResolvedValue({ startQrConnect: connector })
  loginWeixin.mockReset()
  secrets = new Map()
  keyringReady = true
  secretReads = vi.fn((key: string) => secrets.get(key))
  setSecret = async (key, value) => { secrets.set(key, value) }
  nativeSettings = {}
  const listen = (signal: AbortSignal) => new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  vi.spyOn(WeixinTransport.prototype, 'run').mockImplementation(listen)
  vi.spyOn(QQTransport.prototype, 'run').mockImplementation(listen)
  vi.spyOn(BotRuntime.prototype, 'bots').mockResolvedValue([
    { id: 'qq-bot', name: 'QQ Bot', agent: 'fixture', worktree: 'qq-worktree' },
    { id: 'wx-bot', name: 'Weixin Bot', agent: 'fixture', worktree: 'wx-worktree' }
  ])
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'https://bots.qq.com/app/getAppAccessToken') {
      return Response.json({ access_token: 'fixture-token', expires_in: 3600 })
    }
    if (url === 'https://api.sgroup.qq.com/gateway') {
      return Response.json({ url: 'wss://gateway.sgroup.qq.com/websocket' })
    }
    throw new Error('Unexpected fetch')
  }))
  await activate({
    host: { call: async () => ({ status: keyringReady ? 'os-keyring' : 'unavailable' }) },
    panels: { handle: (_name: string, handler: typeof panel) => { panel = handler }, post: vi.fn() },
    commands: { register: vi.fn() },
    settings: {
      get: async () => nativeSettings,
      set: async (key: string, value: unknown) => { nativeSettings[key] = value },
      onDidChange: (handler: () => void) => { settingsChanged = handler; return { dispose: vi.fn() } }
    },
    secrets: {
      set: (key: string, value: string) => setSecret(key, value),
      get: (key: string) => secretReads(key),
      delete: async (key: string) => { secrets.delete(key) }
    }
  } as unknown as OrcaWorkerApi)
})

test('native settings migrate old preferences and drive QQ global and sandbox settings', async () => {
  expect(nativeSettings).toEqual({
    weixinAutoConnect: false, qqAutoConnect: false, qqGroupsEnabled: false, qqSandbox: false
  })
  nativeSettings.qqGroupsEnabled = true
  nativeSettings.qqSandbox = true
  settingsChanged?.()
  await vi.waitFor(async () => {
    const qqOptions = (await snapshot()).qqOptions
    expect(qqOptions?.groupsEnabled).toBe(true)
    expect(qqOptions?.sandbox).toBe(true)
  }, diskWait)
})

afterEach(async () => {
  await deactivate()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

test('explicit QQ action generates a PNG and saves only the chosen QQ credentials to the keyring', async () => {
  expect(connector).not.toHaveBeenCalled()
  await update('select', { bot: 'qq-bot' })
  await update('select', { channel: 'weixin', bot: 'wx-bot' })
  expect((await update('generate')).ok).toBe(true)
  expect(connector.mock.lastCall?.[1]).toEqual({
    displayQrCodeToConsole: false, signal: expect.any(AbortSignal)
  })
  callbacks().onQrDisplayed?.('https://example.invalid/first')
  const before = await snapshot()
  expect(Buffer.from(before.qqQr.png!, 'base64').subarray(0, 8))
    .toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  expect(before.qr).toEqual({ status: '' })
  callbacks().onQrExpired?.()
  expect((await snapshot()).qqQr).toMatchObject({ active: true, status: '二维码已过期，正在刷新…' })
  expect((await snapshot()).qqQr.png).toBeUndefined()
  callbacks().onQrDisplayed?.('https://example.invalid/second')
  expect((await snapshot()).qqQr.png).not.toBe(before.qqQr.png)
  callbacks().onSuccess([credentials])
  await vi.waitFor(async () => expect((await snapshot()).channels.qq.running).toBe(true), diskWait)
  const after = await snapshot()
  expect(after.channels.qq).toMatchObject({ paired: false, running: true })
  expect(after.selected).toEqual({ qq: 'qq-bot', weixin: 'wx-bot' })
  expect([...secrets.values()].map(value => JSON.parse(value))).toEqual([
    { appId: credentials.appId, secret: credentials.appSecret }
  ])
  for (const text of [JSON.stringify(after), await readFile(join(directory, 'state.json'), 'utf8')]) {
    expect(text).not.toContain(credentials.appId)
    expect(text).not.toContain(credentials.appSecret)
  }
  expect((await update('generate')).ok).toBe(false)
  await update('cancel')
  expect(secrets.size).toBe(1)
})

test('cancelled, expired and failed sessions cannot save late results; manual fallback wins', async () => {
  vi.useFakeTimers()
  await update('generate')
  const cancelled = callbacks()
  const cancelSignal = connector.mock.lastCall?.[1]?.signal
  await update('cancel')
  expect(cancelSignal?.aborted).toBe(true)
  cancelled.onQrDisplayed?.('https://example.invalid/stale')
  cancelled.onSuccess([credentials])
  expect((await snapshot()).qqQr).toEqual({ status: '' })

  await update('generate')
  const expired = callbacks()
  await vi.advanceTimersByTimeAsync(8 * 60_000)
  expect((await snapshot()).qqQr).toEqual({ status: '等待扫码超时，请重新生成二维码。' })
  expired.onSuccess([credentials])
  expect(secrets.size).toBe(0)

  await update('generate')
  callbacks().onFailure(new Error(credentials.appSecret))
  await vi.advanceTimersByTimeAsync(0)
  expect((await snapshot()).qqQr).toEqual({ status: 'QQ 扫码绑定失败，请重试。' })

  await update('generate')
  const replaced = callbacks()
  expect((await update('configure', { appId: '87654321', secret: 'manual-secret' })).ok).toBe(true)
  replaced.onSuccess([credentials])
  expect([...secrets.values()].map(value => JSON.parse(value))).toEqual([
    { appId: '87654321', secret: 'manual-secret' }
  ])
  expect((await snapshot()).channels.qq.credentialSaved).toBe(true)
})

test('panel shows manual setup guidance only for a missing optional connector', async () => {
  loadConnector.mockRejectedValueOnce(new Error('MODULE_NOT_FOUND'))
  await update('generate')
  await vi.waitFor(async () => {
    expect((await snapshot()).qqQr.status).toContain('手动填写 AppID 和 AppSecret')
  }, diskWait)

  connector.mockImplementationOnce((callbacks: { onFailure: () => void }) => {
    queueMicrotask(callbacks.onFailure)
    return () => {}
  })
  loadConnector.mockResolvedValueOnce({ startQrConnect: connector })
  await update('generate')
  await vi.waitFor(async () => {
    expect((await snapshot()).qqQr.status).toBe('QQ 扫码绑定失败，请重试。')
  }, diskWait)
})

test('cancel during keyring save discards the new key before the state can reference it', async () => {
  const entered = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const save = setSecret
  setSecret = async (key, value) => {
    await save(key, value)
    entered.resolve(key)
    await release.promise
  }
  await update('generate')
  callbacks().onSuccess([credentials])
  const key = await entered.promise
  const cancel = update('cancel')
  await Promise.resolve()
  release.resolve()
  expect((await cancel).ok).toBe(true)
  expect(secrets.has(key)).toBe(false)
  expect((await snapshot()).channels.qq.credentialSaved).toBe(false)
})

test('Weixin QR replacement preserves the selected Bot, starts automatically and survives refresh', async () => {
  loginWeixin.mockResolvedValue({ owner: 'fixture-owner', account: 'fixture-account',
    token: 'fixture-token', base: 'https://ilinkai.weixin.qq.com' })
  await vi.waitFor(async () => expect((await snapshot()).botOptions).toHaveLength(2), diskWait)
  await update('select', { channel: 'weixin', bot: 'wx-bot' })
  await panel({ channel: 'weixin', action: 'generate' })
  await vi.waitFor(async () => expect((await snapshot()).channels.weixin.running).toBe(true), diskWait)
  const result = await snapshot()
  expect(result.qr.status).toBe('微信已绑定，选定 Bot 后自动连接。')
  expect(result.selected.weixin).toBe('wx-bot')
  await update('refresh')
  expect((await snapshot()).selected.weixin).toBe('wx-bot')
  expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).weixin.bot).toBe('wx-bot')
  expect(loginWeixin).toHaveBeenCalledOnce()
})

test('selecting a Bot with saved credentials starts immediately and clears manual stop', async () => {
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  expect((await snapshot()).channels.qq.running).toBe(false)
  await update('select', { bot: 'qq-bot' })
  expect((await snapshot()).channels.qq.running).toBe(true)
  await update('stop')
  await vi.advanceTimersByTimeAsync(120_000)
  expect((await snapshot()).channels.qq.running).toBe(false)
  expect(nativeSettings.qqAutoConnect).toBe(false)
  await update('select', { bot: 'qq-bot' })
  expect((await snapshot()).channels.qq.running).toBe(true)
  expect(nativeSettings.qqAutoConnect).toBe(true)
})

test('locked keyring is retried after unlock without manual Start', async () => {
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  keyringReady = false
  await update('select', { bot: 'qq-bot' })
  expect((await snapshot()).channels.qq).toMatchObject({ running: false,
    lastError: { code: 'saved_credential_unlock_required' } })
  keyringReady = true
  await vi.advanceTimersByTimeAsync(5000)
  await vi.waitFor(async () => expect((await snapshot()).channels.qq.running).toBe(true), diskWait)
})

test('QQ manual credential validation starts an already selected Bot', async () => {
  await update('select', { bot: 'qq-bot' })
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  expect((await snapshot()).channels.qq.running).toBe(true)
  expect(nativeSettings.qqAutoConnect).toBe(true)
})

test('transient credential errors back off instead of retrying every tick', async () => {
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  secretReads.mockImplementation(() => { throw new Error('keyring temporarily unavailable') })
  await update('select', { bot: 'qq-bot' })
  expect(secretReads).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5000)
  await update('refresh')
  expect(secretReads).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(5000)
  await update('refresh')
  expect(secretReads).toHaveBeenCalledTimes(2)
  secretReads.mockImplementation(key => secrets.get(key))
  await vi.advanceTimersByTimeAsync(5000)
  await update('refresh')
  expect((await snapshot()).channels.qq.running).toBe(true)
})

test('manual Stop while waiting for keyring prevents later automatic restart', async () => {
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  keyringReady = false
  await update('select', { bot: 'qq-bot' })
  await update('stop')
  keyringReady = true
  secretReads.mockClear()
  await vi.advanceTimersByTimeAsync(120_000)
  await update('refresh') // drains the worker action queue
  expect((await snapshot()).channels.qq.running).toBe(false)
  expect(secretReads).not.toHaveBeenCalled()
})

test('confirmed missing credentials stop retrying until rebound', async () => {
  await update('configure', { appId: '12345678', secret: 'manual-secret' })
  secrets.clear()
  await update('select', { bot: 'qq-bot' })
  expect((await snapshot()).channels.qq.lastError?.code).toBe('saved_credential_missing')
  secretReads.mockClear()
  await vi.advanceTimersByTimeAsync(180_000)
  await update('refresh')
  expect(secretReads).not.toHaveBeenCalled()
  expect((await snapshot()).channels.qq.running).toBe(false)
})

test.each(['weixin', 'qq'] as const)('expired %s connection does not retry credentials', async channel => {
  if (channel === 'qq') await update('configure', { appId: '12345678', secret: 'manual-secret' })
  else {
    loginWeixin.mockResolvedValue({ owner: 'fixture-owner', account: 'fixture-account',
      token: 'fixture-token', base: 'https://ilinkai.weixin.qq.com' })
    await update('generate', { channel })
    await vi.waitFor(async () => expect((await snapshot()).channels.weixin.credentialSaved).toBe(true), diskWait)
  }
  const original = ChannelRuntime.prototype.status
  vi.spyOn(ChannelRuntime.prototype, 'status').mockImplementation(function (this: ChannelRuntime) {
    return { ...original.call(this), ...(this.channel === channel ? { connection: 'expired' as const } : {}) }
  })
  await update('select', { channel, bot: 'qq-bot' })
  secretReads.mockClear()
  await vi.advanceTimersByTimeAsync(180_000)
  await update('refresh')
  expect(secretReads).not.toHaveBeenCalled()
})

test('Bot selection during Weixin credential save is preserved atomically', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const save = setSecret
  setSecret = async (key, value) => { await save(key, value); entered.resolve(); await release.promise }
  loginWeixin.mockResolvedValue({ owner: 'fixture-owner', account: 'fixture-account',
    token: 'fixture-token', base: 'https://ilinkai.weixin.qq.com' })
  await panel({ channel: 'weixin', action: 'generate' })
  await entered.promise
  const selection = update('select', { channel: 'weixin', bot: 'wx-bot' })
  await vi.waitFor(async () => expect((await snapshot()).selected.weixin).toBe('wx-bot'), diskWait)
  release.resolve()
  expect((await selection).ok).toBe(true)
  await vi.waitFor(async () => expect((await snapshot()).channels.weixin.running).toBe(true), diskWait)
  expect((await snapshot()).selected.weixin).toBe('wx-bot')
})
