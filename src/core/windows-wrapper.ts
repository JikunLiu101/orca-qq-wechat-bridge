import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile, link } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dataDirectory, privateDirectory } from './persistence.ts'

const entry = '@echo off\r\nrem Managed by Orca QQ WeChat Bridge\r\nnode "%~dp0src\\cli.ts" %*\r\n'
const sources = ['scripts/windows-pipe-acl.ps1', 'src/cli.ts', 'src/core/outbound-rpc.ts', 'src/core/persistence.ts',
  'src/core/platform.ts', 'src/core/media.ts', 'src/channels/qq/policy.ts', 'src/channels/qq/access.ts',
  'src/channels/qq/threads.ts', 'src/protocol.ts', 'vendor/proper-lockfile.mjs',
  'vendor/licenses/graceful-fs-BlueOak-1.0.0.txt', 'vendor/licenses/proper-lockfile-MIT.txt',
  'vendor/licenses/retry-MIT.txt', 'vendor/licenses/signal-exit-ISC.txt', 'THIRD-PARTY-NOTICES']

async function location(path: string) {
  return lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
}

async function safeParents(directory: string, source: string) {
  let parent = directory
  for (const part of source.split('/').slice(0, -1)) {
    parent = join(parent, part)
    const info = await location(parent)
    if (info && !info.isDirectory()) throw new Error('CLI directory must not be a link')
  }
}

const sourceBytes = (source: string) => readFile(new URL('../../' + source, import.meta.url))
const files = [...sources.map(source => [source, source] as const), ['scripts/cli-package.json', 'package.json'] as const]

export async function installWindowsWrapper(directory = dataDirectory()) {
  await privateDirectory(directory)
  const destination = join(directory, 'orca-qq-wechat-bridge.cmd')
  await install(destination, Buffer.from(entry), true, true)
  for (const [source, target] of files) {
    await safeParents(directory, target)
    await install(join(directory, target), await sourceBytes(source))
  }
  await install(destination, Buffer.from(entry), true)
}

export async function uninstallWindowsWrapper(directory = dataDirectory()) {
  if (!await location(directory)) return
  await privateDirectory(directory)
  const destination = join(directory, 'orca-qq-wechat-bridge.cmd')
  await install(destination, Buffer.from(entry), true, true)
  for (const [source, target] of files) {
    await safeParents(directory, target)
    const path = join(directory, target)
    if ((await location(path))?.isFile() && (await readFile(path)).equals(await sourceBytes(source))) {
      await unlink(path)
    }
  }
  if (await location(destination)) {
    await install(destination, Buffer.from(entry), true, true)
    await unlink(destination)
  }
}

async function install(path: string, contents: Buffer, launcher = false, verify = false) {
  const info = await location(path)
  if (info && !info.isFile()) throw new Error('CLI destination requires a regular file')
  if (info) {
    const previous = await readFile(path)
    if (previous.equals(contents)) return
    if (launcher && previous.toString().split(/\r?\n/)[1] !== 'rem Managed by Orca QQ WeChat Bridge') {
      throw new Error('Unrelated CLI entry already exists')
    }
  }
  if (verify) return
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, contents, { flag: 'wx' })
  try {
    if (launcher && !info) await link(temporary, path)
    else await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
