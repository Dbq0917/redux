import type { Action } from 'redux'
import { createPersistentStore, createSyncedStore } from 'redux'

type CounterAction =
  | { type: 'increment'; amount?: number }
  | { type: 'set'; value: number }

interface CounterState {
  count: number
  seen: string[]
}

const counterReducer = (
  state: CounterState = { count: 0, seen: [] },
  action: CounterAction
): CounterState => {
  switch (action.type) {
    case 'increment':
      return {
        count: state.count + (action.amount ?? 1),
        seen: [...state.seen, action.type]
      }
    case 'set':
      return {
        count: action.value,
        seen: [...state.seen, action.type]
      }
    default:
      return state
  }
}

class TestStorage {
  private values = new Map<string, string>()

  get length() {
    return this.values.size
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null
  }

  getItem(key: string) {
    return this.values.get(key) ?? null
  }

  setItem(key: string, value: string) {
    this.values.set(key, value)
  }

  removeItem(key: string) {
    this.values.delete(key)
  }

  keys() {
    return Array.from(this.values.keys())
  }

  textSize() {
    return Array.from(this.values.values()).reduce(
      (size, value) => size + value.length,
      0
    )
  }
}

describe('createPersistentStore', () => {
  it('restores actions from storage after a reload', () => {
    const storage = new TestStorage()
    const options = { storage, storageKey: 'reload', maxEntries: 100 }

    const first = createPersistentStore(counterReducer, options)
    first.dispatch({ type: 'increment' })
    first.dispatch({ type: 'increment', amount: 2 })

    expect(first.getState().count).toBe(3)
    expect(first.getActionLog()).toEqual([
      { seq: 1, action: { type: 'increment' } },
      { seq: 2, action: { type: 'increment', amount: 2 } }
    ])

    const reloaded = createSyncedStore(counterReducer, options)
    expect(reloaded.getState()).toEqual(first.getState())
    expect(reloaded.getActionLog().map(entry => entry.seq)).toEqual([1, 2])
  })

  it('shares newly submitted actions between stores immediately', () => {
    const storage = new TestStorage()
    const options = { storage, storageKey: 'shared' }
    const left = createPersistentStore(counterReducer, options)
    const right = createPersistentStore(counterReducer, options)

    left.dispatch({ type: 'increment' })
    expect(right.getState().count).toBe(1)

    right.dispatch({ type: 'set', value: 10 })
    expect(left.getState().count).toBe(10)
    expect(left.getActionLog().map(entry => entry.seq)).toEqual([1, 2])
    expect(right.getActionLog().map(entry => entry.seq)).toEqual([1, 2])
  })

  it('delivers out-of-order actions in sequence and ignores duplicates', () => {
    const store = createPersistentStore(counterReducer, {
      storage: new TestStorage(),
      storageKey: 'ordered'
    })

    store.receiveAction({
      seq: 3,
      action: { type: 'increment', amount: 3 }
    })
    expect(store.getState()).toEqual({ count: 0, seen: [] })

    store.receiveAction({
      seq: 1,
      action: { type: 'increment', amount: 1 }
    })
    expect(store.getState()).toEqual({
      count: 1,
      seen: ['increment']
    })

    store.receiveAction({
      seq: 2,
      action: { type: 'set', value: 2 }
    })
    expect(store.getState()).toEqual({
      count: 5,
      seen: ['increment', 'set', 'increment']
    })

    store.receiveAction({
      seq: 1,
      action: { type: 'increment', amount: 1 }
    })
    expect(store.getState().count).toBe(5)
    expect(store.getState().seen).toHaveLength(3)
  })

  it('gives concurrent submitters different sequence numbers', () => {
    const storage = new TestStorage()
    const options = { storage, storageKey: 'concurrent' }
    const first = createPersistentStore(counterReducer, options)
    const second = createPersistentStore(counterReducer, options)

    first.dispatch({ type: 'increment' })
    second.dispatch({ type: 'increment' })

    expect(first.getActionLog().map(entry => entry.seq)).toEqual([1, 2])
    expect(second.getActionLog().map(entry => entry.seq)).toEqual([1, 2])
    expect(first.getState().count).toBe(2)
    expect(second.getState().count).toBe(2)
  })

  it('folds excess persisted records into a snapshot without changing state', () => {
    const storage = new TestStorage()
    const options = { storage, storageKey: 'folded', maxEntries: 10 }
    const store = createPersistentStore(counterReducer, options)

    for (let index = 0; index < 50; index++) {
      store.dispatch({ type: 'increment' })
    }

    const stateBeforeReload = store.getState()
    const actionKeyCount = storage
      .keys()
      .filter(key => key.includes(':action:')).length

    expect(actionKeyCount).toBeLessThanOrEqual(10)
    expect(store.getActionLogSnapshot()?.baseSeq).toBeGreaterThan(0)

    const reloaded = createPersistentStore(counterReducer, options)
    expect(reloaded.getState()).toEqual(stateBeforeReload)

    for (let index = 0; index < 500; index++) {
      store.dispatch({ type: 'increment' })
    }

    const laterTextSize = storage.textSize()
    expect(laterTextSize).toBeLessThan(20_000)
  })

  it('attaches the sequence to actions delivered to reducers', () => {
    const seenSequences: number[] = []
    const reducer = (
      state = 0,
      action: Action & { meta?: { actionSeq?: number } }
    ) => {
      if (action.type === 'record') {
        seenSequences.push(action.meta?.actionSeq ?? -1)
        return state
      }
      return state
    }

    const store = createPersistentStore(reducer, {
      storage: new TestStorage(),
      storageKey: 'sequence-meta'
    })
    const action = { type: 'record' } as const

    expect(store.dispatch(action)).toBe(action)
    store.dispatch(action)
    expect(seenSequences).toEqual([1, 2])
  })
})
