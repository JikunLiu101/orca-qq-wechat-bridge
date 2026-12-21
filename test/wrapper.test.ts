import { execFileSync, spawnSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import type { OrcaWorkerApi } from 'orca/worker'
import { BotRuntime } from '../src/core/bot-runtime.ts'
import type { OutboundRpc } from '../src/core/outbound-rpc.ts'
import { StateStore } from '../src/core/persistence.ts'
import { installWindowsWrapper, uninstallWindowsWrapper } from '../src/core/windows-wrapper.ts'
import { Bridge } from '../src/worker.ts'

const repo = fileURLToPath(new URL('../', import.meta.url))
const execute = (path: string, args: string[], home: string) =>
  execFileSync(path, args, { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const install = (root: string, home: string) => execute('sh', [join(root, 'bin/install-wrapper')], home)
const unixTest = test.skipIf(process.platform === 'win32')

unixTest('installs, skips identical files and updates a managed CLI from a moved plugin', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-'))
  const entry = join(home, '.local/bin/orca-qq-wechat-bridge')
  const cli = join(home, '.local/share/orca-qq-wechat-bridge/src/cli.ts')
  try {
    install(repo, home)
    expect(await readFile(join(home, '.local/share/orca-qq-wechat-bridge/THIRD-PARTY-NOTICES'), 'utf8'))
      .toContain('proper-lockfile 4.1.2')
    expect(await readFile(join(home, '.local/share/orca-qq-wechat-bridge/vendor/licenses/proper-lockfile-MIT.txt'), 'utf8'))
      .toContain('MIT License')
    expect(execute(entry, ['--help'], home)).toContain('--text-file')
    const before = await Promise.all([lstat(entry), lstat(cli)])
    install(repo, home)
    const after = await Promise.all([lstat(entry), lstat(cli)])
    expect(after.map(s => [s.ino, s.mtimeMs])).toEqual(before.map(s => [s.ino, s.mtimeMs]))

    await rm(cli)
    install(repo, home)
    expect(execute(entry, ['--help'], home)).toContain('--no-wait')

    const moved = join(home, 'moved plugin')
    await cp(join(repo, 'bin'), join(moved, 'bin'), { recursive: true })
    await cp(join(repo, 'src'), join(moved, 'src'), { recursive: true })
    await cp(join(repo, 'package.json'), join(moved, 'package.json'))
    await cp(join(repo, 'scripts'), join(moved, 'scripts'), { recursive: true })
    await cp(join(repo, 'vendor'), join(moved, 'vendor'), { recursive: true })
    await cp(join(repo, 'THIRD-PARTY-NOTICES'), join(moved, 'THIRD-PARTY-NOTICES'))
    await writeFile(join(moved, 'src/cli.ts'), 'console.log("new CLI");\n')
    await writeFile(join(moved, 'bin/orca-qq-wechat-bridge'),
      (await readFile(entry, 'utf8')).replace('exec node', '# New wrapper\nexec node'))
    install(moved, home)
    expect(execute(entry, ['--help'], home)).toContain('new CLI')
    expect(await readFile(entry, 'utf8')).toContain('# New wrapper')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

unixTest('recognizes an unmarked wrapper and preserves unrelated files and links', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-conflict-'))
  const entry = join(home, '.local/bin/orca-qq-wechat-bridge')
  const old = join(home, '.local/bin/another-command')
  try {
    await mkdir(join(home, '.local/bin'), { recursive: true })
    await writeFile(old, 'separate tool')
    await writeFile(entry, 'unrelated file')
    expect(() => install(repo, home)).toThrow('unrelated file or link already exists')
    expect(await readFile(entry, 'utf8')).toBe('unrelated file')
    await rm(entry)
    await symlink(old, entry)
    expect(() => install(repo, home)).toThrow('unrelated file or link already exists')
    expect((await lstat(entry)).isSymbolicLink()).toBe(true)
    expect(await readFile(old, 'utf8')).toBe('separate tool')

    await rm(entry)
    const original = (await readFile(join(repo, 'bin/orca-qq-wechat-bridge'), 'utf8'))
      .replace('# Managed by Orca QQ WeChat Bridge\n', '')
    await writeFile(entry, original)
    install(repo, home)
    expect(await readFile(entry, 'utf8')).toContain('# Managed by Orca QQ WeChat Bridge')
    expect(execute(entry, ['--help'], home)).toContain('--wait')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

unixTest('Unix CLI install is ESM-local and leaves a missing-type parent package untouched', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-esm-'))
  const parentPackage = join(home, 'package.json')
  const originalParent = '{"name":"isolated-home"}\n'
  try {
    await writeFile(parentPackage, originalParent)
    install(repo, home)
    const aliasedHome = join(home, 'alias')
    await symlink(home, aliasedHome, 'dir')
    const result = spawnSync(join(home, '.local/bin/orca-qq-wechat-bridge'), ['--help'], {
      env: { ...process.env, HOME: aliasedHome }, encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--text-file')
    expect(result.stderr).not.toContain('MODULE_TYPELESS_PACKAGE_JSON')
    expect(await readFile(join(home, '.local/share/orca-qq-wechat-bridge/package.json'), 'utf8'))
      .toContain('"type": "module"')
    expect(await readFile(parentPackage, 'utf8')).toBe(originalParent)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Windows CLI install adds a local ESM package without changing parent metadata', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-windows-esm-'))
  const parentPackage = join(home, 'package.json')
  const cliRoot = join(home, 'cli-root')
  const originalParent = '{"name":"isolated-home"}\n'
  try {
    await writeFile(parentPackage, originalParent)
    await installWindowsWrapper(cliRoot)
    expect(JSON.parse(await readFile(join(cliRoot, 'package.json'), 'utf8'))).toEqual({ type: 'module' })
    expect(await readFile(join(cliRoot, 'THIRD-PARTY-NOTICES'), 'utf8')).toContain('proper-lockfile 4.1.2')
    expect(await readFile(join(cliRoot, 'vendor/licenses/proper-lockfile-MIT.txt'), 'utf8')).toContain('MIT License')
    expect(await readFile(parentPackage, 'utf8')).toBe(originalParent)
    const result = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'orca-qq-wechat-bridge.cmd', '--help'],
        { cwd: cliRoot, encoding: 'utf8', timeout: 10_000 })
      : spawnSync(process.execPath, [join(cliRoot, 'src/cli.ts'), '--help'], { encoding: 'utf8', timeout: 10_000 })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--text-file')
    expect(result.stderr).not.toContain('MODULE_TYPELESS_PACKAGE_JSON')
    await writeFile(join(cliRoot, 'state.json'), '{"saved":true}')
    await writeFile(join(cliRoot, 'src/cli.ts'), 'user edits')
    await uninstallWindowsWrapper(cliRoot)
    await expect(lstat(join(cliRoot, 'orca-qq-wechat-bridge.cmd'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(join(cliRoot, 'src/core/media.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(cliRoot, 'state.json'), 'utf8')).toBe('{"saved":true}')
    expect(await readFile(join(cliRoot, 'src/cli.ts'), 'utf8')).toBe('user edits')
    await writeFile(join(cliRoot, 'orca-qq-wechat-bridge.cmd'), 'unrelated')
    await expect(uninstallWindowsWrapper(cliRoot)).rejects.toThrow('Unrelated CLI entry')
    expect(await readFile(join(cliRoot, 'orca-qq-wechat-bridge.cmd'), 'utf8')).toBe('unrelated')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

unixTest('activation does not write the wrapper; only explicit panel actions install and uninstall it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-panel-'))
  const phonyState = join(home, 'state')
  const store = await StateStore.open(join(phonyState, 'state.json'))
  const entry = join(home, '.local/bin/orca-qq-wechat-bridge')
  const installRoot = join(home, '.local/share/orca-qq-wechat-bridge')
  const actions = new Map<string, (input: unknown) => Promise<unknown>>()
  const socket = { stop: vi.fn().mockResolvedValue(undefined) }
  const bridge = new Bridge({
    host: { has: () => false, call: vi.fn().mockResolvedValue({}) },
    panels: { handle: (name: string, fn: (input: unknown) => Promise<unknown>) => actions.set(name, fn), post: vi.fn() },
    commands: { register: vi.fn() },
    settings: { get: async () => ({}), set: vi.fn(), onDidChange: vi.fn() },
    secrets: {}
  } as unknown as OrcaWorkerApi, socket as unknown as OutboundRpc, store, phonyState)
  vi.spyOn(BotRuntime.prototype, 'bots').mockResolvedValue([])
  vi.stubEnv('HOME', home)
  try {
    await bridge.start()
    const panel = actions.get('im.request')!
    await expect(panel({ action: 'snapshot' })).resolves.toMatchObject({ ok: true, snapshot: {
      localCommand: { paths: [entry, installRoot], outbox: join(phonyState, 'outbox') }
    } })
    await expect(lstat(installRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(entry)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(panel({ action: 'wrapperInstall' })).resolves.toMatchObject({ ok: true })
    expect(await readFile(entry, 'utf8')).toContain('# Managed by Orca QQ WeChat Bridge')
    await writeFile(join(installRoot, 'my-file.txt'), 'unrelated')
    await writeFile(join(installRoot, 'src/cli.ts'), 'modified by user')
    await symlink(join(installRoot, 'my-file.txt'), join(installRoot, 'other-link'))
    await expect(panel({ action: 'wrapperUninstall' })).resolves.toMatchObject({ ok: true })
    await expect(lstat(entry)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(join(installRoot, 'src/core/media.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(installRoot, 'my-file.txt'), 'utf8')).toBe('unrelated')
    expect(await readFile(join(installRoot, 'src/cli.ts'), 'utf8')).toBe('modified by user')
    expect((await lstat(join(installRoot, 'other-link'))).isSymbolicLink()).toBe(true)
  } finally {
    await bridge.stop()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await rm(home, { recursive: true, force: true })
  }
})
