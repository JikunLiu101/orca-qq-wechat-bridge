import { expect, test, vi } from 'vitest'
import { BotRuntime, RuntimeAdapter } from '../src/core/bot-runtime.ts'
import { waitForFinal } from '../src/core/dispatcher.ts'
import type { AgentOperation } from '../src/core/persistence.ts'

const turnPage = (items: any[] = []) => ({ ok: true, page: { sessionId: 'chat', fence: 7, items } })

function fixture(outcome = 'success') {
  let prompt = ''
  const held = Promise.withResolvers<void>()
  const states = vi.fn()
  const opener = () => ({
    itemId: 'user', sequence: 1, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: prompt }] }
  })
  const turn = (state: string) => ({ itemId: 'turn', body: { kind: 'turn', userItemId: 'user', state, outcome } })
  const answer = (text: string, sequence: number, turnItemId = 'turn') => ({
    itemId: `answer-${sequence}`, sequence, turnScope: { turnItemId },
    body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] }
  })
  let reads = 0
  const call = vi.fn(async (name: string, params?: any) => {
    if (name === 'agentSession.send') {
      prompt = params.body.blocks[0].text
      return { ok: true, value: { clientMessageId: params.envelope.clientOperationId } }
    }
    if (reads++ === 0) return turnPage()
    if (reads === 2) return turnPage([opener(), turn('running'), answer('progress', 2)])
    await held.promise
    return turnPage([opener(), turn('completed'), answer('progress', 2), answer('final answer', 3),
      answer('some other turn', 4, 'unrelated')])
  })
  const runtime = new BotRuntime(call, vi.fn().mockResolvedValue(undefined))
  const done = vi.fn()
  const result = waitForFinal(runtime.turn('chat', 'hello', new AbortController().signal), states)
  void result.then(done, () => {})
  return { call, held, states, done, result }
}

test('an assistant message and send receipt remain intermediate until the matching turn completes', async () => {
  const { call, held, states, done, result } = fixture()
  await vi.waitFor(() => expect(states.mock.calls).toEqual([['pending'], ['streaming']]))
  expect(done).not.toHaveBeenCalled()
  held.resolve()
  await expect(result).resolves.toMatchObject({ state: 'final', text: 'progress\n\nfinal answer' })
  expect(states.mock.calls).toEqual([['pending'], ['streaming'], ['final']])
  expect(call.mock.calls.filter(([method]) => method === 'agentSession.send')).toHaveLength(1)
  expect(call.mock.calls[1][1].envelope.expectedRuntimeFence).toBe(7)
  expect(call.mock.calls[1][1].envelope.clientOperationId).toMatch(/^\d{13}-[\da-f]{32}$/)
})

test('a restart recovers an acknowledged turn from the journal without submitting it again', async () => {
  const operation: AgentOperation = {
    id: '1760000000000-00000000000000000000000000000000', sessionId: 'chat', fence: 3,
    prompt: 'original prompt', acknowledged: true
  }
  const call = vi.fn().mockResolvedValue(turnPage([
    { itemId: 'opener', sequence: 2, body: { kind: 'message', role: 'user',
      blocks: [{ type: 'text', text: `[Orca IM ${operation.id}]\noriginal prompt` }] } },
    { itemId: 'turn', sequence: 3, body: { kind: 'turn', state: 'completed', outcome: 'success', userItemId: 'opener' } },
    { itemId: 'reply', sequence: 4, turnScope: { turnItemId: 'turn' },
      body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'recovered' }] } }
  ]))
  const runtime = new BotRuntime(call)
  const recovery = { operation, prepared: vi.fn(), acknowledged: vi.fn() }
  await expect(waitForFinal(runtime.turn('chat', 'unused', new AbortController().signal, recovery)))
    .resolves.toEqual({ state: 'final', text: 'recovered' })
  expect(call.mock.calls.map(([method]) => method)).toEqual(['agentSession.history'])
  expect(recovery.prepared).not.toHaveBeenCalled()
})

test('an unacknowledged operation replays only its original ID and payload with host support', async () => {
  const operation = {
    id: '1760000000000-00000000000000000000000000000000', sessionId: 'chat', fence: 3, prompt: 'original prompt'
  }
  const call = vi.fn(async (method: string, params?: any) => {
    if (method === 'status.get') return { capabilities: ['agent-session.send-answers-proof.v1'] }
    if (method === 'agentSession.send') return { ok: true, value: { clientMessageId: params.envelope.clientOperationId } }
    return { ok: true, page: {
      ...turnPage().page, submissions: [{ clientMessageId: operation.id, dispatchState: 'rejected' }]
    } }
  })
  const runtime = new BotRuntime(call)
  const recovery = { operation, prepared: vi.fn(), acknowledged: vi.fn().mockResolvedValue(undefined) }
  await expect(waitForFinal(runtime.turn('chat', 'different prompt', new AbortController().signal, recovery)))
    .rejects.toThrow('Bot turn failed')
  expect(call.mock.calls[1].slice(0, 2)).toEqual(['agentSession.send', expect.objectContaining({
    envelope: { sessionId: 'chat', expectedRuntimeFence: 3, clientOperationId: operation.id,
      payloadFingerprint: expect.stringMatching(/^[\da-f]{64}$/) },
    body: expect.objectContaining({ blocks: [{ text: `[Orca IM ${operation.id}]\noriginal prompt`, type: 'text' }] })
  })])
  expect(recovery.prepared).not.toHaveBeenCalled()
  expect(recovery.acknowledged).toHaveBeenCalledTimes(1)
})

test('failed terminal outcome stays failed even if assistant text exists', async () => {
  const { held, states, result } = fixture('failure')
  held.resolve()
  await expect(result).rejects.toThrow('Bot turn failed')
  expect(states.mock.calls.at(-1)).toEqual(['failed'])
})

test('direct probe failure switches to Electron; an ambiguous mutation is never replayed through another adapter', async () => {
  const electron = vi.fn().mockResolvedValue({ bots: [] })
  const install = async () => ({ module: 'client.js', electron: 'electron' })
  const badDirect = vi.fn().mockRejectedValue(new Error('native dependency unavailable'))
  const runtime = new RuntimeAdapter(install, () => badDirect, () => electron)
  await expect(runtime.call('bots.list')).resolves.toEqual({ bots: [] })
  expect(runtime.mode).toBe('electron')
  expect(electron.mock.calls.map(call => call[0])).toEqual(['status.get', 'bots.list'])

  let status = 0
  const direct = vi.fn(async (method: string) => {
    if (method === 'status.get' && status++ === 0) return {}
    throw new Error('lost connection')
  })
  electron.mockClear()
  const failover = new RuntimeAdapter(install, () => direct, () => electron)
  await expect(failover.call('agentSession.send', {})).rejects.toThrow('Runtime request failed')
  expect(electron).not.toHaveBeenCalled()
  expect(failover.mode).toBe('electron')
})

test('rejects remote Bot choices and checks native chat ownership before routing', async () => {
  const call = vi.fn(async (method: string) => {
    if (method === 'bots.list') return { bots: [
      { id: 'local-bot', name: 'Local', agent: 'codex' },
      { id: 'remote-bot', name: 'Remote', agent: 'codex', clientId: 'paired' }
    ] }
    if (method === 'worktree.ps') return { worktrees: [
      { worktreeId: 'tree', botHome: true, bot: 'Local', botId: 'local-bot' }
    ] }
    if (method === 'bots.chats') return { chats: [{ id: 'other' }] }
    throw new Error('unexpected method')
  })
  const runtime = new BotRuntime(call)
  const [bot] = await runtime.bots()
  expect(bot.id).toBe('local-bot')
  await expect(runtime.chat(bot, 'chat', new AbortController().signal)).rejects.toThrow('ownership unverified')
  expect(call.mock.calls.some(([method]) => method === 'agent.show')).toBe(false)
})
