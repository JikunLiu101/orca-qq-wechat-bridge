import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { QQTransport } from '../src/channels/qq/gateway.ts'
import * as qqSend from '../src/channels/qq/send.ts'
import { WeixinTransport } from '../src/channels/weixin/transport.ts'
import * as weixinSend from '../src/channels/weixin/send.ts'
import { BotRuntime } from '../src/core/bot-runtime.ts'
import { ChannelRuntime } from '../src/core/channel-runtime.ts'
import { emptyState, saveState, StateStore } from '../src/core/persistence.ts'

test('switches one channel back to its saved chat and returns shared Home Chat replies to their own channels', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'im-chat-routing-'))
  const path = join(directory, 'state.json')
  const old = emptyState()
  old.weixin.bot = old.qq.bot = 'bot'
  old.weixin.credential = old.weixin.peer = 'wx'
  old.qq.credential = old.qq.peer = 'qq'
  old.chats['["weixin","wx","bot"]'] = 'wx-chat'
  old.chats['["qq","qq","bot"]'] = 'qq-chat'
  await saveState(path, {
    ...old,
    weixin: { ...old.weixin, chatMode: undefined },
    qq: { ...old.qq, chatMode: undefined }
  })
  const store = await StateStore.open(path)
  expect([store.read().weixin.chatMode, store.read().qq.chatMode]).toEqual(['independent', 'independent'])

  const requests: { session: string; input: string }[] = []
  let releaseHomeReplies = false
  const rpc = vi.fn(async (method: string, args?: any) => {
    if (method === 'bots.list') return {
      bots: [{ id: 'bot', name: 'Test Bot', agent: 'codex', chatSessionId: 'home' }]
    }
    if (method === 'worktree.ps') return {
      worktrees: [{ botHome: true, bot: 'Test Bot', worktreeId: 'test-tree' }]
    }
    if (method === 'bots.chats') return {
      chats: [{ id: 'home', home: true }, { id: 'wx-chat' }, { id: 'qq-chat' }]
    }
    if (method === 'agent.show') return { kind: 'chat', orcaSessionId: args.id.split(':')[1] }
    if (method === 'agentSession.send') {
      requests.push({ session: args.envelope.sessionId, input: args.body.blocks[0].text })
      expect(args.delivery).toBe('queue-if-active')
      return { ok: true, value: { clientMessageId: args.envelope.clientOperationId } }
    }
    if (method !== 'agentSession.history') throw new Error(`Unexpected Runtime method: ${method}`)
    const items = requests.flatMap(({ session, input }, index) => {
      if (session !== args.sessionId) return []
      const state = session !== 'home' || releaseHomeReplies ? 'completed' : 'running'
      const turnId = `turn-${index}`
      return [
        { itemId: `user-${index}`, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: input }] } },
        { itemId: turnId, body: { kind: 'turn', userItemId: `user-${index}`, state, outcome: 'success' } },
        { itemId: `answer-${index}`, sequence: index, turnScope: { turnItemId: turnId },
          body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: `Reply to ${input.split('\n').at(-1)}` }] } }
      ]
    })
    return { ok: true, page: { sessionId: args.sessionId, fence: 1, items: [
      ...items,
      { itemId: 'unrelated', turnScope: { turnItemId: 'local-manual-turn' },
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'Private manual reply' }] } }
    ] } }
  })
  const runtime = new BotRuntime(rpc, () => delay(5))
  const wx = new ChannelRuntime('weixin', store, runtime, directory, () => {})
  const qq = new ChannelRuntime('qq', store, runtime, directory, () => {})
  vi.spyOn(WeixinTransport.prototype, 'run').mockResolvedValue(undefined)
  vi.spyOn(QQTransport.prototype, 'run').mockResolvedValue(undefined)
  const wxSent = vi.spyOn(weixinSend, 'sendWeixinPart').mockResolvedValue(undefined)
  const qqSent = vi.spyOn(qqSend, 'sendQQPart').mockResolvedValue(undefined)
  const event = (id: string, peer: string) => ({ id, peer, text: id, media: [], at: Date.now() })

  try {
    wx.start({ owner: 'wx', token: 'test', account: 'test', base: 'https://test.weixin.qq.com' })
    qq.start({ appId: 'test', secret: 'test' })
    await wx.admit([event('wx-independent', 'wx')])
    await vi.waitFor(() => expect(store.read().weixin.receipts).toHaveLength(1))

    await store.update(state => { state.weixin.chatMode = state.qq.chatMode = 'home' })
    await Promise.all([wx.admit([event('wx-home', 'wx')]), qq.admit([event('qq-home', 'qq')])])
    await vi.waitFor(() => expect(requests).toHaveLength(3))
    expect(requests.map(request => request.session)).toEqual(['wx-chat', 'home', 'home'])
    expect(wxSent).toHaveBeenCalledTimes(1)
    expect(qqSent).not.toHaveBeenCalled()

    await store.update(state => { state.qq.chatMode = 'independent' })
    await qq.admit([event('qq-independent', 'qq')])
    releaseHomeReplies = true
    await vi.waitFor(() => {
      expect(store.read().weixin.receipts.map(row => row.result)).toEqual(['sent', 'sent'])
      expect(store.read().qq.receipts.map(row => row.result)).toEqual(['sent', 'sent'])
    })
    expect(wxSent.mock.calls.map(([, job]) => [job.peer, job.text])).toEqual([
      ['wx', 'Reply to wx-independent'], ['wx', 'Reply to wx-home']
    ])
    expect(qqSent.mock.calls.map(([, job]) => [job.peer, job.replyId, job.text])).toEqual([
      ['qq', 'qq-home', 'Reply to qq-home'], ['qq', 'qq-independent', 'Reply to qq-independent']
    ])
    expect(requests.at(-1)?.session).toBe('qq-chat')
    const reopened = await StateStore.open(path)
    expect(reopened.read().chats).toEqual(old.chats)
    expect([reopened.read().weixin.chatMode, reopened.read().qq.chatMode]).toEqual(['home', 'independent'])
    expect(rpc.mock.calls.some(([method]) => method === 'agent.launch')).toBe(false)
  } finally {
    await Promise.all([wx.stop(), qq.stop()])
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a missing or mismatched Home Chat cannot launch a substitute', async () => {
  const call = vi.fn(async () => ({ chats: [{ id: 'stale-home', home: false }, { id: 'current-home', home: true }] }))
  const runtime = new BotRuntime(call)
  const bot = { id: 'bot', name: 'Test Bot', agent: 'codex', worktree: 'test-tree' }
  const signal = new AbortController().signal
  await expect(runtime.homeChat(bot, undefined, signal)).rejects.toThrow('Home Chat unavailable')
  await expect(runtime.homeChat({ ...bot, homeChat: 'stale-home' }, undefined, signal))
    .rejects.toThrow('ownership unverified')
  expect(call).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledWith('bots.chats', { botId: 'bot', all: true }, signal)
})
