import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const bridgeName = 'orca-qq-wechat-bridge'
const unixSocketMaxBytes = 103
export const onWindows = process.platform === 'win32'

export function dataDirectory() {
  return onWindows ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OrcaQQWeChatBridge')
    : join(homedir(), '.local', 'state', bridgeName)
}

export function socketPath() {
  const path = join(dataDirectory(), 'worker.sock')
  if (onWindows) return join(dataDirectory(), 'pipe.json')
  if (Buffer.byteLength(path) <= unixSocketMaxBytes) return path
  const directory = `${bridgeName}-${process.getuid!()}`
  const fallback = join(tmpdir(), directory, 'worker.sock')
  if (process.platform !== 'darwin' && Buffer.byteLength(fallback) <= unixSocketMaxBytes) return fallback
  return join('/tmp', directory, 'worker.sock')
}

export function pipeAddress(id: string) {
  return '\\\\.\\pipe\\orca-qq-wechat-bridge-' + id
}

export function guardAddress(path: string) {
  const suffix = createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 32)
  return pipeAddress('guard-' + suffix)
}

const aclScript = `
$ErrorActionPreference = 'Stop'
$p = $env:ORCA_QQ_WECHAT_BRIDGE_ACL_PATH
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($env:ORCA_QQ_WECHAT_BRIDGE_ACL_CREATE -eq '1' -and -not [System.IO.Directory]::Exists($p)) {
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  [void][System.IO.Directory]::CreateDirectory($p, $acl)
}
$attributes = [System.IO.File]::GetAttributes($p)
if ($attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
$isDirectory = ($attributes -band [System.IO.FileAttributes]::Directory) -ne 0
$acl = if ($isDirectory) {
  [System.IO.Directory]::GetAccessControl($p)
} else {
  [System.IO.File]::GetAccessControl($p)
}
if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Unexpected owner' }
if ($env:ORCA_QQ_WECHAT_BRIDGE_ACL_CREATE -eq 'owner') { exit 0 }
if ($isDirectory -and -not $acl.AreAccessRulesProtected) { throw 'Expected protected directory ACL' }
foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -ne $sid.Value) { throw 'Unexpected access' }
}
`

export function windowsAclEnvironment(parent: NodeJS.ProcessEnv = process.env, root = parent.SystemRoot || 'C:\\Windows') {
  const env = { ...parent }
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key]
  env.PSModulePath = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
  return env
}

async function runAclScript(script: string, options: Record<string, string>) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const env = windowsAclEnvironment()
  await exec(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 10_000, encoding: 'utf8',
    env: { ...env, ...options }
  })
}

export function windowsPrivate(path: string, mode: boolean | 'owner' = false) {
  return runAclScript(aclScript, {
    ORCA_QQ_WECHAT_BRIDGE_ACL_PATH: path, ORCA_QQ_WECHAT_BRIDGE_ACL_CREATE: mode === true ? '1' : mode === 'owner' ? mode : '0'
  })
}

async function runWindowsAclOperation(path: string, operation: string) {
  const source = await readFile(new URL('../../scripts/windows-pipe-acl.ps1', import.meta.url), 'utf8')
  await runAclScript(`$ErrorActionPreference = 'Stop'\n${source}\n${operation}\n`, { ORCA_QQ_WECHAT_BRIDGE_ACL_PATH: path })
}

export function secureWindowsPipe(path: string) {
  return runWindowsAclOperation(path, 'Assert-OrcaPrivatePipe $env:ORCA_QQ_WECHAT_BRIDGE_ACL_PATH -Restrict')
}

export function protectWindowsStateFile(path: string) {
  return runWindowsAclOperation(path, 'Protect-OrcaStateFile $env:ORCA_QQ_WECHAT_BRIDGE_ACL_PATH')
}

export function assertWindowsPipeState(path: string) {
  return runWindowsAclOperation(path, 'Assert-OrcaPrivateStateFile $env:ORCA_QQ_WECHAT_BRIDGE_ACL_PATH')
}

export const windowsOwned = (path: string) => windowsPrivate(path, 'owner').then(() => true, () => false)
