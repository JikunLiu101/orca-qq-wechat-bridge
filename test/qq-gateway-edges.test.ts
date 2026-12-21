import { afterEach, expect, test, vi } from 'vitest'
import { QQClient } from '../src/channels/qq/client.ts'
import { QQTransport } from '../src/channels/qq/gateway.ts'
const credentials = { appId: '12345678', secret: 'fixture-app-secret' }
const signal = () => new AbortController().signal
class Socket extends EventTarget {
  sent: any[] = []
  send(value: string) { this.sent.push(JSON.parse(value)) }
  close() {}
  receive(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
  closeWith(code: number) { this.dispatchEvent(Object.assign(new Event('close'), { code })) }
}
afterEach(() => vi.useRealTimers())
test('heartbeat without ACK and malformed packets end the connection', async () => {
  vi.useRealTimers()
  const socket = new Socket()
  const transport = new QQTransport(new QQClient(credentials), vi.fn(), vi.fn(), () => socket as any)
  const connecting = transport.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', signal())
  socket.receive({ op: 10, d: { heartbeat_interval: 1 } })
  await new Promise(resolve => setTimeout(resolve, 20))
  await expect(connecting).resolves.toMatchObject({ code: 0, ready: false })
  const malformed = new Socket()
  const invalid = new QQTransport(new QQClient(credentials), vi.fn(), vi.fn(), () => malformed as any)
  const pending = invalid.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', signal())
  malformed.receive({ op: 10, d: { heartbeat_interval: 0 } })
  await expect(pending).resolves.toMatchObject({ code: 0 })
  const broken = new Socket()
  const jsonTransport = new QQTransport(new QQClient(credentials), vi.fn(), vi.fn(), () => broken as any)
  const jsonPending = jsonTransport.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', signal())
  broken.dispatchEvent(new MessageEvent('message', { data: '{broken' }))
  await expect(jsonPending).resolves.toMatchObject({ code: 0 })
})
test('fatal close code and abort while connecting are handled', async () => {
  const socket = new Socket()
  const transport = new QQTransport(new QQClient(credentials), vi.fn(), vi.fn(), () => socket as any)
  const connecting = transport.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', signal())
  socket.closeWith(4004)
  await expect(connecting).resolves.toMatchObject({ code: 4004 })
  const controller = new AbortController()
  const second = new Socket()
  const aborted = new QQTransport(new QQClient(credentials), vi.fn(), vi.fn(), () => second as any)
  const pending = aborted.connect(new URL('wss://gateway.sgroup.qq.com'), 'fixture', controller.signal)
  controller.abort()
  await expect(pending).resolves.toMatchObject({ code: 0 })
})
test('retry backoff increases after consecutive gateway failures', async () => {
  const delays: number[] = []
  const controller = new AbortController()
  const wait = vi.fn(async (ms = 0) => { delays.push(ms); if (delays.length >= 2) controller.abort() })
  const client = new QQClient(credentials, vi.fn().mockRejectedValue(new Error('offline')))
  await new QQTransport(client, vi.fn(), vi.fn(), undefined, wait as any).run(controller.signal)
  expect(delays).toEqual([1000, 2000])
})
