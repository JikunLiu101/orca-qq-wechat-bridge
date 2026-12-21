import { expect, test, vi } from 'vitest'
import { join } from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { rpcTempRoot } from './helpers/platform.ts'
import { windowsAclEnvironment, secureWindowsPipe, protectWindowsStateFile, assertWindowsPipeState } from '../src/core/platform.ts'
import { OutboundRpc, rpcRequest } from '../src/core/outbound-rpc.ts'

const endpoints = vi.hoisted(() => ({ directory: '' }))
vi.mock(import('../src/core/platform.ts'), async original => {
  const platform = await original()
  return {
    ...platform,
    onWindows: true,
    guardAddress: platform.onWindows ? platform.guardAddress : (path: string) => path + '.guard',
    pipeAddress: platform.onWindows ? platform.pipeAddress : (id: string) => join(endpoints.directory, id + '.sock'),
    windowsPrivate: vi.fn().mockResolvedValue(undefined),
    secureWindowsPipe: vi.fn(),
    protectWindowsStateFile: vi.fn(),
    assertWindowsPipeState: vi.fn()
  }
})

test('Windows ACL child environment replaces inherited PSModulePath only for PowerShell', () => {
  const env = windowsAclEnvironment({ SystemRoot: 'C:\\Windows', pSmOdUlEpAtH: 'C:\\pwsh7;C:\\bad', KEEP_ME: 'yes' })
  expect(env.PSModulePath).toBe(join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'))
  expect(Object.keys(env).filter(key => key.toLowerCase() === 'psmodulepath')).toEqual(['PSModulePath'])
  expect(env.KEEP_ME).toBe('yes')
})

test('Windows RPC publishes only after both ACLs are verified and rolls back on failure', async () => {
  const directory = await mkdtemp(join(rpcTempRoot, 'oim-win-'))
  endpoints.directory = directory
  const state = join(directory, 'pipe.json')
  const response = { ok: true, result: 'ready' } as const
  const worker = new OutboundRpc(state, async () => response)
  const verifyPipe = vi.mocked(secureWindowsPipe)
  const protectState = vi.mocked(protectWindowsStateFile)
  const verifyState = vi.mocked(assertWindowsPipeState)
  try {
    await writeFile(state, '{}')
    verifyPipe.mockImplementationOnce(async () => {
      await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })
      throw new Error('pipe DACL rejected')
    })
    await expect(worker.start()).rejects.toThrow('pipe DACL rejected')
    expect(protectState).not.toHaveBeenCalled()
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })

    verifyPipe.mockResolvedValue(undefined)
    protectState.mockRejectedValueOnce(new Error('file DACL rejected'))
    await expect(worker.start()).rejects.toThrow('file DACL rejected')
    await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })

    protectState.mockImplementationOnce(async temporary => {
      expect(verifyPipe).toHaveBeenCalledTimes(3)
      await expect(readFile(temporary, 'utf8')).resolves.toBe('')
      await expect(readFile(state)).rejects.toMatchObject({ code: 'ENOENT' })
    })
    await worker.start()
    verifyState.mockRejectedValueOnce(new Error('published file DACL rejected'))
    await expect(rpcRequest(state, { command: 'health' })).rejects.toThrow('published file DACL rejected')
    verifyState.mockResolvedValueOnce(undefined)
    await expect(rpcRequest(state, { command: 'health' })).resolves.toEqual(response)
    expect(verifyState).toHaveBeenLastCalledWith(state)
  } finally {
    await worker.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
