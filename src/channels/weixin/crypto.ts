import { createCipheriv, createDecipheriv } from 'node:crypto'
export function aesEncrypt(data: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error('iLink AES key must be 16 bytes')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(data), cipher.final()])
}
export function aesDecrypt(data: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error('iLink AES key must be 16 bytes')
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(data), decipher.final()])
}
