import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { dataDirectory, onWindows, windowsOwned } from './platform.ts'

export const outboundDirectory = (stateDir = dataDirectory()) => join(stateDir, 'outbox')

function inside(directory: string, path: string) {
  const child = relative(directory, path)
  return Boolean(child && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))
}

export async function outboundFile(path: string, directory: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!isAbsolute(path) || path.split(onWindows ? /[\\/]/ : '/').includes('..') || !inside(directory, path) ||
      (onWindows && (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(':')))) {
    throw new Error('Attachment must be inside the outbound directory')
  }
  const info = await lstat(directory)
  if (!info.isDirectory() || (!onWindows && (info.uid !== process.getuid?.() || (info.mode & 0o077)))) {
    throw new Error('Outbound directory must be private')
  }
  const [root, file] = await Promise.all([realpath(directory), realpath(path)])
  if (!inside(root, file) || !(await lstat(file)).isFile()) {
    throw new Error('Attachment must be a regular file inside the outbound directory')
  }
  signal?.throwIfAborted()
  return file
}

export function serviceUrl(raw: string, hosts: readonly string[], protocol = 'https:'): URL {
  const url = new URL(raw)
  if (url.protocol !== protocol || url.username || url.password || url.port || url.hash || !hosts.includes(url.hostname)) {
    throw new Error('Service URL refused')
  }
  return url
}

export function timeout(signal: AbortSignal | undefined, ms: number) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export async function limitedBody(response: Response, bytes: number) {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, size)
      size += value.length
      if (size > bytes) throw new Error('Response too large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function download(url: URL, max: number, signal: AbortSignal, fetcher = fetch) {
  const response = await fetcher(url, { redirect: 'error', signal: timeout(signal, 30_000) })
  if (!response.ok) throw new Error('Attachment download failed')
  return limitedBody(response, max)
}

export async function readAttachment(path: string, max: number, signal: AbortSignal, directory = outboundDirectory()) {
  const canonical = await outboundFile(path, directory, signal)
  if (onWindows && !await windowsOwned(canonical)) {
    throw new Error('Attachment must be a user-owned regular file')
  }
  const fd = await open(canonical, onWindows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || !stat.size || stat.size > max || (!onWindows && stat.uid !== process.getuid?.())) {
      throw new Error('Attachment must be a user-owned regular file within the size limit')
    }
    const current = await outboundFile(path, directory, signal)
    const entry = await lstat(current)
    if (current !== canonical || stat.dev !== entry.dev || stat.ino !== entry.ino) {
      throw new Error('Attachment changed while opening')
    }
    const data = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < data.length) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(data, size, data.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== stat.size) throw new Error('Attachment changed while reading')
    return { data: data.subarray(0, size), name: basename(canonical) }
  } finally {
    await fd.close()
  }
}

export function chunks(text: string, max: number) {
  const parts: string[] = []
  const points = Array.from(text)
  for (let start = 0; start < points.length;) {
    const end = Math.min(start + max, points.length)
    let split = end
    if (end < points.length) {
      const newline = points.lastIndexOf('\n', end - 1)
      if (newline >= start + Math.floor(max / 2)) split = newline + 1
    }
    parts.push(points.slice(start, split).join(''))
    start = split
  }
  return parts
}
