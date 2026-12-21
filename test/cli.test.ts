import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { execute } from '../src/cli.ts'
import type { Request, Response } from '../src/core/outbound-rpc.ts'

const id = '00000000-0000-0000-0000-000000000001'
const result = (status: string): Response => ({ ok: true, result: { id, status } })
const send = ['send', 'qq', 'owner']

test('reads UTF-8 markdown files and both stdin forms without trimming', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'im-cli-'))
  const file = join(directory, 'content.md')
  const markdown = '# 标题\n\n- 内容\n'
  try {
    await writeFile(file, markdown)
    const bytes = Buffer.from(markdown)
    const rpc = vi.fn<(request: Request) => Promise<Response>>().mockResolvedValue(result('queued'))
    await execute([...send, '--text-file', file, '--no-wait'], rpc)
    for (const flag of ['--text-file', '--text']) {
      await execute([...send, flag, '-', '--wait', '0'], rpc, Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]))
    }
    expect(rpc.mock.calls.map(([request]) => request)).toEqual(Array.from({ length: 3 }, () => ({
      command: 'send', channel: 'qq', peer: 'owner', text: markdown, filePaths: []
    })))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each([
  [['--text', 'x', '--text-file', '-'], /one --text or --text-file/],
  [['--text-file'], /Missing value for --text-file/],
  [['--file', 'outbox/../secret.txt'], /cannot include/],
  [['--wait', '-1'], /whole number/],
  [['--wait', '0.5'], /whole number/],
  [['--wait', 'abc'], /whole number/],
  [['--wait', '2147483648'], /whole number/],
  [['--wait', '0', '--no-wait'], /one --wait or --no-wait/],
  [['--no-wait', '--wait', '10'], /one --wait or --no-wait/]
])('rejects invalid flags %j before RPC', async (flags, error) => {
  const rpc = vi.fn()
  await expect(execute([...send, ...flags], rpc)).rejects.toThrow(error)
  expect(rpc).not.toHaveBeenCalled()
})

test.each(['sent', 'failed', 'uncertain'])('returns %s as soon as the receipt is available', async status => {
  const rpc = vi.fn<(request: Request) => Promise<Response>>()
    .mockResolvedValueOnce(result('queued')).mockResolvedValueOnce(result(status))
  const started = performance.now()
  await expect(execute([...send, '--text', 'hello'], rpc)).resolves.toEqual(result(status))
  expect(performance.now() - started).toBeLessThan(500)
  expect(rpc.mock.calls.map(([request]) => request.command)).toEqual(['send', 'receipt'])
  expect(rpc.mock.calls[1][0]).toEqual({ command: 'receipt', channel: 'qq', id })
})

test.each(['queued', 'sending'])('times out with latest %s without sending again', async status => {
  const rpc = vi.fn<(request: Request) => Promise<Response>>()
    .mockResolvedValueOnce(result('queued')).mockResolvedValue(result(status))
  const started = performance.now()
  await expect(execute([...send, '--text', 'hello', '--wait', '40'], rpc)).resolves.toEqual(result(status))
  expect(performance.now() - started).toBeGreaterThanOrEqual(25)
  expect(performance.now() - started).toBeLessThan(500)
  expect(rpc.mock.calls.filter(([request]) => request.command === 'send')).toHaveLength(1)
})

test('aborts a slow receipt at the wait deadline and returns the original job', async () => {
  const rpc = vi.fn((request: Request, signal?: AbortSignal): Promise<Response> => {
    if (request.command === 'send') return Promise.resolve(result('queued'))
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const keepAlive = setInterval(() => {}, 100)
  try {
    await expect(execute([...send, '--text', 'hello', '--wait', '20'], rpc)).resolves.toEqual(result('queued'))
    expect(rpc.mock.calls.map(([request]) => request.command)).toEqual(['send', 'receipt'])
    expect(rpc.mock.calls[1][1]?.aborted).toBe(true)
  } finally {
    clearInterval(keepAlive)
  }
})
