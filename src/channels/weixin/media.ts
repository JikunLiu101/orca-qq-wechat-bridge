import { createHash, randomBytes } from 'node:crypto'
import { extname } from 'node:path'
import { download, readAttachment, serviceUrl, timeout } from '../../core/media.ts'
import type { Media } from '../../core/persistence.ts'
import { aesDecrypt, aesEncrypt } from './crypto.ts'
import { CDN, CDN_HOSTS, responseCodes, type WeixinClient } from './client.ts'

const MAX_MEDIA = 20 * 1024 * 1024

export function parseAesKey(base64: string) {
  const key = Buffer.from(base64, 'base64')
  if (key.length === 16) return key
  if (key.length === 32 && /^[0-9a-f]{32}$/i.test(key.toString('ascii'))) return Buffer.from(key.toString('ascii'), 'hex')
  throw new Error('Invalid iLink media key')
}

export async function downloadWeixin(media: Media, signal: AbortSignal, fetcher = fetch) {
  const response = await download(serviceUrl(media.url, CDN_HOSTS), MAX_MEDIA + 16, signal, fetcher)
  return media.key ? aesDecrypt(response, parseAesKey(media.key)) : response
}

export async function uploadWeixin(client: WeixinClient, peer: string, path: string, signal: AbortSignal, directory?: string) {
  const { data, name } = await readAttachment(path, MAX_MEDIA, signal, directory)
  const ext = extname(name).toLowerCase()
  const type = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext) ? 1
    : ['.mp4', '.mov', '.webm'].includes(ext) ? 2 : 3
  const filekey = randomBytes(16).toString('hex')
  const aeskey = randomBytes(16)
  const ciphertext = aesEncrypt(data, aeskey)
  const md5 = createHash('md5').update(data).digest('hex')
  const body = {
    filekey, media_type: type, to_user_id: peer, rawsize: data.length, rawfilemd5: md5,
    filesize: ciphertext.length, no_need_thumb: true, aeskey: aeskey.toString('hex')
  }
  const ticket = await client.request('getuploadurl', signal, { body })
  if (responseCodes(ticket).some(code => code !== 0) || (!ticket.upload_full_url && !ticket.upload_param)) {
    throw new Error('iLink upload ticket unavailable')
  }
  const query = new URLSearchParams({ encrypted_query_param: ticket.upload_param ?? '', filekey })
  const url = serviceUrl(ticket.upload_full_url || `${CDN}/upload?${query}`, CDN_HOSTS)
  const response = await client.fetcher(url, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(ciphertext), redirect: 'error', signal: timeout(signal, 45_000)
  })
  const encrypted = response.headers.get('x-encrypted-param')
  await response.body?.cancel()
  if (!response.ok || !encrypted) throw new Error('iLink media upload failed')
  const media = {
    encrypt_query_param: encrypted, aes_key: Buffer.from(aeskey.toString('hex')).toString('base64'), encrypt_type: 1
  }
  if (type === 1) return { type: 2, image_item: { media, mid_size: ciphertext.length } }
  if (type === 2) return { type: 5, video_item: { media, video_size: ciphertext.length } }
  return { type: 4, file_item: { media, file_name: name, len: String(data.length), md5 } }
}
