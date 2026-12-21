import type { Inbound, Media } from '../../core/persistence.ts'
import { CDN } from './client.ts'

export function parseInbound(raw: any, owner: string): Inbound | undefined {
  const id = String(raw?.message_id ?? raw?.seq ?? '')
  if (!id || id.length > 256 || raw?.from_user_id !== owner || raw.message_type !== 1 ||
      (raw.group_id || raw.chat_type === 'group') || !Array.isArray(raw.item_list)) return undefined
  const texts: string[] = []
  const media: Media[] = []
  for (const item of raw.item_list.slice(0, 24)) {
    const quote = item?.ref_msg?.message_item?.text_item?.text ?? item?.ref_msg?.title
    if (typeof quote === 'string' && quote) texts.push(`[引用，仅作上下文] ${quote.slice(0, 4000)}`)
    const text = item?.type === 1 ? item.text_item?.text
      : item?.type === 3 ? item.voice_item?.text ?? '[收到微信语音，未提供转写]' : null
    if (typeof text === 'string') texts.push(text)
    const value = item?.type === 2 ? item.image_item
      : item?.type === 4 ? item.file_item : item?.type === 5 ? item.video_item : null
    const reference = value?.media
    if (!reference || media.length >= 4) continue
    const encrypted = reference.encrypt_query_param
    const url = typeof encrypted === 'string' && encrypted
      ? `${CDN}/download?${new URLSearchParams({ encrypted_query_param: encrypted })}`
      : reference.full_url
    if (typeof url !== 'string' || url.length > 8192) continue
    const key = typeof value.aeskey === 'string' && /^[0-9a-f]{32}$/i.test(value.aeskey)
      ? Buffer.from(value.aeskey, 'hex').toString('base64') : reference.aes_key
    const name = typeof value.file_name === 'string' ? value.file_name.slice(0, 160) : undefined
    media.push({ url, key: typeof key === 'string' ? key.slice(0, 128) : undefined, name,
      kind: item.type === 2 ? 'image' : item.type === 5 ? 'video' : 'file' })
  }
  return {
    id, peer: owner, text: texts.join('\n').trim().slice(0, 32_000), media, at: Date.now(),
    context: typeof raw.context_token === 'string' ? raw.context_token.slice(0, 8192) : undefined
  }
}
