import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createJSONStorage, persist, sync } from 'zustand/middleware'
import type { SyncChannel } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

type State = {
  count: number
  text: string
  inc: () => void
}

// A network whose messages wait until they are delivered by hand, in any order.
const createNetwork = () => {
  const channels: SyncChannel[] = []
  const pending: (() => void)[] = []
  const createChannel = (): SyncChannel => {
    const channel: SyncChannel = {
      postMessage: (message) => {
        const data = structuredClone(message)
        channels
          .filter((other) => other !== channel)
          .forEach((other) => {
            pending.push(() => other.onmessage?.({ data }))
          })
      },
      onmessage: null,
      close: () => channels.splice(channels.indexOf(channel), 1),
    }
    channels.push(channel)
    return channel
  }
  const deliver = (random = () => 0) => {
    while (pending.length) {
      pending.splice(Math.floor(random() * pending.length), 1)[0]!()
    }
  }
  return { createChannel, deliver, pending }
}

const createSynced = (
  network: ReturnType<typeof createNetwork>,
  filter?: (key: keyof State) => boolean,
) =>
  createStore<State>()(
    sync(
      (set) => ({
        count: 0,
        text: '',
        inc: () => set((state) => ({ count: state.count + 1 })),
      }),
      {
        name: 'test',
        createChannel: network.createChannel,
        ...(filter && { filter }),
      },
    ),
  )

afterEach(() => {
  vi.useRealTimers()
})

describe('sync middleware', () => {
  it('sends changes from actions and setState', () => {
    const network = createNetwork()
    const [a, b] = [createSynced(network), createSynced(network)]
    const listener = vi.fn()
    b.subscribe(listener)
    a.getState().inc()
    b.setState({ text: 'hi' })
    network.deliver()
    expect(b.getState()).toMatchObject({ count: 1, text: 'hi' })
    expect(a.getState()).toMatchObject({ count: 1, text: 'hi' })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('brings new stores up to date', () => {
    const network = createNetwork()
    const a = createSynced(network)
    a.setState({ text: 'early' })
    const b = createSynced(network)
    network.deliver()
    expect(b.getState().text).toBe('early')
  })

  it('merges concurrent changes of different keys', () => {
    const network = createNetwork()
    const [a, b] = [createSynced(network), createSynced(network)]
    a.setState({ text: 'a' })
    b.setState({ count: 5 })
    network.deliver()
    for (const store of [a, b]) {
      expect(store.getState()).toMatchObject({ count: 5, text: 'a' })
    }
  })

  it('converges for any order of delivery and duplicates', () => {
    let seed = 1
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let round = 0; round < 200; round++) {
      const network = createNetwork()
      const stores = [1, 2, 3].map(() => createSynced(network))
      for (let i = 0; i < 12; i++) {
        const store = stores[Math.floor(random() * 3)]!
        if (random() < 0.5) {
          store.getState().inc()
        } else {
          store.setState({ text: `${i}` })
        }
        if (network.pending.length && random() < 0.5) {
          const index = Math.floor(random() * network.pending.length)
          network.pending[index]!()
        }
      }
      network.deliver(random)
      const [first, ...others] = stores.map((store) =>
        JSON.stringify(store.getState()),
      )
      others.forEach((other) => expect(other).toBe(first))
    }
  })

  it('lets a reaction win even if its clock is behind', () => {
    vi.useFakeTimers()
    const network = createNetwork()
    const [a, b] = [createSynced(network), createSynced(network)]
    vi.setSystemTime(1_000_000)
    a.setState({ text: 'question' })
    network.deliver()
    vi.setSystemTime(1_000)
    b.setState({ text: 'answer' })
    network.deliver()
    expect(a.getState().text).toBe('answer')
    expect(b.getState().text).toBe('answer')
  })

  it('only syncs filtered keys, and never functions', () => {
    const network = createNetwork()
    const a = createSynced(network, (key) => key !== 'text')
    const b = createSynced(network)
    const { inc } = b.getState()
    a.setState({ text: 'private', count: 1, inc: () => {} })
    b.setState({ text: 'ignored' })
    network.deliver()
    expect(a.getState().text).toBe('private')
    expect(b.getState()).toEqual({ text: 'ignored', count: 1, inc })
  })

  it('stops on close', () => {
    const network = createNetwork()
    const [a, b] = [createSynced(network), createSynced(network)]
    expectTypeOf(a.sync.close).toEqualTypeOf<() => void>()
    b.sync.close()
    a.getState().inc()
    network.deliver()
    expect(b.getState().count).toBe(0)
  })

  it('works inside persist', () => {
    const network = createNetwork()
    const saved = new Map<string, string>()
    const storage = createJSONStorage<State>(() => ({
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    }))
    const b = createStore<{ count: number }>()(
      persist(
        sync(() => ({ count: 0 }), {
          name: 'test',
          createChannel: network.createChannel,
        }),
        { name: 'saved', storage: storage as any },
      ),
    )
    const a = createSynced(network)
    a.getState().inc()
    network.deliver()
    expect(b.getState().count).toBe(1)
    expect(JSON.parse(saved.get('saved')!).state.count).toBe(1)
  })

  it('uses BroadcastChannel by default, and nothing without it', async () => {
    const create = () =>
      createStore<{ count: number }>()(
        sync(() => ({ count: 0 }), { name: 'default' }),
      )
    const [a, b] = [create(), create()]
    a.setState({ count: 1 })
    await vi.waitFor(() => expect(b.getState().count).toBe(1))
    a.sync.close()
    b.sync.close()

    vi.stubGlobal('BroadcastChannel', undefined)
    const c = create()
    c.setState({ count: 2 })
    expect(c.getState().count).toBe(2)
    c.sync.close()
    vi.unstubAllGlobals()
  })
})
