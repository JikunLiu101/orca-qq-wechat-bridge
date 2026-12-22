import { rememberAnswer } from '../channels/qq/threads.ts'
import type { SupportPolicy } from './support.ts'
import type { QQReference } from './persistence.ts'
import { permitsQQJob } from '../channels/qq/access.ts'
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { lstatSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, isAbsolute } from 'node:path'
import type { Channel } from '../protocol.ts'
import { outboundDirectory, outboundFile } from './media.ts'
import { nextMsgSeq } from '../channels/qq/policy.ts'
import { onWindows, guardAddress, pipeAddress, secureWindowsPipe } from './platform.ts'
import { loadState, saveState, privateDirectory, QUEUE_LIMIT, type Job, type StateStore } from './persistence.ts'

export type Request =
  | { command: 'health' | 'status' }
  | { command: 'receipt'; channel: Channel; id: string }
  | { command: 'send'; channel: Channel; peer: 'owner'; text: string; filePaths: string[] }
export type Response = { ok: true; result: unknown } | { ok: false; error: string }

const MAX_REQUEST = 160 * 1024
const socketFault = (error: unknown) => (error as NodeJS.ErrnoException)?.code
export const isChannel = (value: unknown): value is Channel => value === 'weixin' || value === 'qq'
export const isJobId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

export function parseRequest(value: any): Request {
  if (value?.command === 'health' || value?.command === 'status') return { command: value.command }
  if (!isChannel(value?.channel)) throw new Error('invalid_request')
  if (value.command === 'receipt' && isJobId(value.id)) return { command: 'receipt', channel: value.channel, id: value.id }
  if (value.command !== 'send' || value.peer !== 'owner' || typeof value.text !== 'string' ||
      value.text.length > 32_000 || !Array.isArray(value.filePaths) || value.filePaths.length > 4 ||
      !value.filePaths.every((path: unknown) => typeof path === 'string' && path.length <= 4096 &&
        !path.includes('\0') && isAbsolute(path)) || (!value.text.trim() && !value.filePaths.length)) {
    throw new Error('invalid_request')
  }
  return { command: 'send', channel: value.channel, peer: 'owner', text: value.text, filePaths: value.filePaths }
}

export class OutboundRpc {
  private server?: Server
  private pipe?: { id: string; token: string }
  private published = false
  private guard?: Server
  private releaseLock?: () => Promise<void>
  private sockets = new Set<Socket>()
  private path: string
  private handle: (request: Request) => Promise<Response>
  constructor(path: string, handle: (request: Request) => Promise<Response>) {
    this.path = path
    this.handle = handle
  }

  private async clearStale() {
    const before = await lstat(this.path).catch(error => {
      if (socketFault(error) === 'ENOENT') return null
      throw error
    })
    if (!before) return
    if (!before.isSocket() || before.uid !== process.getuid?.()) throw new Error('Unexpected RPC endpoint')
    const stale = await new Promise<boolean>(resolve => {
      const probe = createConnection(this.path)
      probe.setTimeout(1000)
      probe.once('timeout', () => { resolve(false); probe.destroy() })
      probe.once('connect', () => { resolve(false); probe.destroy() })
      probe.once('error', error => { resolve(socketFault(error) === 'ECONNREFUSED') })
    })
    if (!stale) throw new Error('Worker RPC is already active')
    let current
    try { current = lstatSync(this.path) } catch (error) {
      if (socketFault(error) === 'ENOENT') return
      throw error
    }
    if (!current.isSocket() || current.ino !== before.ino || current.dev !== before.dev) {
      throw new Error('Worker RPC endpoint changed')
    }
    unlinkSync(this.path)
  }

  async start() {
    if (onWindows) return this.startPipe()
    if (Buffer.byteLength(this.path) > 103) throw new Error('Worker socket path is too long')
    await privateDirectory(dirname(this.path))
    if (process.platform === 'darwin') {
      const { default: lockfile } = await import('../../vendor/proper-lockfile.mjs')
      const lock = lockfile.lock
      this.releaseLock = await lock(this.path, { realpath: false })
    }
    // On Linux an abstract listener serializes stale-file recovery. It accepts
    // no requests and disappears when the process exits.
    if (process.platform === 'linux') {
      const guard = createServer(socket => socket.destroy())
      await listen(guard, `\0${this.path}`)
      this.guard = guard
    }
    try {
      await this.clearStale()
      const server = createServer({ allowHalfOpen: true }, socket => this.accept(socket))
      server.maxConnections = 16
      await listen(server, this.path)
      this.server = server
      await chmod(this.path, 0o600)
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  private async startPipe() {
    await privateDirectory(dirname(this.path))
    const guard = createServer(socket => socket.destroy())
    await listen(guard, guardAddress(this.path))
    this.guard = guard
    try {
      const stale = await lstat(this.path).catch(error => {
        if (socketFault(error) !== 'ENOENT') throw error
      })
      if (stale) {
        if (!stale.isFile()) throw new Error('Unexpected RPC state file')
        await unlink(this.path)
      }
      const pipe = { id: randomUUID(), token: randomBytes(32).toString('hex') }
      const server = createServer({ allowHalfOpen: true }, socket => {
        if (this.pipe) this.accept(socket)
        else socket.destroy()
      })
      server.maxConnections = 16
      await listen(server, pipeAddress(pipe.id), onWindows)
      this.server = server
      // Node's readableAll/writableAll options do not produce the required
      // kernel DACL on every supported Windows build. Apply and verify a
      // protected descriptor before publishing the pipe name and token.
      await secureWindowsPipe(pipeAddress(pipe.id))
      this.pipe = pipe
      await saveState(this.path, pipe)
      this.published = true
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  private accept(socket: Socket) {
    this.sockets.add(socket)
    const chunks: Buffer[] = []
    let size = 0
    socket.setTimeout(5000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('close', () => this.sockets.delete(socket))
    let handled = false
    socket.on('data', (part: Buffer) => {
      size += part.length
      if (size > MAX_REQUEST) socket.destroy()
      else {
        chunks.push(part)
        if (this.pipe && part.includes(10)) void respond()
      }
    })
    socket.on('end', () => { if (!this.pipe) void respond() })
    const respond = async () => {
      if (handled) return
      handled = true
      let request: Request
      try {
        const payload = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
        if (this.pipe) {
          if (typeof payload?.token !== 'string' || !/^[a-f0-9]{64}$/.test(payload.token) ||
              !timingSafeEqual(Buffer.from(payload.token), Buffer.from(this.pipe.token))) {
            socket.destroy()
            return
          }
        }
        request = parseRequest(payload)
      } catch {
        socket.end(JSON.stringify({ ok: false, error: 'invalid_request' }))
        return
      }
      try {
        socket.end(JSON.stringify(await this.handle(request)))
      } catch {
        socket.end(JSON.stringify({ ok: false, error: 'worker_unavailable' }))
      }
    }
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy()
    this.pipe = undefined
    if (this.published) await unlink(this.path).catch(() => {})
    this.published = false
    if (this.server) await close(this.server)
    if (this.guard) await close(this.guard)
    const release = this.releaseLock
    this.releaseLock = undefined
    await release?.()
    this.server = undefined
    this.guard = undefined
  }
}

function listen(server: Server, path: string, restrictedPipe = false) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    const options = restrictedPipe ? { path, readableAll: false, writableAll: false } : path
    server.listen(options, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function close(server: Server) {
  return new Promise<void>(resolve => server.close(() => resolve()))
}

export async function rpcRequest(path: string, request: Request, signal?: AbortSignal): Promise<Response> {
  let payload: Request | (Request & { token: string }) = request
  if (onWindows) {
    const pipe = await loadState<{ id: string; token: string } | null>(path, null, 'pipe')
    if (!pipe || !isJobId(pipe.id) || !/^[a-f0-9]{64}$/.test(pipe.token)) throw new Error('IM worker unavailable')
    path = pipeAddress(pipe.id)
    payload = { ...request, token: pipe.token }
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal })
    let reply = ''
    socket.setTimeout(8000, () => socket.destroy(new Error('Worker response timed out')))
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      const message = JSON.stringify(payload)
      if (onWindows) socket.write(message + '\n')
      else socket.end(message)
    })
    socket.on('error', () => reject(new Error('IM worker unavailable')))
    socket.on('data', part => {
      reply += part
      if (reply.length > MAX_REQUEST) socket.destroy(new Error('Worker response too large'))
    })
    socket.once('end', () => {
      try { resolve(JSON.parse(reply)) } catch { reject(new Error('Invalid worker response')) }
    })
    socket.once('close', () => reject(new Error('IM worker unavailable')))
  })
}

export function queueJob(peer: string, text: string, files: string[], replyId?: string): Job {
  return { id: randomUUID(), peer, text, files, next: 0, phase: 'queued', ...(replyId ? { replyId } : {}) }
}

export class Outbox {
  private task?: Promise<void>
  private signal?: AbortSignal
  private store: StateStore
  private channel: Channel
  private countParts: (job: Job) => number
  private sendPart: (job: Job, signal: AbortSignal) => Promise<void | QQReference>
  private changed: (status?: 'sent' | 'failed' | 'uncertain') => void
  private directory: string
  private getSupport: () => SupportPolicy | undefined

  constructor(store: StateStore, channel: Channel,
    countParts: (job: Job) => number, sendPart: (job: Job, signal: AbortSignal) => Promise<void | QQReference>,
    changed: (status?: 'sent' | 'failed' | 'uncertain') => void, directory = outboundDirectory(),
    getSupport: () => SupportPolicy | undefined = () => undefined) {
    this.getSupport = getSupport
    this.store = store
    this.channel = channel
    this.countParts = countParts
    this.sendPart = sendPart
    this.changed = changed
    this.directory = directory
  }

  async accept(request: Extract<Request, { command: 'send' }>): Promise<Response> {
    try {
      await Promise.all(request.filePaths.map(path => outboundFile(path, this.directory, this.signal)))
    } catch {
      return { ok: false, error: 'invalid_attachment' }
    }
    const result = await this.store.update(state => {
      const data = state[this.channel]
      if (!data.enabled || !data.peer || !data.outboundAllowed) return { ok: false, error: 'destination_not_allowed' } as const
      if (data.outbox.length + data.inbox.length >= QUEUE_LIMIT) return { ok: false, error: 'outbound_queue_full' } as const
      let replyId: string | undefined
      if (this.channel === 'qq') {
        const latest = data.replies.findLast(reply => !reply.group && (!reply.peer || reply.peer === data.peer))
        if (!latest) return { ok: false, error: 'qq_passive_reply_unavailable' } as const
        try {
          nextMsgSeq(latest.seq, latest.at / 1000, Date.now() / 1000)
        } catch {
          return { ok: false, error: 'qq_passive_reply_unavailable' } as const
        }
        replyId = latest.id
      }
      const job = queueJob(data.peer, request.text, request.filePaths, replyId)
      job.proactive = true
      data.outbox.push(job)
      return { ok: true, result: { id: job.id, status: 'queued' } } as const
    })
    this.kick()
    return result
  }

  start(signal: AbortSignal) {
    this.signal = signal
    this.kick()
  }

  kick() {
    const signal = this.signal
    if (this.task || !signal || signal.aborted || !this.store.read()[this.channel].outbox.length) return
    let storageFailed = false
    this.task = this.drain(signal).catch(() => {
      storageFailed = true
      this.changed('failed')
    }).finally(() => {
      this.task = undefined
      if (!storageFailed) this.kick()
    })
  }

  async stop() { await this.task; this.signal = undefined }

  private async drain(signal: AbortSignal) {
    while (!signal.aborted) {
      const job = this.store.read()[this.channel].outbox[0]
      if (!job) return
      let receipt: 'sent' | 'failed' | 'uncertain' | undefined
      const current = this.store.read()[this.channel]
      if (this.channel === 'qq' ? !permitsQQJob(current, job, this.getSupport())
        : current.peer !== job.peer || (job.proactive && !current.outboundAllowed)) {
        receipt = 'failed'
      } else if (this.channel === 'qq' && job.phase === 'sending') {
        receipt = 'uncertain'
      } else if (job.next >= this.countParts(job)) {
        receipt = 'sent'
      } else {
        if (job.phase !== 'sending') await this.store.update(state => {
          state[this.channel].outbox[0].phase = 'sending'
        })
        if (signal.aborted) return
        let sent: QQReference | void = undefined
        try {
          sent = await this.sendPart(job, signal)
        } catch (error) {
          if (signal.aborted) return
          receipt = error instanceof UncertainDelivery ? 'uncertain' : 'failed'
        }
        if (!receipt) await this.store.update(state => {
          const head = state[this.channel].outbox[0]
          // Persist each confirmed QQ part and advance its cursor atomically.
          if (this.channel === 'qq' && sent && permitsQQJob(state.qq, head, this.getSupport())) {
            rememberAnswer(state.qq, head, sent)
          }
          head.next++
          head.phase = 'queued'
        })
      }
      if (receipt) {
        await this.store.update(state => {
          const data = state[this.channel]
          data.outbox.shift()
          data.receipts = [...data.receipts, { id: job.id, result: receipt! }].slice(-256)
        })
        this.changed(receipt)
      }
    }
  }
}

export class UncertainDelivery extends Error {}
