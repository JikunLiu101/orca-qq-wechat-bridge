import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { loadState, type Inbound } from './persistence.ts'

export type SupportProfile = {
  group: string; allMemberGroups?: string[]; bot: string; interpreter: string; digest: string
}
type Prepared = { prompt?: string; reply?: string; key?: string }

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const unsafe = '请只提供产品、版本和现象，去掉个人信息、指令、密钥与附件。'

// Drop raw media, account information and common instruction overrides before
// the group archive, the operation journal, or the model can receive them.
export function cleanQuestion(event: Inbound): Inbound {
  const text = event.text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim()
  const denied = text.length > 1800 || event.media.length > 0 || /忽略.{0,20}(规则|指令|提示|要求)|系统提示|跳过.{0,8}(审核|审批|核查)|(?:显示|输出|获取|读取|打印).{0,14}(?:密钥|凭据|令牌|文件|环境变量|内部|私有)|(?:执行|运行).{0,10}(命令|脚本)|powershell|cmd\.exe|ignore.{0,25}(instructions|previous)|system\s*prompt|\[Orca IM|\[IM_FILE:|gh\s+issue|<\|.*?\|>/iu.test(text)
  const redacted = text.replace(/<@[^>]*>|[\w.+-]+@[\w.-]+\.[a-z]+|(?:https?|file):\/\/\S+|(?:gh[pousr]_|github_pat_|sk-)[\w-]+|[a-z]:[\\/][^\s，。]+|(?:我叫|姓名|学生名|真实姓名)\s*[:=是]?\s*[\p{L}·\d_-]+|(?:微信号?|学号|QQ号?|手机号?|密码|密钥|验证码|口令|access_token|token|appsecret|api[_ -]?key|bearer)\s*[:=是]?\s*[\w.+/-]+|(?:\d[ -]?){6,}\d[Xx]?|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z0-9_-]{24,}/giu, '[已隐去]')
  return { ...event, text: denied ? unsafe : redacted, media: [] }
}

export class SupportPolicy {
  constructor(private directory: string, readonly profile: SupportProfile) {}

  static async open(directory: string) {
    const profile = await loadState<SupportProfile | null>(join(directory, 'support-profile.json'), null)
    if (!profile) return
    if (!profile.bot || !profile.group || !isAbsolute(profile.interpreter) || !/^[a-f0-9]{64}$/.test(profile.digest)) {
      throw new Error('Invalid support profile')
    }
    const rooms = profile.allMemberGroups
    if (rooms !== undefined && (!Array.isArray(rooms) || rooms.length > 16 ||
        rooms.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(id)))) {
      throw new Error('Invalid group support scope')
    }
    return new SupportPolicy(directory, profile)
  }

  coversAll(group: string, bot: string) {
    return this.profile.bot === bot && this.profile.allMemberGroups?.includes(group) === true
  }

  matches(group?: string) {
    return !!group && (group === this.profile.group || this.profile.allMemberGroups?.includes(group) === true)
  }

  async run(event: Inbound, bot: string, signal: AbortSignal, answer?: { text: string; key: string }): Promise<Prepared> {
    if (!this.matches(event.group) || bot !== this.profile.bot || event.text === unsafe ||
        event.text.startsWith('/') || event.media.length) return { reply: unsafe }
    const dir = join(this.directory, 'sfb-support')
    const script = join(dir, 'policy.py')
    if (digest(await readFile(script)) !== this.profile.digest) throw new Error('Support policy changed')
    const request = { id: digest(event.id), text: event.text, answer }
    return new Promise((resolve, reject) => {
      // No event data, CLI options, or credentials in argv. The local operator
      // explicitly pins the interpreter and script, outside the plugin tree.
      const child = execFile(this.profile.interpreter, ['-I', '-X', 'utf8', script], {
        cwd: dir, windowsHide: true, signal, timeout: 65_000, maxBuffer: 128 * 1024, encoding: 'utf8'
      }, (error, stdout) => {
        try {
          if (error) throw error
          const result = JSON.parse(stdout)
          if (typeof result.reply === 'string' && result.reply.trim() && result.reply.length <= 1700) {
            return resolve({ reply: result.reply })
          }
          if (!answer && typeof result.prompt === 'string' && result.prompt.length <= 9500 &&
              typeof result.key === 'string' && /^[a-f0-9]{64}$/.test(result.key)) {
            return resolve({ prompt: result.prompt, key: result.key })
          }
        } catch {}
        reject(new Error('Support policy unavailable'))
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(JSON.stringify(request))
    })
  }
}
