import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TurnState } from '../protocol.ts'
import type { AgentOperation } from './persistence.ts'
import { onWindows } from './platform.ts'

export type Bot = { id: string; name: string; agent: string; worktree: string; homeChat?: string }
export type CliRunner = (args: string[], signal?: AbortSignal, timeoutMs?: number) => Promise<any>

function execute(file: string, args: string[], signal?: AbortSignal, timeout = 12_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^ORCA_|^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/i.test(key)))
    let deadline: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let stopping = false
    const child = execFile(file, [...args, '--environment', 'local', '--json'], {
      cwd: homedir(), env, ...(!onWindows && { signal, timeout, killSignal: 'SIGKILL' }), windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    }, (error, stdout) => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) return reject(signal.reason)
      if (timedOut) return reject(new Error('Orca CLI timed out'))
      if (error && typeof error.code !== 'number') return reject(error)
      let response
      try { response = JSON.parse(stdout) } catch { /* CLI did not produce JSON */ }
      const waitStatus = args[0] === 'agent' && args[1] === 'wait' &&
        ['timed_out', 'shared', 'unproven', 'fenced', 'refused'].includes(response?.result?.status)
      if (response?.ok === true && response.result && (!error || waitStatus)) return resolve(response.result)
      reject(new Error('Orca CLI request failed'))
    })
    function stop() {
      if (stopping || child.exitCode !== null || !child.pid) return
      stopping = true
      // The Windows launcher awaits a separate CLI process. Kill its tree
      // while the launcher still exists so the CLI cannot outlive the worker.
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => {
        if (child.exitCode === null) child.kill('SIGKILL')
      })
    }
    if (onWindows) {
      deadline = setTimeout(() => { timedOut = true; stop() }, timeout)
      signal?.addEventListener('abort', stop, { once: true })
      if (signal?.aborted) stop()
    }
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

const runCli: CliRunner = async (args, signal, timeout) => {
  let command = process.env.ORCA_CLI_COMMAND
  // The official Windows batch shim forwards to its sibling native launcher.
  // Use the executable directly so the prompt is never re-parsed by a shell.
  if (onWindows && command && /\.(cmd|bat)$/i.test(command)) {
    command = isAbsolute(command) && /[/\\]orca\.cmd$/i.test(command) ? command.replace(/\.cmd$/i, '.exe') : undefined
  }
  const names = onWindows ? ['orca-ide.exe', 'orca.exe'] : ['orca-ide', 'orca']
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const bundled = onWindows
    ? [join(localAppData, 'Programs', 'Orca'), join(process.env.ProgramFiles || 'C:/Program Files', 'Orca')]
      .map(dir => join(dir, 'resources', 'bin', 'orca.exe'))
    : process.platform === 'darwin'
      ? ['/Applications/Orca.app', join(homedir(), 'Applications/Orca.app')].map(dir => join(dir, 'Contents/Resources/bin/orca'))
      : ['/opt/Orca/resources/bin/orca-ide']
  const candidates = [...new Set([
    ...(command ? [command] : []), ...names,
    ...(!onWindows ? names.map(name => join(homedir(), '.local/bin', name)) : []), ...bundled
  ])]
  for (const file of candidates) {
    signal?.throwIfAborted()
    try {
      return await execute(file, args, signal, timeout)
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      // execFile errors can contain the entire prompt in argv.
      if ((error as { killed?: boolean }).killed || (error as Error).message === 'Orca CLI timed out') {
        throw new Error('Orca CLI timed out')
      }
      throw new Error('Orca CLI request failed')
    }
  }
  throw new Error('Orca CLI not found; set ORCA_CLI_COMMAND to the public CLI executable')
}

const local = (row: any) => row && (row.hostId ?? 'local') === 'local' && row.isLocal !== false &&
  !['server', 'serverId', 'clientId', 'paired', 'hostName', 'remote', 'isRemote', 'on', 'onClient', 'onServer']
    .some(key => row[key])
const usable = (row: any) => local(row) &&
  !['paused', 'disabled', 'unavailable', 'archived', 'isArchived'].some(key => row[key]) &&
  !['enabled', 'available', 'canUse'].some(key => row[key] === false)
const address = (id: string) => 'orca_session_id:' + id

export class BotRuntime {
  mode: 'cli' | 'unavailable' | 'probing' = 'probing'

  constructor(private run: CliRunner = runCli, private pause = delay) {}

  async bots(signal?: AbortSignal): Promise<Bot[]> {
    try {
      const [catalog, worktrees] = await Promise.all([
        this.run(['bot', 'list'], signal),
        this.run(['worktree', 'ps', '--limit', '500'], signal)
      ])
      if (catalog.truncated || worktrees.truncated || !Array.isArray(catalog.bots) || !Array.isArray(worktrees.worktrees)) {
        throw new Error('Incomplete Bot catalog')
      }
      const rows = catalog.bots.filter(local)
      const bots = rows.flatMap((row: any) => {
        if (!usable(row) || typeof row.name !== 'string' || typeof row.id !== 'string' || typeof row.agent !== 'string' ||
            rows.filter((other: any) => other.id === row.id || other.name === row.name).length !== 1) return []
        const homes = worktrees.worktrees.filter((tree: any) => tree?.botHome === true && tree.bot === row.name && local(tree))
        const [home] = homes
        if (homes.length !== 1 || !usable(home) || (home.botId ?? row.id) !== row.id || typeof home.worktreeId !== 'string') return []
        return [{ id: row.id, name: row.name, agent: row.agent, worktree: home.worktreeId }]
      })
      this.mode = 'cli'
      return bots
    } catch (error) {
      if (!signal?.aborted) this.mode = 'unavailable'
      throw error
    }
  }

  async chats(bot: Bot, signal: AbortSignal): Promise<{ id: string; home: boolean }[]> {
    const catalog = await this.run(['bot', 'chats', '--bot', bot.name], signal)
    if (catalog.truncated || catalog.bot !== bot.name || !Array.isArray(catalog.chats)) {
      throw new Error('Incomplete Bot chat catalog')
    }
    return catalog.chats.filter((row: any) => usable(row) && !row.closed && typeof row.id === 'string' &&
      catalog.chats.filter((other: any) => other?.id === row.id).length === 1)
      .map((row: any) => ({ id: row.id, home: row.home === true }))
  }

  private async owns(bot: Bot, id: string, signal: AbortSignal) {
    const target = await this.run(['agent', 'show', address(id)], signal)
    if (target.kind !== 'chat' || target.orcaSessionId !== id || !Array.isArray(target.places) || target.places.length > 1) {
      throw new Error('Bot chat ownership unverified')
    }
    // A Bot can own an open chat with no visible placement. Its membership
    // was already checked by bot chats; validate the workspace when shown.
    const [place] = target.places
    if (target.places.length && (!usable(place) || place.kind !== 'chat' ||
        place.orcaSessionId !== id || place.worktreeId !== bot.worktree)) throw new Error('Bot chat ownership unverified')
    return { id, session: id }
  }

  async chat(bot: Bot, existing: string | undefined, signal: AbortSignal, independent = false) {
    let id = existing
    if (!id) {
      const launched = await this.run(['agent', 'launch', '--agent', bot.agent, '--worktree', bot.worktree,
        '--surface', 'chat'], signal, 45_000)
      if (launched.outcome?.kind !== 'structured' || launched.worktreeId !== bot.worktree ||
          typeof launched.outcome.sessionId !== 'string') throw new Error('Bot chat unavailable')
      id = launched.outcome.sessionId
    }
    const row = (await this.chats(bot, signal)).find(row => row.id === id)
    if (!row || (independent && row.home)) throw new Error('Bot chat ownership unverified')
    return this.owns(bot, row.id, signal)
  }

  async homeChat(bot: Bot, previous: string | undefined, signal: AbortSignal) {
    const home = (await this.chats(bot, signal)).filter(row => row.home)
    if (home.length !== 1) throw new Error('Bot Home Chat unavailable')
    if (previous && previous !== home[0].id) throw new Error('Bot chat ownership unverified')
    return this.owns(bot, home[0].id, signal)
  }

  async *turn(sessionId: string, prompt: string, stop: AbortSignal, recovery?: {
    operation?: AgentOperation
    prepared: (op: AgentOperation) => Promise<void>
    acknowledged: (requestId: string) => Promise<void>
  }): AsyncGenerator<{ state: TurnState; text: string }> {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45 * 60_000)])
    signal.throwIfAborted()
    yield { state: 'pending', text: '' }
    let op = recovery?.operation
    const resuming = Boolean(op)
    if (op && op.sessionId !== sessionId) throw new Error('Orca chat changed')
    if (!op) {
      op = { id: randomUUID(), sessionId, prompt }
      await recovery?.prepared(op)
    }
    const mark = `[Orca IM ${op.id}]`
    const input = `以这一行作为最终回复的第一行（请原样保留，用于投递回复）：${mark}\n\n${op.prompt}`
    let requestId = op.requestId
    if (!resuming) {
      const sent = await this.run(['agent', 'send', '--id', address(sessionId), '--text', input], signal, 45_000)
      const receipt = sent.receipt
      if (sent.status !== 'accepted' || receipt?.kind !== 'chat' || receipt.orcaSessionId !== sessionId ||
          typeof receipt.requestId !== 'string' || !receipt.requestId) throw new Error('Orca CLI send unconfirmed')
      await recovery?.acknowledged(receipt.requestId)
      requestId = receipt.requestId
    }
    // Older journal operations and a crash before the CLI receipt reached disk
    // cannot be recovered through the public CLI. Never submit them again.
    if (!requestId) {
      yield { state: 'failed', text: '' }
      return
    }
    for (;;) {
      signal.throwIfAborted()
      const result = await this.run(['agent', 'wait', requestId, '--timeout', '20'], signal, 30_000)
      if (result.requestId !== requestId ||
          (result.orcaSessionId !== undefined && result.orcaSessionId !== sessionId)) break
      if (result.status === 'timed_out') continue
      if (result.status !== 'done' || result.turn !== 'own' || result.outcome !== 'success' ||
          result.orcaSessionId !== sessionId) break

      // The public transcript contains no turn IDs. Require both the exact
      // submitted prompt and its marker on the final reply before forwarding.
      for (let attempts = 0; attempts < 3; attempts++) {
        const transcript = await this.run(['agent', 'read', address(sessionId), '--limit', '100'], signal)
        if (transcript.orcaSessionId !== sessionId || transcript.kind !== 'chat' || !Array.isArray(transcript.entries)) break
        const opener = transcript.entries.findIndex((entry: any) =>
          entry?.kind === 'message' && entry.role === 'user' && entry.text === input)
        if (opener >= 0) {
          let answer: string | undefined
          for (const entry of transcript.entries.slice(opener + 1)) {
            if (entry?.kind !== 'message') continue
            if (entry.role === 'user') break
            if (entry.role === 'assistant') answer = typeof entry.text === 'string' ? entry.text.trim() : undefined
          }
          if (answer?.split(/\r?\n/, 1)[0] === mark) {
            const reply = answer.slice(mark.length).trim()
            if (reply) {
              yield { state: 'final', text: reply }
              return
            }
          }
        }
        if (attempts < 2) await this.pause(300, undefined, { signal })
      }
      break
    }
    yield { state: 'failed', text: '' }
  }
}
