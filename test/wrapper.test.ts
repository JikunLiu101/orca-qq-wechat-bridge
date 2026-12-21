import { execFileSync, spawnSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { installWindowsWrapper } from '../src/core/windows-wrapper.ts'

const repo = fileURLToPath(new URL('../', import.meta.url))
const execute = (path: string, args: string[], home: string) =>
  execFileSync(path, args, { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const install = (root: string, home: string) => execute('sh', [join(root, 'bin/install-wrapper')], home)

test('installs, skips identical files and updates a managed CLI from a moved plugin', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-'))
  const entry = join(home, '.local/bin/orca-im-bridge')
  const cli = join(home, '.local/share/orca-im-plugin/src/cli.ts')
  try {
    install(repo, home)
    expect(await readFile(join(home, '.local/share/orca-im-plugin/THIRD-PARTY-NOTICES'), 'utf8'))
      .toContain('proper-lockfile 4.1.2')
    expect(await readFile(join(home, '.local/share/orca-im-plugin/vendor/licenses/proper-lockfile-MIT.txt'), 'utf8'))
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
    await writeFile(join(moved, 'bin/orca-im-bridge'),
      (await readFile(entry, 'utf8')).replace('exec node', '# New wrapper\nexec node'))
    install(moved, home)
    expect(execute(entry, ['--help'], home)).toContain('new CLI')
    expect(await readFile(entry, 'utf8')).toContain('# New wrapper')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('recognizes the previous wrapper and preserves unrelated files and links', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-conflict-'))
  const entry = join(home, '.local/bin/orca-im-bridge')
  const old = join(home, '.local/bin/orca-im')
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
    const original = (await readFile(join(repo, 'bin/orca-im-bridge'), 'utf8'))
      .replace('# Managed by Orca IM Bridge\n', '')
    await writeFile(entry, original)
    install(repo, home)
    expect(await readFile(entry, 'utf8')).toContain('# Managed by Orca IM Bridge')
    expect(execute(entry, ['--help'], home)).toContain('--wait')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Unix CLI install is ESM-local and leaves a missing-type parent package untouched', async () => {
  const home = await mkdtemp(join(tmpdir(), 'im-wrapper-esm-'))
  const parentPackage = join(home, 'package.json')
  const originalParent = '{"name":"isolated-home"}\n'
  try {
    await writeFile(parentPackage, originalParent)
    install(repo, home)
    const result = spawnSync(join(home, '.local/bin/orca-im-bridge'), ['--help'], {
      env: { ...process.env, HOME: home }, encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--text-file')
    expect(result.stderr).not.toContain('MODULE_TYPELESS_PACKAGE_JSON')
    expect(await readFile(join(home, '.local/share/orca-im-plugin/package.json'), 'utf8'))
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
    const result = spawnSync('node', [join(cliRoot, 'src/cli.ts'), '--help'], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--text-file')
    expect(result.stderr).not.toContain('MODULE_TYPELESS_PACKAGE_JSON')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
