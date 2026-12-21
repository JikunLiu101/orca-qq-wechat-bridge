import { expect, test, vi } from 'vitest'
import { join } from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { windowsAclEnvironment, secureWindowsPipe, windowsPrivatePipeState } from '../src/core/platform.ts'
import { OutboundRpc, rpcRequest } from '../src/core/outbound-rpc.ts'

const endpoints = vi.hoisted(() => ({ directory: '' }))
vi.mock(import('../src/core/platform.ts'), async original => ({
  ...await original(),
  onWindows: true,
  guardAddress: (path: string) => path + '.guard',
  pipeAddress: (id: string) => join(endpoints.directory, id + '.sock'),
  windowsPrivate: vi.fn().mockResolvedValue(undefined),
  secureWindowsPipe: vi.fn(),
  windowsPrivatePipeState: vi.fn()
}))

test('Windows ACL child environment replaces inherited PSModulePath only for PowerShell', () => {
  const env = windowsAclEnvironment({ SystemRoot: 'C:\\Windows', pSmOdUlEpAtH: 'C:\\pwsh7;C:\\bad', KEEP_ME: 'yes' })
  expect(env.PSModulePath).toBe(join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'))
  expect(Object.keys(env).filter(key => key.toLowerCase() === 'psmodulepath')).toEqual(['PSModulePath'])
  expect(env.KEEP_ME).toBe('yes')
})

test.skipIf(process.platform === 'win32')('Windows RPC publishes only after both ACLs are verified and rolls back on failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oim-win-'))
  endpoints.directory = directory
  const state = join(directory, 'pipe.json')
  const response = { ok: true, result: 'ready' } as const
  const worker = new OutboundRpc(state, async () => response)
  const verifyPipe = vi.mocked(secureWindowsPipe)
  const verifyState = vi.mocked(windowsPrivatePipeState)
  try {
    await writeFile(state, '{}')
    verifyPipe.mockImplementationOnce(async () => {
      await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })
      throw new Error('pipe DACL rejected')
    })
    await expect(worker.start()).rejects.toThrow('pipe DACL rejected')
    expect(verifyState).not.toHaveBeenCalled()
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })

    verifyPipe.mockResolvedValue(undefined)
    verifyState.mockRejectedValueOnce(new Error('file DACL rejected'))
    await expect(worker.start()).rejects.toThrow('file DACL rejected')
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })

    verifyState.mockImplementationOnce(async (temporary, restrict) => {
      expect(restrict).toBe(true)
      expect(verifyPipe).toHaveBeenCalledTimes(3)
      await expect(readFile(temporary, 'utf8')).resolves.toBe('')
      await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })
    })
    await worker.start()
    verifyState.mockRejectedValueOnce(new Error('published file DACL rejected'))
    await expect(rpcRequest(state, { command: 'health' })).rejects.toThrow('published file DACL rejected')
    verifyState.mockResolvedValueOnce(undefined)
    await expect(rpcRequest(state, { command: 'health' })).resolves.toEqual(response)
    expect(verifyState).toHaveBeenLastCalledWith(state, false)
  } finally {
    await worker.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
