import { join } from 'node:path'
import { unlink } from 'node:fs/promises'
import { loadState, saveState } from './persistence.ts'

type Secrets = {
  get(key: string): Promise<string | null | undefined>
  set(key: string, value: string): Promise<unknown>
  delete(key: string): Promise<unknown>
}

export class CredentialUnavailable extends Error {}
export class CredentialMissing extends CredentialUnavailable {}

export class Credentials {
  constructor(private secrets: Secrets, private directory: string, private protectedStore: () => Promise<boolean>,
    readonly supportsFallback = process.platform === 'linux') {}

  private path(key: string) {
    if (!/^(?:weixin|qq)-[0-9a-f-]{36}$/.test(key)) throw new CredentialUnavailable()
    return join(this.directory, 'credentials', key + '.json')
  }

  async read(key: string) {
    const fallback = this.supportsFallback ? await loadState<string | null>(this.path(key), null) : null
    if (await this.protectedStore()) {
      let saved
      try {
        saved = await this.secrets.get(key)
      } catch {
        if (fallback) return fallback
        throw new CredentialUnavailable()
      }
      if (saved) {
        if (saved === fallback) await this.removeFallback(key)
        return saved
      }
      // An empty result is never a valid credential. Only migrate a known local copy.
      if (fallback) {
        try {
          await this.secrets.set(key, fallback)
          if (await this.secrets.get(key) === fallback) await this.removeFallback(key)
        } catch {}
        return fallback
      }
      throw new CredentialMissing()
    }
    if (fallback) return fallback
    throw new CredentialUnavailable()
  }

  async write(key: string, value: string) {
    if (!value) throw new CredentialUnavailable()
    if (await this.protectedStore()) {
      try {
        await this.secrets.set(key, value)
        return
      } catch {}
    }
    if (!this.supportsFallback) throw new CredentialUnavailable()
    await saveState(this.path(key), value)
  }

  async hasFallback(key: string) {
    return this.supportsFallback && Boolean(key) && Boolean(await loadState<string | null>(this.path(key), null))
  }

  private async removeFallback(key: string) {
    await unlink(this.path(key)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }

  async delete(key: string) {
    if (this.supportsFallback) await this.removeFallback(key)
    await this.secrets.delete(key)
  }
}
