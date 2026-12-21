import { expect, test, vi } from 'vitest'
import { WeixinClient, parseWeixinJson, ilinkOrigin } from '../src/channels/weixin/client.ts'
import { aesDecrypt, aesEncrypt } from '../src/channels/weixin/crypto.ts'
import { parseAesKey, downloadWeixin } from '../src/channels/weixin/media.ts'
import { weixinLogin } from '../src/channels/weixin/login.ts'
import { sendWeixinPart } from '../src/channels/weixin/send.ts'
import { parseInbound } from '../src/channels/weixin/poll.ts'
import { WeixinTransport } from '../src/channels/weixin/transport.ts'

const fake = { owner: 'wx-test-owner', account: 'fixture', token: 'synthetic-bearer', base: 'https://ilinkai.weixin.qq.com' }
const controller = () => new AbortController()
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

test('wire protocol captures auth and long-poll cursor, preserving distinct uint64 IDs', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(
    '{"ret":0,"msgs":[{"message_id":18446744073709551614},{"message_id":18446744073709551615}]}'))
  const response = await new WeixinClient(fake, fetcher).updates('older', 5000, controller().signal)
  expect(response.msgs.map((item: any) => item.message_id)).toEqual(['18446744073709551614', '18446744073709551615'])
  const [url, init] = fetcher.mock.calls[0]
  expect(String(url)).toBe('https://ilinkai.weixin.qq.com/ilink/bot/getupdates')
  expect(init?.redirect).toBe('error')
  expect(init?.headers).toMatchObject({ Authorization: 'Bearer synthetic-bearer', AuthorizationType: 'ilink_bot_token' })
  expect(JSON.parse(String(init?.body))).toMatchObject({ get_updates_buf: 'older', base_info: { channel_version: '2.4.10' } })
  expect(parseWeixinJson('{"text":"\\\"message_id\\\":99"}').text).toBe('"message_id":99')
  expect(() => ilinkOrigin('https://ilinkai.weixin.qq.com.example.org')).toThrow()
})

test('iLink media encodings support binary AES key and hex-as-base64 with an ECB padding round trip', async () => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
  const input = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
  const hexEncoded = Buffer.from(key.toString('hex')).toString('base64')
  const ciphertext = aesEncrypt(input, key)
  expect(ciphertext.length).toBe(32)
  expect(ciphertext.subarray(0, 16).toString('hex')).toBe('69c4e0d86a7b0430d8cdb78070b4c55a')
  expect(aesDecrypt(ciphertext, parseAesKey(hexEncoded))).toEqual(input)
  expect(parseAesKey(key.toString('base64'))).toEqual(key)
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(ciphertext)))
  await expect(downloadWeixin({ kind: 'image', url: 'https://novac2c.cdn.weixin.qq.com/c2c/download', key: hexEncoded },
    controller().signal, fetcher)).resolves.toEqual(input)
  await expect(downloadWeixin({ kind: 'file', url: 'https://127.0.0.1/download' }, controller().signal, fetcher)).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test('login follows vetted redirect and code verification, and the display excludes account credentials', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(json({ qrcode: 'wire-key', qrcode_img_content: 'https://weixin.qq.com/qr-test' }))
    .mockResolvedValueOnce(json({ status: 'scaned_but_redirect', redirect_host: 'other.weixin.qq.com' }))
    .mockResolvedValueOnce(json({ status: 'need_verifycode' }))
    .mockResolvedValueOnce(json({ status: 'confirmed', ilink_bot_id: fake.account,
      ilink_user_id: fake.owner, bot_token: fake.token }))
  const show = vi.fn()
  const result = await weixinLogin(new WeixinClient(undefined, fetcher), controller().signal, show, async () => '123456')
  expect(result).toMatchObject({ ...fake, base: 'https://other.weixin.qq.com' })
  expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain('verify_code=123456')
  expect(JSON.stringify(show.mock.calls)).not.toContain(fake.token)
  expect(JSON.stringify(show.mock.calls)).not.toContain(fake.owner)
})

test('a stale context retries tokenless with the same client ID; the next chunk uses a new ID', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ errcode: -14 }))
    .mockResolvedValueOnce(json({ ret: 0 })).mockResolvedValueOnce(json({ ret: 0 }))
  const client = new WeixinClient(fake, fetcher)
  const drop = vi.fn().mockResolvedValue(undefined)
  const job = { id: 'fixture', peer: fake.owner, text: '甲'.repeat(2100), files: [], next: 0, phase: 'queued' as const }
  await sendWeixinPart(client, job, controller().signal, () => 'old', drop)
  await sendWeixinPart(client, { ...job, next: 1 }, controller().signal, () => '', drop)
  const msgs = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).msg)
  expect(msgs.map(msg => msg.context_token)).toEqual(['old', undefined, undefined])
  expect(msgs[0].client_id).toBe(msgs[1].client_id)
  expect(msgs[2].client_id).not.toBe(msgs[1].client_id)
  expect(drop).toHaveBeenCalledExactlyOnceWith('old')
})

test('poll retries with the prior cursor on a failed durable admission and ignores non-owner events', async () => {
  const signal = controller()
  const unknown = { from_user_id: 'other', message_id: '2', message_type: 1, item_list: [] }
  const allowed = { ...unknown, from_user_id: fake.owner, context_token: 'ctx' }
  const fetcher = vi.fn<typeof fetch>()
    .mockImplementation(async () => json({ msgs: [unknown, allowed], get_updates_buf: 'next' }))
  const accept = vi.fn().mockRejectedValueOnce(new Error('queue full')).mockImplementationOnce(async () => signal.abort())
  const notify = vi.fn()
  await new WeixinTransport(new WeixinClient(fake, fetcher), () => 'old', accept, notify, vi.fn().mockResolvedValue(undefined)).run(signal.signal)
  expect(accept.mock.calls).toEqual(Array(2).fill([[expect.objectContaining({ peer: fake.owner, id: '2', context: 'ctx' })], 'next']))
  expect(fetcher.mock.calls.every(call => JSON.parse(String(call[1]?.body)).get_updates_buf === 'old')).toBe(true)
  expect(parseInbound({ ...allowed, group_id: 'group' }, fake.owner)).toBeUndefined()
})

test('HTTP 403 is a transport refusal and does not trigger a re-scan state', async () => {
  const signal = controller()
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 403 }))
  const notify = vi.fn()
  const wait = vi.fn().mockImplementation(async () => signal.abort())
  await new WeixinTransport(new WeixinClient(fake, fetcher), () => '', vi.fn(), notify, wait).run(signal.signal)
  expect(notify).toHaveBeenCalledWith('retrying')
  expect(notify).not.toHaveBeenCalledWith('expired')
})
