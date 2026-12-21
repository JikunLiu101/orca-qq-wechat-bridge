import { expect, test, vi } from 'vitest'
import { BotRuntime, type CliRunner } from '../src/core/bot-runtime.ts'
import { waitForFinal } from '../src/core/dispatcher.ts'
import type { AgentOperation } from '../src/core/persistence.ts'

const session = 'chat'
const receipt = { status: 'accepted', receipt: { kind: 'chat', orcaSessionId: session, requestId: 'request' } }
const completed = { requestId: 'request', orcaSessionId: session, status: 'done', turn: 'own', outcome: 'success' }
const row = (role: string, text: string) => ({ kind: 'message', role, text })
const read = (entries: ReturnType<typeof row>[]) => ({ orcaSessionId: session, kind: 'chat', entries })
const mark = (prompt: string) => prompt.match(/\[Orca IM [^\]]+\]/)![0]

test('waits for the exact accepted CLI request, then forwards only its marked answer', async () => {
  let input = ''
  let waits = 0
  const run = vi.fn<CliRunner>(async ([, command, ...args]) => {
    if (command === 'send') {
      expect(args.slice(0, 3)).toEqual(['--id', 'orca_session_id:chat', '--text'])
      input = args[3]
      return receipt
    }
    if (command === 'wait') {
      expect(args).toEqual(['request', '--timeout', '20'])
      return waits++ === 0 ? { ...completed, status: 'timed_out' } : completed
    }
    expect(command).toBe('read')
    expect(args).toEqual(['orca_session_id:chat', '--limit', '100'])
    return read([row('user', input), row('assistant', `${mark(input)}\nbridge reply`),
      row('user', 'manual prompt'), row('assistant', 'Private manual reply')])
  })
  const states = vi.fn()
  const recovery = { prepared: vi.fn(), acknowledged: vi.fn() }
  const runtime = new BotRuntime(run)
  await expect(waitForFinal(runtime.turn(session, 'hello', new AbortController().signal, recovery), states))
    .resolves.toEqual({ state: 'final', text: 'bridge reply' })
  expect(recovery.prepared).toHaveBeenCalledWith(expect.objectContaining({ sessionId: session, prompt: 'hello' }))
  expect(recovery.acknowledged).toHaveBeenCalledWith('request')
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(['send', 'wait', 'wait', 'read'])
  expect(states.mock.calls.flat()).toEqual(['pending', 'final'])
})

test('recovers a persisted CLI receipt without resending', async () => {
  const operation: AgentOperation = { id: 'record', sessionId: session, prompt: 'saved input', requestId: 'request' }
  const first = '以这一行作为最终回复的第一行（请原样保留，用于投递回复）：[Orca IM record]\n\nsaved input'
  const run = vi.fn<CliRunner>().mockResolvedValueOnce(completed).mockResolvedValueOnce(
    read([row('user', first), row('assistant', '[Orca IM record]\nanswer')]))
  const recovery = { operation, prepared: vi.fn(), acknowledged: vi.fn() }
  await expect(waitForFinal(new BotRuntime(run).turn(session, 'unused', new AbortController().signal, recovery)))
    .resolves.toMatchObject({ text: 'answer' })
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(['wait', 'read'])
  expect(recovery.prepared).not.toHaveBeenCalled()
})

test('never resends an operation without a durable CLI receipt', async () => {
  const operation: AgentOperation = { id: 'record', sessionId: session, prompt: 'saved input' }
  const run = vi.fn<CliRunner>()
  const recovery = { operation, prepared: vi.fn(), acknowledged: vi.fn() }
  await expect(waitForFinal(new BotRuntime(run).turn(session, 'unused', new AbortController().signal, recovery)))
    .rejects.toThrow('Bot turn failed')
  expect(run).not.toHaveBeenCalled()
})

test.each(['shared', 'unproven', 'fenced', 'refused'])('refuses to read an unproven or non-owned reply: %s', async status => {
  const run = vi.fn<CliRunner>().mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...completed, status })
  await expect(waitForFinal(new BotRuntime(run).turn(session, 'hello', new AbortController().signal)))
    .rejects.toThrow('Bot turn failed')
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(['send', 'wait'])
})

test('does not use a marked reply from a later transcript turn', async () => {
  let input = ''
  const run: CliRunner = async ([, command, ...args]) => {
    if (command === 'send') {
      input = args[3]
      return receipt
    }
    if (command === 'wait') return completed
    return read([row('user', input), row('assistant', 'No marker'),
      row('user', 'manual prompt'), row('assistant', `${mark(input)}\nprivate text`)])
  }
  await expect(waitForFinal(new BotRuntime(run, vi.fn().mockResolvedValue(undefined))
    .turn(session, 'hello', new AbortController().signal))).rejects.toThrow('Bot turn failed')
})

test('discovers only usable, unambiguous local Bots and verifies chat membership and worktree', async () => {
  const bot = { id: 'bot', name: 'Test Bot', agent: 'codex' }
  const signal = new AbortController().signal
  let foreign = false
  const run: CliRunner = async ([group, command, ...args]) => {
    if (group === 'bot' && command === 'list') return { bots: [bot,
      { ...bot, id: 'remote', server: 'elsewhere' }, { ...bot, id: 'paused', name: 'Paused', paused: true }] }
    if (group === 'worktree') return { worktrees: [{ botHome: true, bot: bot.name, worktreeId: 'local-tree' }] }
    if (group === 'bot') {
      expect(args).toEqual(['--bot', bot.name])
      return { bot: bot.name, chats: [{ id: 'new' }, { id: 'closed', closed: true }, { id: 'home', home: true }] }
    }
    if (command === 'launch') {
      expect(args).toEqual(['--agent', 'codex', '--worktree', 'local-tree', '--surface', 'chat'])
      return { worktreeId: 'local-tree', outcome: { kind: 'structured', sessionId: 'new' } }
    }
    const id = args[0].split(':')[1]
    return { kind: 'chat', orcaSessionId: id, places: [{ kind: 'chat', orcaSessionId: id,
      hostId: 'local', worktreeId: foreign ? 'other-tree' : 'local-tree' }] }
  }
  const runtime = new BotRuntime(run)
  const bots = await runtime.bots(signal)
  expect(bots).toEqual([{ ...bot, worktree: 'local-tree' }])
  await expect(runtime.chat(bots[0], undefined, signal, true)).resolves.toEqual({ id: 'new', session: 'new' })
  await expect(runtime.chat(bots[0], 'home', signal, true)).rejects.toThrow('ownership unverified')
  await expect(runtime.chat(bots[0], 'closed', signal)).rejects.toThrow('ownership unverified')
  foreign = true
  await expect(runtime.chat(bots[0], 'new', signal)).rejects.toThrow('ownership unverified')
})

test('does not start another public command after stopping a pending wait', async () => {
  const controller = new AbortController()
  const run = vi.fn<CliRunner>()
    .mockResolvedValueOnce(receipt)
    .mockImplementationOnce(async (_args, signal) => {
      controller.abort()
      signal?.throwIfAborted()
    })
  await expect(waitForFinal(new BotRuntime(run).turn(session, 'hello', controller.signal)))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(['send', 'wait'])
})
