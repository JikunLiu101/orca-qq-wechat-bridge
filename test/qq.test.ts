import { afterEach, expect, test, vi } from 'vitest'
import { QQClient } from '../src/channels/qq/client.ts'
import { QQToken } from '../src/channels/qq/token.ts'
import { C2C_INTENT, QQTransport, parseQQEvent } from '../src/channels/qq/gateway.ts'
import { nextMsgSeq, PASSIVE_WINDOW_SECONDS, reserveReply } from '../src/channels/qq/policy.ts'
import { sendQQPart } from '../src/channels/qq/send.ts'

const credentials = { appId: '12345678', secret: 'fixture-app-secret' }
const signal = () => new AbortController().signal
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const tokenResponse = (token: string) => json({ access_token: token, expires_in: '3600' })
afterEach(() => vi.useRealTimers())

test('token requests coalesce, reuse cached values, and refresh a rejected token only once', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse('token-a')).mockResolvedValueOnce(tokenResponse('token-b'))
  const token = new QQToken(credentials, fetcher, () => 1000)
  expect(await Promise.all([token.get(signal()), token.get(signal()), token.get(signal())])).toEqual(['token-a', 'token-a', 'token-a'])
  expect(await Promise.all([token.get(signal(), 'token-a'), token.get(signal(), 'token-a')])).toEqual(['token-b', 'token-b'])
  expect(await token.get(signal(), 'token-a')).toBe('token-b')
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ appId: credentials.appId, clientSecret: credentials.secret })
})

test('gateway HTTP auth rejection refreshes before retrying, and the gateway URL is constrained', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(tokenResponse('a'))
    .mockResolvedValueOnce(json({}, 401))
    .mockResolvedValueOnce(tokenResponse('b'))
    .mockResolvedValueOnce(json({ url: 'wss://gateway.sgroup.qq.com/websocket' }))
    .mockResolvedValueOnce(json({ url: 'wss://bad.test/websocket' }))
  const client = new QQClient(credentials, fetcher)
  expect((await client.gateway(signal())).hostname).toBe('gateway.sgroup.qq.com')
  expect(fetcher.mock.calls[3][1]?.headers).toMatchObject({ Authorization: 'QQBot b' })
  await expect(client.gateway(signal())).rejects.toThrow('Service URL refused')
})

class FakeSocket extends EventTarget {
  sent: any[] = []
  send(value: string) { this.sent.push(JSON.parse(value)) }
  close() {}
  receive(value: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
}

test('Gateway Hello, Identify, heartbeats, ACK and Resume survive asynchronous inbound handling', async () => {
  vi.useFakeTimers()
  const sockets = [new FakeSocket(), new FakeSocket()]
  const create = vi.fn().mockReturnValueOnce(sockets[0]).mockReturnValueOnce(sockets[1])
  const gate = Promise.withResolvers<void>()
  const admit = vi.fn().mockReturnValue(gate.promise)
  const status = vi.fn()
  const transport = new QQTransport(new QQClient(credentials), admit, status, create)
  const url = new URL('wss://gateway.sgroup.qq.com')
  const first = transport.connect(url, 'fixture', signal())
  sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  expect(sockets[0].sent[0]).toEqual({ op: 2, d: { token: 'QQBot fixture', intents: C2C_INTENT, shard: [0, 1] } })
  sockets[0].receive({ op: 0, t: 'READY', s: 10, d: { session_id: 'fake-session' } })
  sockets[0].receive({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 11,
    d: { id: 'msg', author: { user_openid: 'fixture-peer-00000000' }, content: 'message' } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(admit).toHaveBeenCalledTimes(1)
  expect(sockets[0].sent.at(-1)).toEqual({ op: 1, d: 10 })
  sockets[0].receive({ op: 11 })
  gate.resolve()
  await vi.advanceTimersByTimeAsync(1000)
  expect(sockets[0].sent.at(-1)).toEqual({ op: 1, d: 11 })
  sockets[0].receive({ op: 7 })
  await expect(first).resolves.toMatchObject({ ready: true })

  const second = transport.connect(url, 'fixture', signal())
  sockets[1].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  expect(sockets[1].sent[0]).toEqual({ op: 6, d: { token: 'QQBot fixture', session_id: 'fake-session', seq: 11 } })
  sockets[1].receive({ op: 0, t: 'RESUMED', s: 12, d: {} })
  await vi.advanceTimersByTimeAsync(2000)
  await expect(second).resolves.toMatchObject({ ready: true })
  expect(status).toHaveBeenCalledTimes(2)
})

test('group mentions are retained as explicit discovery candidates before authorization', () => {
  expect(parseQQEvent({ t: 'GROUP_AT_MESSAGE_CREATE', d: {
    id: 'group-msg', group_openid: 'fixture-group-000000',
    author: { member_openid: 'fixture-member-0000' }, content: 'hello'
  }})).toMatchObject({ peer: 'fixture-member-0000', group: 'fixture-group-000000', mentioned: true })
})

test('passive replies stop at exactly 55 minutes or after four reservations; payload keeps msg_id and msg_seq', async () => {
  expect(PASSIVE_WINDOW_SECONDS).toBe(3300)
  expect(nextMsgSeq(3, 100, 3399.999)).toBe(4)
  expect(() => nextMsgSeq(0, 100, 3400)).toThrow('expired')
  expect(() => nextMsgSeq(4, 100, 101)).toThrow('limit')
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse('a')).mockResolvedValueOnce(json({ id: 'receipt' }))
  const reserve = vi.fn().mockResolvedValue({ id: 'inbound-message', seq: 4, at: 100 })
  await sendQQPart(new QQClient(credentials, fetcher), {
    id: 'job', next: 0, files: [], text: 'hello', peer: 'fixture-peer-00000000', phase: 'queued'
  }, signal(), reserve)
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
    msg_type: 0, content: 'hello', msg_id: 'inbound-message', msg_seq: 4
  })
  expect(reserve).toHaveBeenCalledTimes(1)
})

test('an earlier turn and a later turn reserve independent seq for their persisted reply anchors', () => {
  const replies = [{ id: 'earlier', at: 100_000, seq: 1 }, { id: 'later', at: 120_000, seq: 0 }]
  expect(reserveReply(replies, 'earlier', 130_000)).toEqual({ id: 'earlier', at: 100_000, seq: 2 })
  expect(reserveReply(replies, 'later', 130_000)).toEqual({ id: 'later', at: 120_000, seq: 1 })
  expect(reserveReply(replies, 'earlier', 130_000).seq).toBe(3)
  expect(() => reserveReply(replies, 'forgotten', 130_000)).toThrow('unavailable')
})
