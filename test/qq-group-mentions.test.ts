import { afterEach, expect, test, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQClient } from '../src/channels/qq/client.ts'
import { parseQQEvent, QQTransport } from '../src/channels/qq/gateway.ts'
import { ChannelRuntime } from '../src/core/channel-runtime.ts'
import { StateStore } from '../src/core/persistence.ts'
import type { BotRuntime } from '../src/core/bot-runtime.ts'

const self = 'A'.repeat(32)
const other = 'B'.repeat(32)
const group = 'fixture-group-000000'
const author = { member_openid: 'fixture-member-0000' }
const packet = (content: string, mentions?: unknown) => ({
  t: 'GROUP_MESSAGE_CREATE',
  d: { id: 'message-1', group_openid: group, author, content, mentions }
})
const tagged = [{ member_openid: self, is_you: true }]
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

test('full group dispatch uses QQ self metadata and removes only our own tags', () => {
  expect(parseQQEvent(packet(`<@${self}> /status`, tagged))).toMatchObject({ mentioned: true, text: '/status' })
  expect(parseQQEvent(packet(`<@${other}> 你好<@!${self}>`, tagged))).toMatchObject({
    mentioned: true, text: `<@${other}> 你好`, wireId: 'message-1'
  })
  for (const p of [packet('hi'), packet('<@all>', [{ scope: 'all', is_you: true }]),
    packet(`<@${other}> hi`, [{ member_openid: other, is_you: false }]), packet('/status', [null, { is_you: 'true' }])]) {
    expect(parseQQEvent(p)?.mentioned).toBe(false)
  }
  const loop = packet(`<@${self}> hi`, tagged)
  expect(parseQQEvent({ ...loop, d: { ...loop.d, author: { ...author, bot: true } } })).toBeUndefined()
  expect(parseQQEvent({ ...packet('<@!1234> hi'), t: 'GROUP_AT_MESSAGE_CREATE' })).toMatchObject({ mentioned: true, text: 'hi' })
  expect(parseQQEvent({ t: 'C2C_MESSAGE_CREATE', d: { id: 'dm', author: { user_openid: self }, content: '<@1234> hi' } })?.text).toBe('<@1234> hi')
})

test('gateway matches the exact bot_state identity per group, caches it, and fails closed', async () => {
  const client = new QQClient({ appId: 'fixture', secret: 'fixture' })
  const api = vi.spyOn(client, 'api').mockResolvedValueOnce({ member_openid: self })
    .mockResolvedValueOnce({ member_openid: other }).mockRejectedValueOnce(new Error('offline'))
  const socket = Object.assign(new EventTarget(), { send() {}, close() {} })
  const admit = vi.fn(async () => {})
  const transport = new QQTransport(client, admit, vi.fn(), () => socket as unknown as WebSocket)
  const controller = new AbortController()
  const done = transport.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', controller.signal)
  const receive = (frame: object) => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  try {
    receive({ op: 10, d: { heartbeat_interval: 10000 } })
    receive({ op: 0, t: 'READY', d: { session_id: 'test' } })
    const messages = ['hello', `<@${other}> 7+5`, `<@${self}> 7+5`, `<@${self}> 7+5`, `<@${self}> 7+5`]
    for (const [i, text] of messages.entries()) {
      const p = packet(text)
      receive({ ...p, op: 0, s: i + 1, d: { ...p.d, id: String(i), group_openid: i < 3 ? group : group + i } })
    }
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(5))
    expect(api.mock.calls.map(args => args[0])).toEqual([group, group + 3, group + 4].map(id => '/v2/groups/' + id + '/bot_state'))
    expect(admit).toHaveBeenNthCalledWith(3, expect.objectContaining({ mentioned: true, text: '7+5' }))
    for (const n of [1, 2, 4, 5]) expect(admit).toHaveBeenNthCalledWith(n, expect.objectContaining({ mentioned: false }))
  } finally {
    controller.abort()
    await done
  }
})

test('authorizing a discovered group replays only mentions with a usable wire reply ID, once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qq-group-')); dirs.push(dir)
  const store = await StateStore.open(join(dir, 'private', 'state.json'))
  await store.update(state => { state.qq.bot = 'bot'; state.qq.peer = 'owner' })
  const route = new ChannelRuntime('qq', store, {} as BotRuntime, dir, () => {})
  const mention = parseQQEvent(packet(`<@${self}> /status`, tagged))!
  const ordinary = { ...parseQQEvent(packet('hello'))!, id: 'ordinary' }
  await route.admit([ordinary, mention])
  expect(store.read().qq.pending.map(row => row.id)).toEqual([mention.id])
  await store.update(state => {
    state.qq.pending.push(ordinary, { ...mention, id: 'expired', at: 1 })
  })
  await route.authorizeQQ(mention.id)
  await route.admit([ordinary, mention])
  const data = store.read().qq
  expect(data.inbox.map(item => item.event.text)).toEqual(['/status'])
  expect(data.replies).toMatchObject([{ id: mention.id, wireId: 'message-1', group, seq: 0 }])
  expect(data.qqSettings?.groups[group].history.map(row => row.text)).toEqual(['hello'])

  await store.update(state => { state.qq.qqSettings!.groups[group].enabled = false })
  await route.admit([{ ...mention, id: 'disabled' }])
  expect(store.read().qq.pending).toHaveLength(0)
  expect(store.read().qq.inbox).toHaveLength(1)
  expect(store.read().qq.replies).toHaveLength(1)
})
