import type { TurnState } from '../protocol.ts'

/** Use separate schedulers to reserve capacity for each channel. */
export class Dispatcher<T> {
  private lanes = new Map<string, T[]>()
  private running = new Map<string, Promise<void>>()
  private size = 0
  private paused = true

  constructor(private limit: number, private concurrentPeers: number,
    private deliver: (item: T) => Promise<void>, private onError: () => void) {}

  enqueue(peer: string, item: T): boolean {
    if (this.size >= this.limit) return false
    const lane = this.lanes.get(peer) ?? []
    lane.push(item)
    this.lanes.set(peer, lane)
    this.size++
    this.pump()
    return true
  }

  resume() {
    this.paused = false
    this.pump()
  }

  async pause() {
    this.paused = true
    this.lanes.clear()
    this.size = this.running.size
    await Promise.all(this.running.values())
  }

  private pump() {
    if (this.paused) return
    for (const [peer, lane] of [...this.lanes]) {
      if (this.running.size >= this.concurrentPeers) break
      if (this.running.has(peer)) continue
      const item = lane.shift()!
      this.lanes.delete(peer)
      if (lane.length) this.lanes.set(peer, lane)
      const task = Promise.resolve().then(() => this.deliver(item)).catch(this.onError).finally(() => {
        this.size--
        this.running.delete(peer)
        this.pump()
      })
      this.running.set(peer, task)
    }
  }
}

export async function waitForFinal<T extends { state: TurnState }>(
  events: AsyncIterable<T>, onState: (state: TurnState) => void = () => {}
): Promise<T> {
  for await (const event of events) {
    onState(event.state)
    if (event.state === 'final') return event
    if (event.state === 'failed') throw new Error('Bot turn failed')
  }
  throw new Error('Bot stream ended without final state')
}
