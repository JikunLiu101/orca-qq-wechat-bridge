import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { diskWait, rpcStatePath, rpcTempRoot } from './helpers/platform.ts'
import { assertWindowsPipeState, windowsPrivate } from '../src/core/platform.ts'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { OutboundRpc, Outbox, parseRequest, queueJob, rpcRequest } from '../src/core/outbound-rpc.ts'
import { emptyState, privateDirectory, QUEUE_LIMIT, recoverChannel, saveState, StateStore } from '../src/core/persistence.ts'

const directories: string[] = []
async function temp() {
  const root = await mkdtemp(join(rpcTempRoot, 'oim-'))
  directories.push(root)
  const path = join(root, 'state')
  await privateDirectory(path)
  return path
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

test('file sends through the local RPC queue only files inside outbox', async () => {
  const dir = await temp()
  const path = rpcStatePath(dir)
  const directory = join(dir, 'outbox')
  await privateDirectory(directory)
  const valid = join(directory, 'report.txt')
  const outside = join(dir, 'private.txt')
  await writeFile(valid, 'report')
  await writeFile(outside, 'private')
  await symlink(dir, join(directory, 'escape'), 'junction')
  const state = emptyState()
  Object.assign(state.weixin, { enabled: true, outboundAllowed: true, peer: 'owner' })
  const store = new StateStore(join(dir, 'state.json'), state)
  const queue = new Outbox(store, 'weixin', () => 1, vi.fn(), vi.fn(), directory)
  const server = new OutboundRpc(path, async request => request.command === 'send'
    ? queue.accept(request) : { ok: false, error: 'invalid_request' })
  await server.start()
  try {
    const send = (file: string) => rpcRequest(path,
      { command: 'send', channel: 'weixin', peer: 'owner', text: '', filePaths: [file] })
    await expect(send(valid)).resolves.toMatchObject({ ok: true, result: { status: 'queued' } })
    for (const invalid of [outside, join(directory, 'escape', 'private.txt')]) {
      await expect(send(invalid)).resolves.toEqual({ ok: false, error: 'invalid_attachment' })
    }
    expect(store.read().weixin.outbox.map(job => job.files)).toEqual([[valid]])
  } finally {
    await server.stop()
  }
})

test('RPC uses a private socket, rejects a second worker, and admits sends into a persistent bounded queue', async () => {
  const dir = await temp()
  const file = join(dir, 'state.json')
  const path = rpcStatePath(dir)
  const store = await StateStore.open(file)
  await store.update(state => {
    Object.assign(state.weixin, { enabled: true, outboundAllowed: true, peer: 'private-owner' })
  })
  const queue = new Outbox(store, 'weixin', () => 1, vi.fn(), vi.fn())
  const server = new OutboundRpc(path, async request => request.command === 'send'
    ? queue.accept(request) : { ok: true, result: { ready: true } })
  await server.start()
  try {
    if (process.platform === 'win32') {
      await expect(windowsPrivate(dir)).resolves.toBeUndefined()
      await expect(assertWindowsPipeState(path)).resolves.toBeUndefined()
    } else {
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(path)).mode & 0o777).toBe(0o600)
    }
    const duplicate = new OutboundRpc(path, async () => ({ ok: true, result: {} }))
    await expect(duplicate.start()).rejects.toThrow()
    expect(await rpcRequest(path, { command: 'health' })).toEqual({ ok: true, result: { ready: true } })
    const request = { command: 'send', channel: 'weixin', peer: 'owner', text: 'test', filePaths: [] } as const
    const response = await rpcRequest(path, { ...request, filePaths: [] })
    expect(response).toMatchObject({ ok: true, result: { status: 'queued' } })
    expect(JSON.stringify(response)).not.toContain('private-owner')
    expect((await StateStore.open(file)).read().weixin.outbox).toHaveLength(1)
    await store.update(state => { state.weixin.outbox = Array.from({ length: QUEUE_LIMIT }, () => queueJob('private-owner', 'q', [])) })
    expect(await rpcRequest(path, { ...request, filePaths: [] })).toEqual({ ok: false, error: 'outbound_queue_full' })
    expect(() => parseRequest({ ...request, filePaths: ['../relative'] })).toThrow('invalid_request')
    expect(() => parseRequest({ ...request, peer: 'different-target' })).toThrow('invalid_request')
  } finally {
    await server.stop()
  }
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('durable recovery keeps pending work, resumes iLink at its next part, and journals ambiguous QQ sends', async () => {
  const dir = await temp()
  const path = join(dir, 'state.json')
  const state = emptyState()
  const wx = { ...queueJob('wx-owner', 'text', []), next: 1, phase: 'sending' as const }
  const qq = { ...queueJob('qq-owner', 'text', []), phase: 'sending' as const }
  const pendingQQ = queueJob('qq-owner', 'next', [])
  const store = new StateStore(path, state)
  await store.update(draft => {
    draft.weixin.peer = 'wx-owner'
    draft.weixin.outbox = [wx]
    draft.weixin.cursor = 'cursor-1'
    draft.weixin.inbox = [{ bot: 'test', event: {
      id: 'inbound', at: 0, peer: 'wx-owner', text: 'pending turn', media: []
    }, operation: { id: 'operation', sessionId: 'chat', prompt: 'pending turn', requestId: 'request-id' } }]
    draft.qq.outbox = [qq, pendingQQ]
  })
  const resumed = await StateStore.open(path)
  await resumed.update(draft => { recoverChannel(draft, 'weixin'); recoverChannel(draft, 'qq') })
  expect(resumed.read().weixin).toMatchObject({
    cursor: 'cursor-1', seen: [], inbox: [{ operation: { id: 'operation', requestId: 'request-id' } }], outbox: [wx]
  })
  expect(resumed.read().qq).toMatchObject({ outbox: [pendingQQ], receipts: [{ id: qq.id, result: 'uncertain' }] })
  const send = vi.fn().mockResolvedValue(undefined)
  const changed = vi.fn()
  const controller = new AbortController()
  const queue = new Outbox(resumed, 'weixin', () => 3, send, changed)
  queue.start(controller.signal)
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('sent'), diskWait)
  controller.abort()
  await queue.stop()
  expect(send.mock.calls.map(([job]) => job.next)).toEqual([1, 2])
  expect((await StateStore.open(path)).read().weixin.receipts).toEqual([{ id: wx.id, result: 'sent' }])
  if (process.platform === 'win32') await expect(windowsPrivate(path)).resolves.toBeUndefined()
  else expect((await stat(path)).mode & 0o777).toBe(0o600)
})

test('serialized state updates retain both channels and malformed state fails closed', async () => {
  const dir = await temp()
  const path = join(dir, 'state.json')
  const store = await StateStore.open(path)
  await Promise.all([
    store.update(draft => { draft.weixin.cursor = 'wx' }),
    store.update(draft => { draft.qq.replies = [{ id: 'qq', at: 10, seq: 2 }] })
  ])
  const state = JSON.parse(await readFile(path, 'utf8'))
  expect(state.weixin.cursor).toBe('wx')
  expect(state.qq.replies[0].seq).toBe(2)
  await writeFile(path, '{broken')
  await expect(StateStore.open(path)).rejects.toThrow(SyntaxError)
  expect(await readFile(path, 'utf8')).toBe('{broken')
})

test('new state enables local CLI sends while legacy explicit false remains disabled', async () => {
  const dir = await temp()
  const fresh = await StateStore.open(join(dir, 'fresh.json'))
  expect(fresh.read().weixin.outboundAllowed).toBe(true)
  expect(fresh.read().qq.outboundAllowed).toBe(true)

  const legacyPath = join(dir, 'legacy.json')
  const legacy = emptyState()
  const { outboundAllowed: _wx, ...legacyWeixin } = legacy.weixin
  const { outboundAllowed: _qq, ...legacyQQ } = legacy.qq
  await saveState(legacyPath, { ...legacy, weixin: legacyWeixin, qq: legacyQQ })
  const normalized = await StateStore.open(legacyPath)
  expect(normalized.read().weixin.outboundAllowed).toBe(true)
  expect(normalized.read().qq.outboundAllowed).toBe(true)

  const explicitPath = join(dir, 'explicit.json')
  await saveState(explicitPath, { ...legacy, weixin: { ...legacy.weixin, outboundAllowed: false } })
  const explicit = await StateStore.open(explicitPath)
  expect(explicit.read().weixin.outboundAllowed).toBe(false)
  expect(explicit.read().qq.outboundAllowed).toBe(true)
})

test('QQ RPC freezes the latest eligible anchor when accepting, before later messages arrive', async () => {
  const dir = await temp()
  const path = join(dir, 'state.json')
  const store = await StateStore.open(path)
  await store.update(state => {
    Object.assign(state.qq, {
      enabled: true, outboundAllowed: true, peer: 'private-owner',
      replies: [{ id: 'first', at: Date.now() - 1000, seq: 0 }]
    })
  })
  const request = { command: 'send' as const, channel: 'qq' as const, peer: 'owner' as const, text: 'queued', filePaths: [] }
  const queue = new Outbox(store, 'qq', () => 1, vi.fn(), vi.fn())
  expect(await queue.accept(request)).toMatchObject({ ok: true })
  await store.update(state => { state.qq.replies.push({ id: 'next', at: Date.now(), seq: 4 }) })
  expect((await StateStore.open(path)).read().qq.outbox[0].replyId).toBe('first')
  expect(await queue.accept(request)).toEqual({ ok: false, error: 'qq_passive_reply_unavailable' })
})
