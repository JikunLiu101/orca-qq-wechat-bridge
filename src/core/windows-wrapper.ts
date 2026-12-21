import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile, link } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDirectory, privateDirectory } from './persistence.ts'

const entry = '@echo off\r\nrem Managed by Orca IM Bridge\r\nnode "%~dp0src\\cli.ts" %*\r\n'
const sources = ['scripts/windows-pipe-acl.ps1', 'src/cli.ts', 'src/core/outbound-rpc.ts', 'src/core/persistence.ts',
  'src/core/platform.ts', 'src/channels/qq/policy.ts', 'src/channels/qq/access.ts', 'vendor/proper-lockfile.mjs',
  'vendor/licenses/graceful-fs-BlueOak-1.0.0.txt', 'vendor/licenses/proper-lockfile-MIT.txt',
  'vendor/licenses/retry-MIT.txt', 'vendor/licenses/signal-exit-ISC.txt', 'THIRD-PARTY-NOTICES']

export async function installWindowsWrapper(directory = dataDirectory()) {
  await privateDirectory(directory)
  const destination = join(directory, 'orca-im-bridge.cmd')
  await install(destination, Buffer.from(entry), true, true)
  for (const source of sources) {
    const contents = await readFile(fileURLToPath(new URL('../../' + source, import.meta.url)))
    await install(join(directory, source), contents)
  }
  const packageJson = await readFile(fileURLToPath(new URL('../../scripts/cli-package.json', import.meta.url)))
  await install(join(directory, 'package.json'), packageJson)
  await install(destination, Buffer.from(entry), true)
}

async function install(path: string, contents: Buffer, launcher = false, verify = false) {
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (info && !info.isFile()) throw new Error('CLI destination requires a regular file')
  if (info) {
    const previous = await readFile(path)
    if (previous.equals(contents)) return
    if (launcher && previous.toString().split(/\r?\n/)[1] !== 'rem Managed by Orca IM Bridge') {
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
