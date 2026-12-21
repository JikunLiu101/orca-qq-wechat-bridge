import { afterEach, expect, test, vi } from 'vitest'
import { WeixinClient } from '../src/channels/weixin/client.ts'
import { weixinLogin } from '../src/channels/weixin/login.ts'
import { WeixinTransport } from '../src/channels/weixin/transport.ts'
const edgeJson = (value: unknown) => new Response(JSON.stringify(value))
afterEach(() => vi.useRealTimers())
test('QR expiry is bounded and abort during scan stops without another refresh', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async input =>
    String(input).includes('get_bot_qrcode')
      ? edgeJson({ qrcode: 'a', qrcode_img_content: 'https://weixin.qq.com/a' })
      : edgeJson({ status: 'expired' }))
  await expect(weixinLogin(new WeixinClient(undefined, fetcher), new AbortController().signal, vi.fn(), vi.fn())).rejects.toThrow('expired')
  expect(fetcher).toHaveBeenCalledTimes(8)
  const controller = new AbortController()
  const abortFetcher = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
    controller.abort()
    return edgeJson({ qrcode: 'x', qrcode_img_content: 'https://weixin.qq.com/x' })
  })
  await expect(weixinLogin(new WeixinClient(undefined, abortFetcher), controller.signal, vi.fn(), vi.fn())).rejects.toThrow()
  expect(abortFetcher).toHaveBeenCalledTimes(1)
})
test('poll timeout retains cursor and retry delays grow after errors', async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const waits: number[] = []
  const client = new WeixinClient({ owner: 'owner', account: 'a', token: 't', base: 'https://ilinkai.weixin.qq.com' },
    vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      calls.push(JSON.parse(String(init?.body)).get_updates_buf)
      if (calls.length === 1) return new Response('', { status: 408 })
      controller.abort(); return edgeJson({ ret: 0, get_updates_buf: 'next', msgs: [] })
    }))
  await new WeixinTransport(client, () => 'persisted-cursor', async (_events, cursor) => {
    expect(cursor).toBe('next')
  }, vi.fn(), vi.fn(async (ms: number) => { waits.push(ms) }) as any).run(controller.signal)
  expect(calls[0]).toBe('persisted-cursor')
  expect(waits).toEqual([1000])
})
