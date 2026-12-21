import { afterEach, expect, test } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PASSIVE_WINDOW_SECONDS, reserveReply } from '../src/channels/qq/policy.ts'
import { StateStore } from '../src/core/persistence.ts'
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
test('passive boundary and persisted reservations survive a reload', async () => {
  expect(() => reserveReply([{ id: 'x', at: 1_000_000, seq: 0 }], 'x', 1_000_000 + PASSIVE_WINDOW_SECONDS * 1000)).toThrow('expired')
  expect(reserveReply([{ id: 'x', at: 1_000_000, seq: 0 }], 'x', 1_000_000 + PASSIVE_WINDOW_SECONDS * 1000 - 1).seq).toBe(1)
  const dir = await mkdtemp(join(tmpdir(), 'qq-policy-')); dirs.push(dir)
  const file = join(dir, 'private', 'state.json'); const store = await StateStore.open(file)
  await store.update(state => { state.qq.replies.push({ id: 'x', at: Date.now(), seq: 0 }) })
  await Promise.all(Array.from({ length: 4 }, () => store.update(state => { state.qq.replies[0].seq++ })))
  const reloaded = await StateStore.open(file)
  expect(reloaded.read().qq.replies[0].seq).toBe(4)
  expect(() => reserveReply(reloaded.read().qq.replies, 'x')).toThrow('limit')
})
