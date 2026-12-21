import { extname } from 'node:path'
import { download, readAttachment, serviceUrl } from '../../core/media.ts'
import type { Media } from '../../core/persistence.ts'
import type { QQClient } from './client.ts'

const HOSTS = ['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn',
  'c2cpicdw.qpic.cn', 'multimedia.qq.com', 'grouptalk.c2c.qq.com']
export const DEFAULT_UPLOAD_BYTES = 3_700_000

export function downloadQQ(media: Media, signal: AbortSignal, fetcher = fetch) {
  return download(serviceUrl(media.url, HOSTS), 20 * 1024 * 1024, signal, fetcher)
}

export async function uploadQQ(client: QQClient, peer: string, path: string, signal: AbortSignal,
  max = DEFAULT_UPLOAD_BYTES, group?: string, authorize?: () => void, directory?: string) {
  const { data, name } = await readAttachment(path, max, signal, directory)
  const ext = extname(name).toLowerCase()
  const fileType = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext) ? 1
    : ['.mp4', '.mov'].includes(ext) ? 2 : ['.silk', '.wav', '.mp3'].includes(ext) ? 3 : 4
  const response = await client.api(`/v2/${group ? `groups/${group}` : `users/${peer}`}/files`, signal, {
    file_type: fileType, file_name: name, file_data: data.toString('base64'), srv_send_msg: false
  }, authorize)
  if (typeof response.file_info !== 'string' || !response.file_info) throw new Error('QQ upload receipt unavailable')
  return { msg_type: 7, media: { file_info: response.file_info } }
}
