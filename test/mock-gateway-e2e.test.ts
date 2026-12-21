import { afterEach, expect, test, vi } from 'vitest'
import { mockServer, json } from './helpers/mock-servers.ts'
import { WeixinClient } from '../src/channels/weixin/client.ts'
import { QQClient } from '../src/channels/qq/client.ts'
import { OutboundRpc, rpcRequest } from '../src/core/outbound-rpc.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const resources: { close: () => Promise<void> }[] = []
afterEach(async () => { await Promise.all(resources.splice(0).map(resource => resource.close())) })
test('loopback iLink server receives cursor and authenticated send body', async () => {
  const seen: any[] = []
  const server = await mockServer(async (request, response) => { seen.push(request); json(response, request.url?.endsWith('/getupdates') ? { ret: 0, get_updates_buf: 'next', msgs: [] } : { ret: 0 }) }); resources.push(server)
  const rewrite = vi.fn<typeof fetch>(async (input, init) => fetch(new URL(String(input).replace(/^https:\/\/ilinkai\.weixin\.qq\.com/, server.url)), init))
  const client = new WeixinClient({ owner: 'owner', account: 'account', token: 'bearer', base: 'https://ilinkai.weixin.qq.com' }, rewrite)
  await expect(client.updates('cursor-1', 1000, new AbortController().signal)).resolves.toMatchObject({ get_updates_buf: 'next' })
  await client.request('sendmessage', new AbortController().signal, { body: { msg: { text: 'hello' } } })
  expect(JSON.parse(seen[0].body.toString())).toMatchObject({ get_updates_buf: 'cursor-1' })
  expect(seen[1].headers.authorization).toBe('Bearer bearer')
  expect(JSON.parse(seen[1].body.toString()).msg.text).toBe('hello')
})
test('loopback QQ API refreshes token and sends an authenticated request', async () => {
  const seen: any[] = []
  const server = await mockServer(async (request, response) => { seen.push(request); if (request.url?.includes('getAppAccessToken')) json(response, { access_token: 'token', expires_in: 3600 }); else json(response, { id: 'receipt' }) }); resources.push(server)
  const rewrite = vi.fn<typeof fetch>(async (input, init) => { const source = String(input); const path = source.includes('getAppAccessToken') ? '/getAppAccessToken' : new URL(source).pathname; return fetch(server.url + path, init) })
  const client = new QQClient({ appId: 'app', secret: 'secret' }, rewrite)
  await expect(client.api('/v2/users/fixture-peer-00000000/messages', new AbortController().signal, { msg_id: 'm', msg_seq: 1 })).resolves.toMatchObject({ id: 'receipt' })
  expect(seen.some(request => request.headers.authorization === 'QQBot token')).toBe(true)
  expect(JSON.parse(seen.at(-1).body.toString())).toMatchObject({ msg_id: 'm', msg_seq: 1 })
})
test('real Unix socket RPC handles health, status and send', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(join(tmpdir(), 'rpc-e2e-')); resources.push({ close: () => rm(directory, { recursive: true, force: true }) })
  const path = join(directory, 'worker.sock')
  const server = new OutboundRpc(path, async request => request.command === 'health' ? { ok: true, result: { ready: true } } : request.command === 'status' ? { ok: true, result: { running: true } } : { ok: true, result: { id: '00000000-0000-0000-0000-000000000001', status: 'queued' } })
  await server.start()
  try { await expect(rpcRequest(path, { command: 'health' })).resolves.toEqual({ ok: true, result: { ready: true } }); await expect(rpcRequest(path, { command: 'status' })).resolves.toEqual({ ok: true, result: { running: true } }); await expect(rpcRequest(path, { command: 'send', channel: 'qq', peer: 'owner', text: 'hello', filePaths: [] })).resolves.toMatchObject({ ok: true }); await expect(rpcRequest(path, { command: 'receipt', channel: 'qq', id: '00000000-0000-0000-0000-000000000001' })).resolves.toMatchObject({ ok: true }) } finally { await server.stop() }
})
