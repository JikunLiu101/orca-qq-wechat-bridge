import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { onWindows } from './platform.ts'
import type { TurnState } from '../protocol.ts'
import type { AgentOperation } from './persistence.ts'

type Params = Record<string, unknown>
type Rpc = (method: string, params?: Params, signal?: AbortSignal, ms?: number) => Promise<any>
type NativeClient = { call(method: string, params?: Params, options?: { timeoutMs: number; signal?: AbortSignal }): Promise<any> }
type ClientConstructor = new (path?: string, timeout?: number, pairing?: null, environment?: null) => NativeClient
export type Bot = { id: string; name: string; agent: string; worktree: string; homeChat?: string }

const require = createRequire(import.meta.url)
const CLIENT_FILE = 'app.asar.unpacked/out/cli/runtime/client.js'
const CHILD = `
const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const { RuntimeClient } = require(process.argv[1]);
new RuntimeClient(undefined, request.ms, null, null)
  .call(request.method, request.params, { timeoutMs: request.ms })
  .then(value => process.stdout.write(JSON.stringify(value)), () => { process.exitCode = 1 });
`

async function resolveInstallation() {
  const runtime = process as NodeJS.Process & { resourcesPath?: string }
  const candidates = [runtime.resourcesPath && {
    electron: process.execPath, module: join(runtime.resourcesPath, CLIENT_FILE)
  }]
  const launcher = process.env.ORCA_CLI_COMMAND
  const configured = launcher && (isAbsolute(launcher) || onWindows && /^[A-Za-z]:[\\/]/.test(launcher)) ? launcher : null
  const paths = onWindows ? [configured, join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'Programs/Orca/Orca.exe'),
    join(process.env.ProgramW6432 || 'C:/Program Files', 'Orca/Orca.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Orca/Orca.exe')]
    : [configured, join(homedir(), '.local/bin/orca-ide')]
  for (const path of paths) {
    if (!path) continue
    try {
      const binary = await realpath(path)
      if (onWindows && basename(binary).toLowerCase() === 'orca.exe') {
        candidates.push({ electron: binary, module: join(dirname(binary), 'resources', CLIENT_FILE) })
        continue
      }
      const targets = [binary]
      const info = await stat(binary)
      if (!onWindows && info.size < 16_384) {
        const source = await readFile(binary, 'utf8')
        for (const match of source.matchAll(/["'](\/[^"'\n]+\/resources\/bin\/orca(?:-ide)?)["']/g)) {
          targets.push(match[1])
        }
      }
      for (const target of targets) {
        if (/\/resources\/bin\//i.test(target)) {
          const resources = resolve(dirname(target), '..')
          candidates.push({
            electron: process.platform === 'darwin' ? join(resources, '../MacOS/Orca')
              : onWindows ? join(resources, '../Orca.exe') : join(resources, '../orca-ide'),
            module: join(resources, CLIENT_FILE)
          })
        }
      }
    } catch {}
  }
  if (process.platform === 'darwin') {
    candidates.push(...['/Applications/Orca.app/Contents/Resources',
      join(homedir(), 'Applications/Orca.app/Contents/Resources')].map(resources => ({
        electron: join(resources, '../MacOS/Orca'), module: join(resources, CLIENT_FILE)
      })))
  } else if (onWindows) {
    const resources = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'),
      'Programs/Orca/resources')
    candidates.push({ electron: join(resources, '../Orca.exe'), module: join(resources, CLIENT_FILE) })
  } else {
    candidates.push({ electron: '/opt/Orca/orca-ide', module: join('/opt/Orca/resources', CLIENT_FILE) })
  }
  for (const candidate of candidates) {
    if (candidate && candidate.electron && (await stat(candidate.module).catch(() => null))?.isFile()
        && (await stat(candidate.electron).catch(() => null))?.isFile()
        && (!onWindows || basename(candidate.electron).toLowerCase() === 'orca.exe') && basename(candidate.electron) !== 'node') return candidate
  }
  throw new Error('Orca Runtime unavailable')
}

function result(response: any) {
  if (response?.ok !== true || !response.result || typeof response.result !== 'object') {
    throw new Error('Orca Runtime request failed')
  }
  return response.result
}

function childRpc(installation: { module: string; electron: string }): Rpc {
  return (method, params, signal, ms = 12_000) => new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith('ORCA_') && !['NODE_OPTIONS', 'NODE_PATH'].includes(key)))
    const child = execFile(installation.electron, ['-e', CHILD, installation.module], {
      cwd: homedir(), windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 8 * 1024 * 1024,
      signal, timeout: ms + 2_000, killSignal: 'SIGKILL'
    }, (error, stdout) => {
      try {
        if (error) throw error
        resolve(result(JSON.parse(stdout)))
      } catch {
        reject(new Error('Orca Electron Runtime request failed'))
      }
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({ method, params, ms }))
  })
}

export class RuntimeAdapter {
  mode: 'direct' | 'electron' | 'unavailable' | 'probing' = 'probing'
  private connection?: Promise<Rpc>
  private fallback?: Rpc

  constructor(
    private install = resolveInstallation,
    private direct = (path: string): Rpc => {
      const Ctor = require(path).RuntimeClient as ClientConstructor
      if (typeof Ctor !== 'function') throw new Error('Runtime export missing')
      const client = new Ctor(undefined, 12_000, null, null)
      return async (method, params, signal, ms = 12_000) =>
        result(await client.call(method, params, { timeoutMs: ms, signal }))
    },
    private electron = childRpc
  ) {}

  private async connect() {
    this.mode = 'probing'
    const installation = await this.install()
    this.fallback = this.electron(installation)
    try {
      const direct = this.direct(installation.module)
      await direct('status.get', undefined, undefined, 3_000)
      this.mode = 'direct'
      return direct
    } catch {
      await this.fallback('status.get', undefined, undefined, 5_000)
      this.mode = 'electron'
      return this.fallback
    }
  }

  call: Rpc = async (method, params, signal, ms) => {
    this.connection ??= this.connect().catch(() => {
      this.mode = 'unavailable'
      this.connection = undefined
      throw new Error('Orca Runtime unavailable')
    })
    const rpc = await this.connection
    signal?.throwIfAborted()
    try {
      return await rpc(method, params, signal, ms)
    } catch {
      if (this.mode !== 'direct' || signal?.aborted || !this.fallback) {
        throw new Error('Orca Runtime request failed')
      }
      // Probe independently. A refusal from a healthy runtime must stay a refusal.
      const directHealthy = await rpc('status.get', undefined, signal, 3_000).then(() => true, () => false)
      if (!directHealthy) {
        this.connection = Promise.resolve(this.fallback)
        this.mode = 'electron'
        if (['status.get', 'bots.list', 'bots.chats', 'worktree.ps', 'agent.show', 'agentSession.history', 'agentSession.item'].includes(method)) {
          return this.fallback(method, params, signal, ms)
        }
      }
      throw new Error('Orca Runtime request failed')
    }
  }
}

type JournalItem = {
  itemId: string
  sequence?: number
  shortened?: boolean
  turnScope?: { turnItemId?: string }
  body?: {
    kind: string; role?: string; blocks?: { type: string; text?: string }[]
    state?: string; outcome?: string; userItemId?: string
    turnLifecycle?: { state?: string; outcome?: string; userItemId?: string }
  }
}
type Page = {
  sessionId: string; fence: number; items: JournalItem[]; hasOlder?: boolean
  window?: { nextCursor?: Params }
  latestTurn?: { itemId: string; turn: NonNullable<JournalItem['body']> }
  queuedMessages?: { messageId?: string }[]
  submissions?: { clientMessageId?: string; queuedMessageId?: string; dispatchState?: string }[]
}
const terminal = new Set(['completed', 'interrupted', 'unverifiable'])
const local = (row: any) => row && (row.hostId ?? 'local') === 'local' && row.isLocal !== false &&
  !['server', 'serverId', 'clientId', 'paired', 'hostName', 'remote', 'isRemote', 'on', 'onClient', 'onServer']
    .some(key => row[key])
const usable = (row: any) => local(row) &&
  !['paused', 'disabled', 'unavailable', 'archived', 'isArchived'].some(key => row[key]) &&
  !['enabled', 'available', 'canUse'].some(key => row[key] === false)
const itemText = (item: JournalItem | undefined, role: string) =>
  item?.body?.kind === 'message' && item.body.role === role
    ? (item.body.blocks ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim()
    : ''

export class BotRuntime {
  constructor(private call: Rpc, private pause = delay) {}

  async bots(signal?: AbortSignal): Promise<Bot[]> {
    const [roster, worktrees] = await Promise.all([
      this.call('bots.list', undefined, signal),
      this.call('worktree.ps', { limit: 500 }, signal)
    ])
    if (roster.truncated || worktrees.truncated || !Array.isArray(roster.bots) || !Array.isArray(worktrees.worktrees)) {
      throw new Error('Incomplete Bot catalog')
    }
    const rows = roster.bots.filter(local)
    return rows.flatMap((row: any) => {
      if (!usable(row) || typeof row.name !== 'string' || typeof row.id !== 'string' || typeof row.agent !== 'string' ||
          rows.filter((other: any) => other.id === row.id || other.name === row.name).length !== 1) return []
      const homes = worktrees.worktrees.filter((tree: any) => tree.botHome === true && tree.bot === row.name && local(tree))
      const [home] = homes
      if (homes.length !== 1 || !usable(home) || (home.botId ?? row.id) !== row.id || typeof home.worktreeId !== 'string') return []
      const homeChat = typeof row.chatSessionId === 'string' ? row.chatSessionId : undefined
      return [{ id: row.id, name: row.name, agent: row.agent, worktree: home.worktreeId, homeChat }]
    })
  }

  async chats(bot: Bot, signal: AbortSignal): Promise<{ id: string; home: boolean }[]> {
    const roster = await this.call('bots.chats', { botId: bot.id, all: true }, signal)
    if (roster.truncated || (roster.botId ?? bot.id) !== bot.id || !Array.isArray(roster.chats)) {
      throw new Error('Incomplete Bot chat catalog')
    }
    return roster.chats.filter((row: any) => typeof row.id === 'string' && this.verifyChat(bot, row) &&
      roster.chats.filter((other: any) => other.id === row.id).length === 1)
      .map((row: any) => ({ id: row.id, home: row.home === true }))
  }

  private verifyChat(bot: Bot, row: any) {
    return local(row) && !row.closed &&
      (row.botId ?? bot.id) === bot.id && (row.worktreeId ?? bot.worktree) === bot.worktree &&
      (!row.bot || (typeof row.bot === 'string' ? row.bot === bot.name : row.bot.id === bot.id))
  }

  private async owns(bot: Bot, id: string, signal: AbortSignal, requireHome = false, independent = false): Promise<string> {
    const rows = await this.chats(bot, signal)
    const row = rows.find(row => row.id === id)
    if (!row || (independent && (row.home || id === bot.homeChat)) ||
        (requireHome && (!row.home || rows.filter(row => row.home).length !== 1))) {
      throw new Error('Bot chat ownership unverified')
    }
    const target = await this.call('agent.show', { id: `orca_session_id:${id}` }, signal)
    if (target.kind !== 'chat' || target.orcaSessionId !== id || !this.verifyChat(bot, target)) {
      throw new Error('Bot chat ownership unverified')
    }
    const places = target.places ?? []
    if (!places.length) return id
    if (places.length !== 1 || !this.verifyChat(bot, places[0])) throw new Error('Bot chat address unverified')
    const match = /^structured-agent-session-(.+):[0-9a-f-]{36}$/.exec(places[0].paneKey ?? '')
    if (!match) throw new Error('Bot chat address unverified')
    return match[1]
  }

  async chat(bot: Bot, existing: string | undefined, signal: AbortSignal, independent = false) {
    let id = existing
    if (!id) {
      const launched = await this.call('agent.launch', {
        target: { kind: 'existing', worktree: bot.worktree }, presentation: 'background',
        agent: bot.agent, surface: 'chat', launchSource: 'cli'
      }, signal, 45_000)
      id = launched.outcome?.sessionId
    }
    if (!id) throw new Error('Bot chat unavailable')
    return { id, session: await this.owns(bot, id, signal, false, independent) }
  }

  async homeChat(bot: Bot, previous: string | undefined, signal: AbortSignal) {
    const id = previous ?? bot.homeChat
    if (!id) throw new Error('Bot Home Chat unavailable')
    return { id, session: await this.owns(bot, id, signal, !previous) }
  }

  private async history(sessionId: string, signal: AbortSignal, cursor?: Params): Promise<Page> {
    const result = await this.call('agentSession.history', {
      sessionId, direction: cursor ? 'before' : 'tail', limit: 80, ...(cursor ? { cursor } : {})
    }, signal)
    if (result.ok !== true || result.page?.sessionId !== sessionId || !Array.isArray(result.page.items)) {
      throw new Error('Orca history unavailable')
    }
    return result.page
  }

  private async item(sessionId: string, itemId: string, signal: AbortSignal): Promise<JournalItem | undefined> {
    const result = await this.call('agentSession.item', { sessionId, itemId }, signal)
    return result.item ?? undefined
  }

  async *turn(sessionId: string, prompt: string, stop: AbortSignal, recovery?: {
    operation?: AgentOperation
    prepared: (op: AgentOperation) => Promise<void>
    acknowledged: () => Promise<void>
  }): AsyncGenerator<{ state: TurnState; text: string }> {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45 * 60_000)])
    yield { state: 'pending', text: '' }
    let op = recovery?.operation
    const resuming = Boolean(op)
    if (op && op.sessionId !== sessionId) throw new Error('Runtime chat changed')
    if (!op) {
      const baseline = await this.history(sessionId, signal)
      if (!Number.isInteger(baseline.fence) || baseline.fence < 1) throw new Error('Runtime version unavailable')
      op = { id: `${Date.now()}-${randomUUID().replaceAll('-', '')}`, sessionId, fence: baseline.fence, prompt }
      await recovery?.prepared(op)
    }
    const operation = op.id
    const mark = `[Orca IM ${operation}]`
    let shouldSend = !resuming
    if (resuming && !op.acknowledged) {
      const status = await this.call('status.get', undefined, signal)
      shouldSend = status.capabilities?.includes('agent-session.send-answers-proof.v1') === true
    }
    if (shouldSend) {
      // Keys follow the Runtime's canonical JSON order.
      const fields = {
        body: { blocks: [{ text: `${mark}\n${op.prompt}`, type: 'text' }], kind: 'message', role: 'user' },
        delivery: 'queue-if-active'
      }
      const sent = await this.call('agentSession.send', {
        envelope: {
          sessionId, clientOperationId: operation, expectedRuntimeFence: op.fence,
          payloadFingerprint: createHash('sha256').update(JSON.stringify({ fields, method: 'agentSession.send', sessionId })).digest('hex')
        }, ...fields
      }, signal, 45_000).catch(error => {
        signal.throwIfAborted()
        if (!recovery) throw error
        return undefined
      })
      if (sent?.ok === true && sent.value?.clientMessageId === operation) {
        await recovery?.acknowledged()
      } else if (!recovery || (sent?.ok === false && !resuming && sent.refusal?.code !== 'agent_session_operation_unknown')) {
        yield { state: 'failed', text: '' }
        return
      }
    }

    let turnId: string | undefined
    let openerId: string | undefined
    let lastText = ''
    const examined = new Set<string>()
    const messages = new Map<string, JournalItem>()
    for (;;) {
      signal.throwIfAborted()
      const page = await this.history(sessionId, signal)
      const stillQueued = page.queuedMessages?.some(row => row.messageId === operation)
      if (page.submissions?.some(row => row.dispatchState === 'rejected' &&
          (row.clientMessageId === operation || row.queuedMessageId === operation))) {
        yield { state: 'failed', text: '' }
        return
      }
      const byId = new Map(page.items.map(item => [item.itemId, item]))
      const records = page.items.map(item => ({
        id: item.itemId, body: item.body?.kind === 'turn' ? item.body : item.body?.turnLifecycle
      }))
      if (page.latestTurn) records.push({ id: page.latestTurn.itemId, body: page.latestTurn.turn })
      let record = records.find(row => row.id === turnId && row.body)?.body
      if (!turnId) {
        for (const row of records.reverse()) {
          const opener = row.body?.userItemId
          if (!opener || examined.has(row.id)) continue
          const cached = byId.get(opener)
          const original = cached && !cached.shortened ? cached : await this.item(sessionId, opener, signal)
          if (!original) continue
          examined.add(row.id)
          if (itemText(original, 'user').startsWith(`${mark}\n`)) {
            turnId = row.id
            openerId = original.itemId
            record = row.body
            break
          }
        }
      } else if (!record) {
        const item = await this.item(sessionId, turnId, signal)
        record = item?.body?.kind === 'turn' ? item.body : item?.body?.turnLifecycle
      }
      if (turnId && record) {
        const collect = (items: JournalItem[]) => {
          for (const item of items) {
            if (item.turnScope?.turnItemId === turnId && item.body?.kind === 'message' && item.body.role === 'assistant') {
              messages.set(item.itemId, item)
            }
          }
        }
        collect(page.items)
        if (record.state && terminal.has(record.state)) {
          if (stillQueued || record.state !== 'completed' || record.outcome !== 'success') {
            yield { state: 'failed', text: '' }
            return
          }
          let older = page
          let pages = 0
          while (!older.items.some(item => item.itemId === openerId) && older.hasOlder) {
            if (!older.window?.nextCursor || ++pages > 32) throw new Error('Orca reply history incomplete')
            older = await this.history(sessionId, signal, older.window.nextCursor)
            collect(older.items)
          }
          const parts: string[] = []
          for (const item of [...messages.values()].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
            const full = item.shortened ? await this.item(sessionId, item.itemId, signal) : item
            if (!full || full.shortened) throw new Error('Orca reply history incomplete')
            const text = itemText(full, 'assistant')
            if (text) parts.push(text)
          }
          yield { state: 'final', text: parts.join('\n\n') }
          return
        }
        const text = [...messages.values()].map(item => itemText(item, 'assistant')).filter(Boolean).join('\n\n')
        if (text !== lastText) {
          lastText = text
          yield { state: 'streaming', text }
        }
      }
      await this.pause(1500, undefined, { signal })
    }
  }
}
