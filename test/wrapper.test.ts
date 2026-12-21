import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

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
