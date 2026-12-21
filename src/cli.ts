import { createReadStream, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { onWindows } from './core/platform.ts'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { isChannel, isJobId, parseRequest, rpcRequest, type Request, type Response } from './core/outbound-rpc.ts'
import { socketPath } from './core/persistence.ts'

const help = `orca-qq-wechat-bridge health
orca-qq-wechat-bridge status
orca-qq-wechat-bridge receipt <weixin|qq> <job-id>
orca-qq-wechat-bridge send <weixin|qq> owner [--text <text> | --text-file <path>] [--file <path>]... [--wait <ms> | --no-wait]

Use --text - or --text-file - to read UTF-8 from stdin.
Wait up to 5000 ms for a final receipt by default. Use --no-wait or --wait 0 to return immediately.`

class UsageError extends Error {}

async function readText(path: string, stdin: Readable) {
  const source = path === '-' ? stdin.setEncoding('utf8') : createReadStream(path, { encoding: 'utf8' })
  let text = ''
  try {
    for await (const chunk of source) {
      text += chunk
      if (text.length > 32_000) throw new UsageError('Text must be at most 32000 characters.')
    }
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new UsageError(path === '-' ? 'Cannot read text from stdin.' : 'Cannot read --text-file.')
  }
  return text
}

async function parse(args: string[], stdin: Readable): Promise<{ request: Request; wait?: number }> {
  const [command, channel, peer, ...flags] = args
  if ((command === 'status' || command === 'health') && args.length === 1) return { request: { command } }
  if (command === 'receipt' && isChannel(channel) && isJobId(peer) && !flags.length) {
    return { request: { command, channel, id: peer } }
  }
  if (command !== 'send' || !isChannel(channel) || peer !== 'owner') throw new UsageError('Invalid command or destination.')
  let textInput: { flag: '--text' | '--text-file'; value: string } | undefined
  let wait: number | undefined
  const filePaths: string[] = []
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index]
    if (flag === '--no-wait' || flag === '--wait') {
      if (wait !== undefined) throw new UsageError('Use only one --wait or --no-wait option.')
      if (flag === '--no-wait') {
        wait = 0
      } else {
        const value = flags[++index]
        if (!value || !/^\d+$/.test(value) || Number(value) > 2_147_483_647) {
          throw new UsageError('--wait requires a whole number of milliseconds from 0 to 2147483647.')
        }
        wait = Number(value)
      }
      continue
    }
    if (flag !== '--file' && flag !== '--text' && flag !== '--text-file') throw new UsageError('Unknown send option.')
    const value = flags[++index]
    if (value === undefined) throw new UsageError(`Missing value for ${flag}.`)
    if (flag === '--file') {
      if (value.split(onWindows ? /[\\/]/ : '/').includes('..')) throw new UsageError('Attachment paths cannot include "..".')
      filePaths.push(resolve(value))
    } else {
      if (textInput) throw new UsageError('Use only one --text or --text-file option.')
      textInput = { flag, value }
    }
  }
  const text = textInput
    ? textInput.flag === '--text-file' || textInput.value === '-'
      ? await readText(textInput.value, stdin)
      : textInput.value
    : ''
  try {
    return { request: parseRequest({ command, channel, peer, text, filePaths }), wait: wait ?? 5000 }
  } catch {
    throw new UsageError('Send requires text up to 32000 characters or one to four attachments.')
  }
}

type Call = (request: Request, signal?: AbortSignal) => Promise<Response>

function receipt(response: Response) {
  if (!response.ok || !response.result || typeof response.result !== 'object') return
  const { id, status } = response.result as { id?: unknown; status?: unknown }
  if (isJobId(id) && typeof status === 'string' && ['queued', 'sending', 'sent', 'failed', 'uncertain'].includes(status)) {
    return { id, status, final: status !== 'queued' && status !== 'sending' }
  }
}

export async function execute(args: string[], call: Call, stdin: Readable = process.stdin) {
  const { request, wait } = await parse(args, stdin)
  let response = await call(request)
  const accepted = receipt(response)
  if (request.command !== 'send' || !wait || !accepted || accepted.final) return response

  const deadline = AbortSignal.timeout(wait)
  while (!deadline.aborted) {
    const update = await call({ command: 'receipt', channel: request.channel, id: accepted.id }, deadline)
      .catch(() => undefined)
    if (update) {
      const current = receipt(update)
      if (current?.id === accepted.id) {
        response = update
        if (current.final) break
      }
    }
    await delay(100, undefined, { signal: deadline }).catch(() => {})
  }
  return response
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--help' || args[1] === '--help' || args.length === 0) {
    console.log(help)
    return
  }
  try {
    const response = await execute(args, (request, signal) => rpcRequest(socketPath(), request, signal))
    console.log(JSON.stringify(response))
    if (!response.ok) process.exitCode = 1
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message)
      console.error(help)
      process.exitCode = 2
    } else {
      console.error('IM worker unavailable')
      process.exitCode = 1
    }
  }
}

function isMain() {
  if (import.meta.main !== undefined) return import.meta.main
  if (!process.argv[1]) return false
  try {
    // Node resolves symlinks in the module URL, but argv can retain /var or another alias.
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (isMain()) void main()
