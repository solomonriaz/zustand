import type {
  StateCreator,
  StoreApi,
  StoreMutatorIdentifier,
} from '../vanilla.ts'

/** The part of `BroadcastChannel` that `sync` uses. */
export interface SyncChannel {
  postMessage: (message: any) => void
  onmessage: ((event: any) => void) | null
  close: () => void
}

export interface SyncOptions<T> {
  /** Stores with the same name are kept in sync. */
  name: string
  /** Choose the top-level keys to sync. Functions are never synced. */
  filter?: (key: keyof T) => boolean
  /**
   * Create the connection to the other stores. It must deliver messages to
   * all of them, but may do so late, twice, or in any order.
   *
   * @default (name) => new BroadcastChannel(name)
   */
  createChannel?: (name: string) => SyncChannel | undefined
}

type Sync = <
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
>(
  initializer: StateCreator<T, [...Mps, ['zustand/sync', never]], Mcs>,
  options: SyncOptions<T>,
) => StateCreator<T, Mps, [['zustand/sync', never], ...Mcs]>

type Write<T, U> = Omit<T, keyof U> & U

type StoreSync = {
  sync: {
    /** Stop syncing. The store itself keeps working. */
    close: () => void
  }
}

declare module '../vanilla' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface StoreMutators<S, A> {
    ['zustand/sync']: Write<S, StoreSync>
  }
}

// When and by whom a key was last written.
type Version = [time: number, peer: string]
type Entries = Record<string, { value: unknown; version: Version }>
type Message = { type: 'hello' } | { type: 'write'; entries: Entries }

const isNewer = (a: Version, b: Version | undefined) =>
  !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])

const createBroadcastChannel = (name: string): SyncChannel | undefined =>
  typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel(name)

type SyncImpl = <T extends object>(
  storeInitializer: StateCreator<T, [], []>,
  options: SyncOptions<T>,
) => StateCreator<T, [], []>

const syncImpl: SyncImpl =
  (fn, { name, filter, createChannel = createBroadcastChannel }) =>
  (set, get, api) => {
    type T = ReturnType<typeof fn>
    const peer = Math.random().toString(36).slice(2)
    // Only for keys written since the start, as initial values are no news.
    const versions = new Map<string, Version>()
    // A hybrid logical clock. It follows the wall clock, but never goes back
    // and is always ahead of every write this store has seen. So a reaction to
    // a write wins over it, even if the clocks of both sides disagree.
    let clock = 0

    const channel = createChannel(name)

    const post = (keys: Iterable<string>) => {
      const state = get() as Record<string, unknown>
      const entries: Entries = {}
      for (const key of keys) {
        entries[key] = { value: state[key], version: versions.get(key)! }
      }
      if (Object.keys(entries).length) {
        channel!.postMessage({ type: 'write', entries } satisfies Message)
      }
    }

    const setState = ((partial: any, replace: any, ...args: any[]) => {
      const previous = (get() ?? {}) as Record<string, unknown>
      ;(set as any)(partial, replace, ...args)
      const state = (get() ?? {}) as Record<string, unknown>
      const changed = Object.keys({ ...previous, ...state }).filter(
        (key) =>
          !Object.is(previous[key], state[key]) &&
          typeof state[key] !== 'function' &&
          (!filter || filter(key as keyof T)),
      )
      if (channel && changed.length) {
        clock = Math.max(clock + 1, Date.now())
        changed.forEach((key) => versions.set(key, [clock, peer]))
        post(changed)
      }
    }) as StoreApi<T>['setState']

    api.setState = setState
    ;(api as any).sync = {
      close: () => {
        if (channel) {
          channel.onmessage = null
          channel.close()
        }
      },
    }
    const initialState = fn(setState, get, api)

    if (channel) {
      channel.onmessage = ({ data }: { data: Message }) => {
        if (data.type === 'hello') {
          post(versions.keys())
          return
        }
        // Each key is decided on its own by comparing versions. This gives the
        // same result for any order of messages, so all stores converge.
        const update: Record<string, unknown> = {}
        for (const [key, { value, version }] of Object.entries(data.entries)) {
          clock = Math.max(clock, version[0])
          if (
            isNewer(version, versions.get(key)) &&
            (!filter || filter(key as keyof T))
          ) {
            versions.set(key, version)
            update[key] = value
          }
        }
        if (Object.keys(update).length) {
          set(update as Partial<T>)
        }
      }
      // Ask the others for what has been written before this store existed.
      channel.postMessage({ type: 'hello' } satisfies Message)
    }

    return initialState
  }

export const sync = syncImpl as unknown as Sync
