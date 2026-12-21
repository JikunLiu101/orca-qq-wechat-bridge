import { expect, test, vi } from 'vitest'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { download, outboundDirectory, readAttachment, serviceUrl } from '../src/core/media.ts'
import { privateDirectory } from '../src/core/persistence.ts'
import { uploadQQ, DEFAULT_UPLOAD_BYTES } from '../src/channels/qq/media.ts'
import { writeOwnedAttachment } from './helpers/platform.ts'
import { downloadWeixin } from '../src/channels/weixin/media.ts'
test('media URL allowlists and exact attachment limits are enforced', async () => {
  expect(serviceUrl('https://novac2c.cdn.weixin.qq.com/c2c', ['novac2c.cdn.weixin.qq.com']).hostname).toBe('novac2c.cdn.weixin.qq.com')
  expect(() => serviceUrl('https://evil.example/c2c', ['novac2c.cdn.weixin.qq.com'])).toThrow('refused')
  const dir = await mkdtemp(join(tmpdir(), 'media-'))
  try {
    const outbox = outboundDirectory(dir)
    await privateDirectory(outbox)
    const path = join(outbox, 'x.bin'); await writeOwnedAttachment(path, Buffer.alloc(DEFAULT_UPLOAD_BYTES))
    await expect(readAttachment(path, DEFAULT_UPLOAD_BYTES, new AbortController().signal, outbox)).resolves.toMatchObject({ data: expect.any(Buffer) })
    await writeFile(path, Buffer.alloc(DEFAULT_UPLOAD_BYTES + 1))
    await expect(readAttachment(path, DEFAULT_UPLOAD_BYTES, new AbortController().signal, outbox)).rejects.toThrow('size limit')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
test('Weixin exact 20 MiB response is accepted and one extra byte is rejected', async () => {
  const stream = (extra: number) => new ReadableStream({
    start(controller) { for (let index = 0; index < 20 + extra; index++) controller.enqueue(new Uint8Array(1024 * 1024)); controller.close() }
  })
  await expect(downloadWeixin({ kind: 'file', url: 'https://novac2c.cdn.weixin.qq.com/c2c/file' }, new AbortController().signal, vi.fn().mockResolvedValue(new Response(stream(0))))).resolves.toHaveLength(20 * 1024 * 1024)
  await expect(downloadWeixin({ kind: 'file', url: 'https://novac2c.cdn.weixin.qq.com/c2c/file' }, new AbortController().signal, vi.fn().mockResolvedValue(new Response(stream(1))))).rejects.toThrow('too large')
})
test('download cancellation propagates and QQ upload errors are surfaced', async () => {
  const controller = new AbortController(); controller.abort()
  await expect(download(new URL('https://multimedia.qq.com/file'), 100, controller.signal, vi.fn())).rejects.toThrow()
  const dir = await mkdtemp(join(tmpdir(), 'qq-upload-'))
  const outbox = outboundDirectory(dir)
  const path = join(outbox, 'x.txt')
  try {
    await privateDirectory(outbox)
    await writeOwnedAttachment(path, 'hello')
    const client = { api: vi.fn().mockResolvedValue({}) } as any
    await expect(uploadQQ(client, 'fixture-peer-00000000', path, new AbortController().signal, undefined, undefined, undefined, outbox)).rejects.toThrow('receipt')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('outbound reads refuse parent traversal, sibling paths and directory links escaping outbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'im-outbound-files-'))
  const outbox = outboundDirectory(root)
  const signal = new AbortController().signal
  try {
    await privateDirectory(outbox)
    const outside = join(root, 'local.txt')
    await writeFile(outside, 'local file')
    await writeOwnedAttachment(join(outbox, 'report.txt'), 'report')
    await symlink(root, join(outbox, 'linked'), 'junction')
    await expect(readAttachment(join(outbox, 'report.txt'), 100, signal, outbox))
      .resolves.toEqual({ data: Buffer.from('report'), name: 'report.txt' })
    for (const path of [outside, outbox + '/../local.txt', join(outbox, 'linked', 'local.txt')]) {
      await expect(readAttachment(path, 100, signal, outbox)).rejects.toThrow('outbound directory')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
