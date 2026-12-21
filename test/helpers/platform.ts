import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { protectWindowsStateFile } from '../../src/core/platform.ts'

export const rpcTempRoot = process.platform === 'darwin' ? '/tmp' : tmpdir()
export const rpcStatePath = (directory: string) =>
  join(directory, process.platform === 'win32' ? 'pipe.json' : 'worker.sock')

// Elevated Windows tokens can give new files a group owner. A valid upload
// fixture must be owned by the current user, just like a real attachment.
export async function writeOwnedAttachment(path: string, data: string | Buffer) {
  await writeFile(path, data)
  if (process.platform === 'win32') await protectWindowsStateFile(path)
}

export const diskWait = { timeout: process.platform === 'win32' ? 20_000 : 1_000 }
