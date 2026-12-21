import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { emptyState, privateDirectory, saveState, StateStore } from '../src/core/persistence.ts'
import { diskWait } from './helpers/platform.ts'

test('switches one channel back to its saved chat and returns shared Home Chat replies to their own channels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'im-chat-routing-'))
  const directory = join(root, 'state')
  const path = join(directory, 'state.json')
  const outbox = join(directory, 'outbox')
  const attachment = join(outbox, 'public.txt')
  const privateFile = join(directory, 'private.txt')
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
  const run = vi.fn(async ([group, command, ...args]: string[]) => {
    if (group === 'bot' && command === 'list') return {
      bots: [{ id: 'bot', name: 'Test Bot', agent: 'codex' }]
    }
    if (group === 'worktree') return {
      worktrees: [{ botHome: true, bot: 'Test Bot', worktreeId: 'test-tree' }]
    }
    if (group === 'bot' && command === 'chats') return {
      bot: 'Test Bot', chats: [{ id: 'home', home: true }, { id: 'wx-chat' }, { id: 'qq-chat' }]
    }
    if (command === 'show') {
      const id = args[0].split(':')[1]
      return { kind: 'chat', orcaSessionId: id,
        places: [{ kind: 'chat', orcaSessionId: id, worktreeId: 'test-tree', hostId: 'local' }] }
    }
    if (command === 'send') {
      const session = args[1].split(':')[1]
      requests.push({ session, input: args[3] })
      return { status: 'accepted',
        receipt: { kind: 'chat', orcaSessionId: session, requestId: 'request-' + (requests.length - 1) } }
    }
    if (command === 'wait') {
      const requestId = args[0]
      const session = requests[Number(requestId.split('-')[1])].session
      if (session === 'home' && !releaseHomeReplies) {
        await delay(5)
        return { requestId, status: 'timed_out' }
      }
      return { requestId, orcaSessionId: session, status: 'done', turn: 'own', outcome: 'success' }
    }
    if (command !== 'read') throw new Error(`Unexpected CLI command: ${command}`)
    const id = args[0].split(':')[1]
    const entry = (role: string, text: string) => ({ kind: 'message', role, text })
    const entries = requests.flatMap(({ session, input }) => {
      if (session !== id) return []
      const mark = input.match(/\[Orca IM [^\]]+\]/)![0]
      const message = input.split('\n').at(-1)
      const tags = message === 'wx-attachments' ? `\n[IM_FILE:${attachment}][IM_FILE:${privateFile}]` : ''
      return [entry('user', input), entry('assistant', `${mark}\nReply to ${message}${tags}`)]
    })
    return { kind: 'chat', orcaSessionId: id, entries: [...entries,
      entry('user', 'Manual prompt'), entry('assistant', 'Private manual reply')] }
  })
  const runtime = new BotRuntime(run)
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
    await vi.waitFor(() => expect(store.read().weixin.receipts).toHaveLength(1), diskWait)

    await store.update(state => { state.weixin.chatMode = state.qq.chatMode = 'home' })
    await Promise.all([wx.admit([event('wx-home', 'wx')]), qq.admit([event('qq-home', 'qq')])])
    await vi.waitFor(() => expect(requests).toHaveLength(3), diskWait)
    expect(requests.map(request => request.session)).toEqual(['wx-chat', 'home', 'home'])
    expect(wxSent).toHaveBeenCalledTimes(1)
    expect(qqSent).not.toHaveBeenCalled()

    await store.update(state => { state.qq.chatMode = 'independent' })
    await qq.admit([event('qq-independent', 'qq')])
    releaseHomeReplies = true
    await vi.waitFor(() => {
      expect(store.read().weixin.receipts.map(row => row.result)).toEqual(['sent', 'sent'])
      expect(store.read().qq.receipts.map(row => row.result)).toEqual(['sent', 'sent'])
    }, diskWait)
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
    expect(run.mock.calls.some(([args]) => args[1] === 'launch')).toBe(false)

    await privateDirectory(outbox)
    await writeFile(attachment, 'public')
    await writeFile(privateFile, 'private')
    await wx.admit([event('wx-attachments', 'wx')])
    await vi.waitFor(() => expect(store.read().weixin.receipts).toHaveLength(3), diskWait)
    const attachmentParts = wxSent.mock.calls.slice(2).map(([, job]) => job)
    expect(attachmentParts).toHaveLength(2)
    expect(attachmentParts[1]).toMatchObject({ text: 'Reply to wx-attachments', files: [attachment] })
  } finally {
    await Promise.all([wx.stop(), qq.stop()])
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing or mismatched Home Chat cannot launch a substitute', async () => {
  const run = vi.fn()
    .mockResolvedValueOnce({ bot: 'Test Bot', chats: [] })
    .mockResolvedValueOnce({ bot: 'Test Bot', chats: [{ id: 'current-home', home: true }] })
  const runtime = new BotRuntime(run)
  const bot = { id: 'bot', name: 'Test Bot', agent: 'codex', worktree: 'test-tree' }
  const signal = new AbortController().signal
  await expect(runtime.homeChat(bot, undefined, signal)).rejects.toThrow('Home Chat unavailable')
  await expect(runtime.homeChat(bot, 'stale-home', signal)).rejects.toThrow('ownership unverified')
  expect(run.mock.calls).toEqual(Array.from({ length: 2 }, () => [['bot', 'chats', '--bot', 'Test Bot'], signal]))
})
