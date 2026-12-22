import { afterEach, expect, test, vi } from 'vitest'
import { SupportPolicy } from '../src/core/support.ts'
import type { GroupMode } from '../src/protocol.ts'
import { emptyState, type QQGroup, type StateStore, type State } from '../src/core/persistence.ts'
import { ChannelRuntime } from '../src/core/channel-runtime.ts'
import type { BotRuntime } from '../src/core/bot-runtime.ts'
import { QQClient } from '../src/channels/qq/client.ts'
import { QQTransport, parseQQEvent } from '../src/channels/qq/gateway.ts'
import { incomingReference, resolveThread, threadKey } from '../src/channels/qq/threads.ts'

const alice = 'fixture-alice-000001'
const bob = 'fixture-member-000002'
const room = 'fixture-group-000001'
const elsewhere = 'fixture-group-000002'
const self = 'fixture-self-00000001'
const group = (mode?: GroupMode): QQGroup =>
  ({ enabled: true, mode, bot: 'bot', owner: alice, members: { [bob]: 'Bob' }, history: [] })
const message = (id: string, peer: string, at = false, index?: string, groupId = room) =>
  parseQQEvent({ t: 'GROUP_MESSAGE_CREATE', d: {
    group_openid: groupId, id, author: { member_openid: peer, bot: false },
    content: at ? '<@' + self + '> ' + id : id,
    mentions: at ? [{ member_openid: self, is_you: true }] : [],
    message_type: index ? 103 : 0,
    message_scene: { ext: ['msg_idx=own-' + id, ...(index ? ['ref_msg_idx=' + index] : [])] }
  } })!

const running = new Set<ChannelRuntime>()
afterEach(async () => {
  for (const route of running) await route.stop()
  running.clear()
  vi.restoreAllMocks()
})

function harness(mode?: GroupMode, allMemberGroups?: string[]) {
  let state = emptyState()
  Object.assign(state.qq, { bot: 'bot', peer: 'dm-owner', enabled: true, credential: 'key' })
  state.qq.qqSettings = { groupsEnabled: true, sandbox: false, members: {},
    groups: { [room]: group(mode), [elsewhere]: group(mode) } }
  const store = { read: () => state, update: async (fn: (s: State) => unknown) => {
    const next = structuredClone(state)
    const result = fn(next)
    state = next
    return result
  } } as StateStore
  const turns: { chat: string; prompt: string }[] = []
  let launched = 0
  const runtime = {
    bots: async () => [{ id: 'bot' }],
    chat: async (_bot: unknown, existing?: string) => {
      const id = existing ?? 'chat-' + ++launched
      return { id, session: id }
    },
    async *turn(chat: string, prompt: string) {
      turns.push({ chat, prompt })
      yield { state: 'final', text: prompt.endsWith('long-answer') ? '文'.repeat(1850) : 'answer-' + turns.length }
    }
  } as unknown as BotRuntime
  vi.spyOn(QQTransport.prototype, 'run').mockResolvedValue(undefined)
  const api = vi.spyOn(QQClient.prototype, 'api').mockImplementation(async () => ({
    id: 'answer-' + api.mock.calls.length, ext_info: { ref_idx: 'ref-' + api.mock.calls.length + '==' }
  }))
  function start() {
    const channel = new ChannelRuntime('qq', store, runtime, '.', () => {})
    if (allMemberGroups) {
      const support = new SupportPolicy('.', { group: room, bot: 'bot', interpreter: '', digest: '', allMemberGroups })
      vi.spyOn(support, 'run').mockImplementation(async (event, _bot, _signal, answer) =>
        event.text.startsWith('/') ? { reply: 'blocked' } : answer ? { reply: answer.text } : { prompt: 'reviewed:' + event.text, key: 'key' })
      channel.support = support
    }
    channel.start({ appId: 'fixture', secret: 'test' })
    running.add(channel)
    return channel
  }
  let route = start()
  return {
    turns, api, read: () => state,
    restart: async () => {
      await route.stop()
      running.delete(route)
      state = JSON.parse(JSON.stringify(state))
      route = start()
    },
    send: async (...events: ReturnType<typeof message>[]) => {
      await route.admit(events)
      await vi.waitFor(() => {
        expect(state.qq.inbox).toHaveLength(0)
        expect(state.qq.outbox).toHaveLength(0)
      }, { interval: 5 })
      expect(state.qq.failedInbound).toEqual([])
    }
  }
}

test('SFB defaults to separate questions and resumes the exact answer chain across restart and participants', async () => {
  const h = harness()
  await h.send(message('issue-A', alice, true), message('issue-B', alice, true))
  await h.restart()
  const follow = message('follow', alice, false, 'ref-1==')
  await h.send(follow, follow)
  await h.send(message('deeper', bob, true, 'ref-3=='))
  await h.send(message('another', bob, false, 'ref-2=='))
  expect(h.turns.map(row => row.chat)).toEqual(['chat-1', 'chat-2', 'chat-1', 'chat-1', 'chat-2'])
  expect(h.turns[2].prompt).not.toContain('issue-B')
  expect(h.turns[1].prompt).not.toContain('issue-A')
  expect(h.api.mock.calls[2][2]).toMatchObject({ msg_id: 'follow', msg_seq: 1 })
  expect(h.read().qq.receipts.map(r => r.result)).toEqual(Array(5).fill('sent'))
  expect(Object.keys(h.read().chats).every(key => JSON.parse(key).length === 5)).toBe(true)
})

test.each(['group', 'member'] as const)('%s routes stay scoped to one group', async mode => {
  const h = harness(mode)
  await h.send(message('first', alice, true), message('second', bob, true))
  await h.send(message('same', alice, false, 'ref-1=='), message('other', bob, false, 'ref-1=='))
  await h.send(message('separate', alice, true, undefined, elsewhere))
  expect(h.turns.map(row => row.chat)).toEqual(mode === 'group'
    ? ['chat-1', 'chat-1', 'chat-1', 'chat-1', 'chat-2'] : ['chat-1', 'chat-2', 'chat-1', 'chat-3'])
  if (mode === 'member') expect(h.turns[1].prompt).not.toContain('first')
})

test('unmatched, ordinary, unauthorized, wrong-group and ambiguous replies never wake a bot', async () => {
  const h = harness()
  await h.send(message('first', alice, true))
  const duplicate = message('dup', bob, false, 'ref-1==')
  const g = h.read().qq.qqSettings!.groups[room]
  expect(resolveThread({ ...g, links: [...g.links!, ...g.links!] }, duplicate)).toBeUndefined()
  expect(resolveThread({ ...g, mode: 'member' }, duplicate)).toBeUndefined()
  expect(resolveThread({ ...g, bot: 'different' }, duplicate)).toBeUndefined()
  await h.send(message('plain', alice), message('unknown', alice, false, 'unknown'),
    message('other-group', alice, false, 'ref-1==', elsewhere),
    message('outsider', 'fixture-unknown-0000', false, 'ref-1=='))
  expect(h.turns).toHaveLength(1)
  expect(h.read().qq.pending).toHaveLength(0)
  await h.send({ ...message('by-id', alice), reference: { messageId: 'answer-1' } })
  expect(h.turns.map(row => row.chat)).toEqual(['chat-1','chat-1'])
})


test('scoped support permits new group participants and verified replies without granting a role', async () => {
  const h = harness(undefined, [room])
  const visitor = 'fixture-new-member-01'
  const other = 'fixture-new-member-02'
  await h.send(message('ordinary', visitor), message('unknown', other, false, 'bogus'),
    message('first', visitor, true))
  await h.restart()
  await h.send(message('same', visitor, false, 'ref-1=='), message('also', other, false, 'ref-1=='),
    message('next', other, true))
  expect(h.turns.map(t => t.chat)).toEqual(['chat-1', 'chat-1', 'chat-1', 'chat-2'])
  expect(h.turns.every(t => t.prompt.startsWith('reviewed:'))).toBe(true)
  const q = h.read().qq
  expect(q.pending).toEqual([])
  expect(q.receipts.map(r => r.result)).toEqual(Array(4).fill('sent'))
  expect(q.qqSettings!.groups[room].history.map(row => row.text)).toEqual(['first', 'same', 'also', 'next'])
  expect(q.qqSettings!.groups[room].members).toEqual({ [bob]: 'Bob' })
  expect(q.qqSettings!.groups[room].owner).toBe(alice)
  expect(q.qqSettings!.members).toEqual({})
  expect(q.qqSettings!.groups[room].links).toHaveLength(4)
})

test('support guests cannot use private chats, other groups or commands, or bypass group switches', async () => {
  const visitor = 'fixture-new-member-01'
  const h = harness(undefined, [room])
  await h.send(message('/allow another', visitor, true), message('/history', visitor, true),
    message('unrelated', visitor, true, undefined, elsewhere),
    { ...message('private', visitor), group: undefined })
  expect(h.turns).toEqual([])
  expect(h.read().qq.pending.map(x => x.text)).toEqual(['unrelated', 'private'])
  expect(h.read().qq.qqSettings!.groups[room].members).toEqual({ [bob]: 'Bob' })
  expect(h.api).toHaveBeenCalledTimes(2)
  for (const call of h.api.mock.calls) expect(call[2]).toMatchObject({ content: 'blocked' })
  h.read().qq.qqSettings!.groups[room].membersOnly = true
  await h.send(message('restricted', visitor, true))
  expect(h.read().qq.pending.at(-1)?.text).toBe('restricted')
  const g = h.read().qq.qqSettings!.groups[room]
  g.membersOnly = false
  g.enabled = false
  await h.send(message('disabled', visitor, true))
  h.read().qq.qqSettings!.groups[room].enabled = true
  h.read().qq.qqSettings!.groupsEnabled = false
  await h.send(message('global-off', visitor, true))
  h.read().qq.qqSettings!.groupsEnabled = true
  h.read().qq.qqSettings!.groups[room].bot = 'different'
  await h.send(message('wrong-bot', visitor, true))
  expect(h.turns).toEqual([])
  expect(h.api).toHaveBeenCalledTimes(2)
})

test('a second scoped group still needs its own enable switch and has independent threads', async () => {
  const h = harness(undefined, [room, elsewhere])
  const visitor = 'fixture-new-member-01'
  h.read().qq.qqSettings!.groups[elsewhere].enabled = false
  await h.send(message('first', visitor, true), message('disabled', visitor, true, undefined, elsewhere))
  expect(h.turns).toHaveLength(1)
  h.read().qq.qqSettings!.groups[elsewhere].enabled = true
  await h.send(message('foreign', visitor, false, 'ref-1==', elsewhere),
    message('second', visitor, true, undefined, elsewhere))
  expect(h.turns.map(t => t.chat)).toEqual(['chat-1', 'chat-2'])
})

test('only a unique envelope reference can select a thread', () => {
  const ref = (...ext: string[]) => incomingReference({ message_scene: { ext } })
  expect(ref('msg_idx=x', 'ref_msg_idx=opaque==')).toMatchObject({ index: 'opaque==' })
  expect(ref('ref_msg_idx=a', 'ref_msg_idx=b')).toBeUndefined()
  expect(ref('ref_msg_idx=')).toBeUndefined()
  expect(ref('msg_idx=unrelated')).toBeUndefined()
  expect(incomingReference({ content: 'ref_msg_idx=spoof', message_type: 103 })).toBeUndefined()
  expect(incomingReference({ message_reference: { message_id: 'receipt' } })).toMatchObject({ messageId: 'receipt' })
  expect(threadKey('key', room, { bot: 'bot', root: room, mode: 'group' }))
    .toBe(JSON.stringify(['qq','key','bot','group',room]))
})

test('each confirmed part of a long answer resumes the original topic', async () => {
  const h = harness()
  await h.send(message('long-answer', alice, true))
  await h.send(message('different-question', alice, true))
  await h.send(message('first-part', alice, false, 'ref-1=='), message('second-part', alice, false, 'ref-2=='))
  expect(h.turns.map(t => t.chat)).toEqual(['chat-1', 'chat-2', 'chat-1', 'chat-1'])
  expect(h.api.mock.calls[1][2]).toMatchObject({ msg_id: 'long-answer', msg_seq: 2 })
})

test('approval adds a participant without replacing the owner', async () => {
  const h = harness()
  const peer = 'fixture-unknown-0000'
  const event = message('from-new-user', peer, true)
  await h.send(event)
  expect(h.turns).toHaveLength(0)
  const route = [...running].at(-1)!
  await route.authorizeQQ(event.id)
  await vi.waitFor(() => expect(h.read().qq.receipts).toHaveLength(1))
  const saved = h.read().qq.qqSettings!.groups[room]
  expect(saved.owner).toBe(alice)
  expect(saved.members[peer]).toBeTruthy()
})

test('failed sends never authorize replies', async () => {
  const h = harness()
  h.api.mockRejectedValueOnce(new Error('rejected'))
  await h.send(message('bad', alice, true))
  await h.send(message('retry', alice, false, 'ref-1=='))
  expect(h.read().qq.receipts[0].result).toBe('failed')
  expect(h.turns).toHaveLength(1)
  expect(h.read().qq.qqSettings!.groups[room].links).toBeUndefined()
})
