import { expect, test, vi } from 'vitest'
import { Dispatcher, waitForFinal } from '../src/core/dispatcher.ts'

test('serializes one peer while another peer and channel send independently', async () => {
  const tasks: string[] = []
  const hold = Promise.withResolvers<void>()
  const deliver = async (value: string) => {
    tasks.push(value)
    if (value === 'wx-first') await hold.promise
  }
  const onError = vi.fn()
  const wx = new Dispatcher(3, 2, deliver, onError)
  const qq = new Dispatcher(1, 1, deliver, onError)
  wx.resume()
  qq.resume()
  expect(wx.enqueue('same', 'wx-first')).toBe(true)
  expect(wx.enqueue('same', 'wx-second')).toBe(true)
  expect(wx.enqueue('other', 'wx-other')).toBe(true)
  expect(wx.enqueue('same', 'rejected')).toBe(false)
  expect(qq.enqueue('same', 'qq-first')).toBe(true)
  await vi.waitFor(() => expect(tasks).toEqual(['wx-first', 'wx-other', 'qq-first']))
  hold.resolve()
  await vi.waitFor(() => expect(tasks.at(-1)).toBe('wx-second'))
  await Promise.all([wx.pause(), qq.pause()])
  expect(onError).not.toHaveBeenCalled()
})

test('is live after a peer failure and discards queued items on pause', async () => {
  const hold = Promise.withResolvers<void>()
  const errored = vi.fn()
  const deliver = vi.fn(async (value: number) => {
    if (value === 1) { await hold.promise; throw new Error('bad task') }
  })
  const queue = new Dispatcher(2, 1, deliver, errored)
  queue.resume()
  queue.enqueue('peer', 1)
  queue.enqueue('peer', 2)
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(1))
  const stopped = queue.pause()
  hold.resolve()
  await stopped
  queue.resume()
  queue.enqueue('peer', 3)
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(3))
  expect(deliver).not.toHaveBeenCalledWith(2)
  expect(errored).toHaveBeenCalledTimes(1)
})

test('a truncated stream cannot succeed', async () => {
  async function* events() { yield { state: 'streaming' as const } }
  await expect(waitForFinal(events())).rejects.toThrow('without final state')
})
