import { expect, test } from 'vitest'
import { emptyState } from '../src/core/persistence.ts'
import { existingChats } from '../src/worker.ts'

test('snapshot existingChats is always JSON-safe with explicit nulls', () => {
  const value = existingChats(emptyState())
  expect(value).toEqual({ weixin: null, qq: null })
  expect(JSON.parse(JSON.stringify(value))).toEqual(value)
})
