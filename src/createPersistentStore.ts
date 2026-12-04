import type { Action, UnknownAction } from './types/actions'
import type { Reducer } from './types/reducers'
import type { Store, Unsubscribe } from './types/store'
import { createStore } from './createStore'
import ActionTypes from './utils/actionTypes'
import isPlainObject from './utils/isPlainObject'
import { kindOf } from './utils/kindOf'

const LOG_VERSION = 1
const DEFAULT_STORAGE_KEY = '@@redux/action-log'
const DEFAULT_MAX_ENTRIES = 500
const ACTION_KEY_SUFFIX = ':action:'
const SNAPSHOT_KEY_SUFFIX = ':snapshot'
const RESET_ACTION_TYPE = '@@redux-action-log/RESET'

export type ActionLogStorage = Pick<
  Storage,
  'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'
>

interface ActionLogRecord<A extends Action> {
  version: number
  seq: number
  action: A
  owner?: string
}

interface StoredSnapshot {
  version: number
  baseSeq: number
  state: unknown
}

interface ResetEvent {
  type: 'reset'
  snapshot: ActionLogSnapshot | undefined
  state: unknown
  hasState: boolean
}

interface ActionEvent<A extends Action> {
  type: 'action'
  entry: ActionLogEntry<A>
}

type ActionLogEvent<A extends Action> = ResetEvent | ActionEvent<A>

type ActionLogListener<A extends Action> = (event: ActionLogEvent<A>) => void

export interface ActionLogChannel {
  postMessage(message: unknown): void
  close?(): void
  addEventListener?(
    type: 'message',
    listener: (event: { data: unknown }) => void
  ): void
  removeEventListener?(
    type: 'message',
    listener: (event: { data: unknown }) => void
  ): void
  onmessage?: ((event: { data: unknown }) => void) | null
}

/**
 * A single, ordered record in a persistent action log.
 */
export interface ActionLogEntry<A extends Action = UnknownAction> {
  seq: number
  action: A
}

/**
 * A state checkpoint written when the action log reaches its entry limit.
 */
export interface ActionLogSnapshot {
  baseSeq: number
  state: unknown
}

/**
 * Options for {@link createPersistentStore}.
 */
export interface PersistentStoreOptions {
  /**
   * Namespace for the action log. Different stores/apps should use different
   * keys. Defaults to `@@redux/action-log`.
   */
  storageKey?: string
  /**
   * Alias for `storageKey`.
   */
  key?: string
  /**
   * A `localStorage`-compatible object. When omitted, browser `localStorage`
   * is used when available, otherwise an in-memory store shared by stores in
   * this JavaScript context.
   */
  storage?: ActionLogStorage
  /**
   * Maximum number of persisted action records. When the log reaches this
   * limit, the records are folded into a state snapshot. Defaults to 500.
   */
  maxEntries?: number
  /**
   * Alias for `maxEntries`.
   */
  maxActionEntries?: number
  /**
   * A `BroadcastChannel`-compatible object used for immediate cross-tab
   * delivery. Pass `null` to disable broadcasting explicitly.
   */
  channel?: ActionLogChannel | null
  /**
   * Event target used for `storage` events. Defaults to `window` when it is
   * available. Pass `null` to disable storage event listening.
   */
  eventTarget?: EventTarget | null
  /**
   * Initial state used when there is no persisted snapshot. Equivalent to the
   * `preloadedState` argument on the store factory.
   */
  initialState?: unknown
}

/**
 * Public operations exposed by a persistent store's action log.
 */
export interface PersistentActionLog<A extends Action = UnknownAction> {
  submit(action: A): ActionLogEntry<A>
  receive(entry: ActionLogEntry<A>): void
  getEntries(): readonly ActionLogEntry<A>[]
  getSnapshot(): ActionLogSnapshot | undefined
  getNextSequence(): number
  subscribe(listener: ActionLogListener<A>): Unsubscribe
  clear(): void
  close(): void
}

/**
 * A Redux store whose actions are persisted, sequenced, and shared between
 * tabs.
 */
export interface PersistentStore<
  S = unknown,
  A extends Action = UnknownAction
> extends Store<S, A> {
  readonly actionLog: PersistentActionLog<A>
  getActionLog(): readonly ActionLogEntry<A>[]
  getActionLogSnapshot(): ActionLogSnapshot | undefined
  getNextActionSequence(): number
  receiveAction(entry: ActionLogEntry<A>): void
  clearActionLog(): void
  closeActionLog(): void
}

class MemoryStorage implements ActionLogStorage {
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
    this.values.set(key, String(value))
  }

  removeItem(key: string) {
    this.values.delete(key)
  }
}

const sharedMemoryStorage = new MemoryStorage()
const storageIds = new WeakMap<object, number>()
const logRegistry = new Map<string, Set<ActionLogImpl<Action>>>()
let storageIdCounter = 0

function getStorageId(storage: ActionLogStorage) {
  let id = storageIds.get(storage)
  if (id === undefined) {
    id = ++storageIdCounter
    storageIds.set(storage, id)
  }
  return id
}

function getDefaultStorage(): ActionLogStorage {
  if (typeof globalThis !== 'undefined') {
    try {
      const storage = (globalThis as { localStorage?: ActionLogStorage })
        .localStorage
      if (storage) {
        return storage
      }
    } catch {
      // Access to localStorage can throw in sandboxed/private contexts.
    }
  }
  return sharedMemoryStorage
}

function createOwnerId() {
  return `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`
}

function readStoredJson<T>(storage: ActionLogStorage, key: string): T | null {
  const value = storage.getItem(key)
  if (value === null) {
    return null
  }
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

function assertValidAction(action: unknown): asserts action is Action {
  if (!isPlainObject(action)) {
    throw new Error(
      `Actions must be plain objects. Instead, the actual type was: '${kindOf(
        action
      )}'.`
    )
  }
  const actionObject = action as Record<string, unknown>
  if (typeof actionObject.type === 'undefined') {
    throw new Error(
      'Actions may not have an undefined "type" property. You may have misspelled an action type string constant.'
    )
  }
  if (typeof actionObject.type !== 'string') {
    throw new Error('Action "type" property must be a string.')
  }
}

function listStorageKeys(storage: ActionLogStorage) {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key !== null) {
      keys.push(key)
    }
  }
  return keys
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

class ActionLogImpl<A extends Action> implements PersistentActionLog<A> {
  private readonly storage: ActionLogStorage
  private readonly storageKey: string
  private readonly ownerId = createOwnerId()
  private readonly registryKey: string
  private readonly channel: ActionLogChannel | undefined
  private readonly ownsChannel: boolean
  private readonly eventTarget: EventTarget | null
  private readonly listeners = new Set<ActionLogListener<A>>()
  private readonly knownEntries = new Map<number, ActionLogEntry<A>>()
  private readonly pendingEntries = new Map<number, ActionLogEntry<A>>()
  private snapshot: ActionLogSnapshot | undefined
  private deliveredSeq = 0
  private started = false
  private closed = false
  private scheduledRefresh = false
  private readonly messageListener = (event: { data: unknown }) => {
    const data = event.data as
      | { type?: string; entry?: ActionLogEntry<A> }
      | undefined
    if (!data || typeof data.type !== 'string') {
      return
    }
    if (data.type === 'action' && data.entry) {
      this.receive(data.entry)
    } else if (data.type === 'snapshot') {
      this.scheduleRefresh()
    }
  }
  private readonly storageListener = (event: Event) => {
    const key = (event as Event & { key?: string | null }).key
    if (
      key === null ||
      key === undefined ||
      key.startsWith(`${this.storageKey}:`)
    ) {
      this.scheduleRefresh()
    }
  }

  constructor(
    options: PersistentStoreOptions,
    storage: ActionLogStorage,
    storageKey: string
  ) {
    this.storage = storage
    this.storageKey = storageKey
    this.registryKey = `${getStorageId(storage)}:${storageKey}`

    const suppliedChannel = options.channel
    if (suppliedChannel === null) {
      this.channel = undefined
      this.ownsChannel = false
    } else if (suppliedChannel !== undefined) {
      this.channel = suppliedChannel
      this.ownsChannel = false
    } else {
      const browserWindow = typeof window !== 'undefined' ? window : undefined
      const BroadcastChannelConstructor = browserWindow?.BroadcastChannel
      if (BroadcastChannelConstructor) {
        try {
          this.channel = new BroadcastChannelConstructor(
            `${storageKey}:actions`
          ) as unknown as ActionLogChannel
          this.ownsChannel = true
        } catch {
          this.channel = undefined
          this.ownsChannel = false
        }
      } else {
        this.channel = undefined
        this.ownsChannel = false
      }
    }

    if (options.eventTarget === null) {
      this.eventTarget = null
    } else if (options.eventTarget !== undefined) {
      this.eventTarget = options.eventTarget
    } else {
      this.eventTarget =
        typeof window !== 'undefined' ? (window as EventTarget) : null
    }

    this.refresh()

    let registryEntries = logRegistry.get(this.registryKey)
    if (!registryEntries) {
      registryEntries = new Set()
      logRegistry.set(this.registryKey, registryEntries)
    }
    registryEntries.add(this as unknown as ActionLogImpl<Action>)

    if (this.channel?.addEventListener) {
      this.channel.addEventListener('message', this.messageListener)
    } else if (this.channel) {
      this.channel.onmessage = this.messageListener
    }

    if (this.eventTarget?.addEventListener) {
      this.eventTarget.addEventListener('storage', this.storageListener)
    }
  }

  getInitialState(fallback: unknown, hasFallback: boolean) {
    if (this.snapshot) {
      return this.snapshot.state
    }
    return hasFallback ? fallback : undefined
  }

  start() {
    if (this.started || this.closed) {
      return
    }
    this.started = true
    this.drain()
  }

  submit(action: A): ActionLogEntry<A> {
    this.assertOpen()
    assertValidAction(action)
    this.refresh()

    const entry = this.claimEntry(action)
    this.knownEntries.set(entry.seq, entry)
    if (entry.seq > this.deliveredSeq) {
      this.pendingEntries.set(entry.seq, entry)
    }

    this.broadcast({ type: 'action', entry })
    this.notifyOtherLogs(entry)
    this.drain()
    return entry
  }

  receive(entry: ActionLogEntry<A>) {
    if (this.closed) {
      return
    }
    if (
      !entry ||
      !isPositiveInteger(entry.seq) ||
      !isPlainObject(entry.action)
    ) {
      return
    }
    if (entry.seq <= this.deliveredSeq) {
      return
    }
    if (this.pendingEntries.has(entry.seq)) {
      return
    }

    const receivedEntry = {
      seq: entry.seq,
      action: entry.action as A
    }
    this.knownEntries.set(entry.seq, receivedEntry)
    this.pendingEntries.set(entry.seq, receivedEntry)
    if (this.started) {
      this.drain()
    }
  }

  getEntries(): readonly ActionLogEntry<A>[] {
    return Array.from(this.knownEntries.values()).sort(
      (left, right) => left.seq - right.seq
    )
  }

  getSnapshot(): ActionLogSnapshot | undefined {
    return this.snapshot
      ? {
          baseSeq: this.snapshot.baseSeq,
          state: this.snapshot.state
        }
      : undefined
  }

  getNextSequence(): number {
    const baseSeq = this.snapshot?.baseSeq ?? 0
    let seq = baseSeq + 1
    while (this.readActionRecord(seq) !== null) {
      seq++
    }
    return seq
  }

  getDeliveredSequence(): number {
    return this.deliveredSeq
  }

  getStoredEntryCount(): number {
    return this.readActionKeys().length
  }

  subscribe(listener: ActionLogListener<A>): Unsubscribe {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  compact(deliveredSeq: number, state: unknown) {
    if (this.closed || deliveredSeq <= (this.snapshot?.baseSeq ?? 0)) {
      return
    }

    const storedSnapshot = this.readSnapshot()
    if (storedSnapshot && storedSnapshot.baseSeq >= deliveredSeq) {
      if (storedSnapshot.baseSeq > this.deliveredSeq) {
        this.refresh()
      }
      return
    }

    const snapshot: StoredSnapshot = {
      version: LOG_VERSION,
      baseSeq: deliveredSeq,
      state
    }

    try {
      this.storage.setItem(
        this.snapshotStorageKey(deliveredSeq),
        JSON.stringify(snapshot)
      )
    } catch {
      // If the state cannot be serialized, keep the action log intact.
      return
    }

    this.snapshot = {
      baseSeq: deliveredSeq,
      state
    }

    const actionKeys = this.readActionKeys()
    actionKeys.forEach(({ seq, key }) => {
      if (seq <= deliveredSeq) {
        this.storage.removeItem(key)
      }
    })

    this.knownEntries.forEach((_, seq) => {
      if (seq <= deliveredSeq) {
        this.knownEntries.delete(seq)
      }
    })
    this.pendingEntries.forEach((_, seq) => {
      if (seq <= deliveredSeq) {
        this.pendingEntries.delete(seq)
      }
    })

    const snapshotPrefix = `${this.storageKey}${SNAPSHOT_KEY_SUFFIX}:`
    listStorageKeys(this.storage).forEach(key => {
      if (!key.startsWith(snapshotPrefix)) {
        return
      }
      const seq = Number(key.slice(snapshotPrefix.length))
      if (isPositiveInteger(seq) && seq < deliveredSeq) {
        this.storage.removeItem(key)
      }
    })

    this.broadcast({ type: 'snapshot' })
    this.notifyOtherLogsSnapshot()
  }

  clear() {
    this.assertOpen()
    listStorageKeys(this.storage).forEach(key => {
      if (key.startsWith(`${this.storageKey}:`)) {
        this.storage.removeItem(key)
      }
    })

    this.snapshot = undefined
    this.deliveredSeq = 0
    this.knownEntries.clear()
    this.pendingEntries.clear()
    this.broadcast({ type: 'snapshot' })
    this.emitReset(undefined, undefined, false)
    this.notifyOtherLogsSnapshot()
  }

  close() {
    if (this.closed) {
      return
    }
    this.closed = true
    this.listeners.clear()

    const registryEntries = logRegistry.get(this.registryKey)
    registryEntries?.delete(this as unknown as ActionLogImpl<Action>)
    if (registryEntries && registryEntries.size === 0) {
      logRegistry.delete(this.registryKey)
    }

    if (this.channel?.removeEventListener) {
      this.channel.removeEventListener('message', this.messageListener)
    } else if (this.channel) {
      this.channel.onmessage = null
    }
    if (this.ownsChannel) {
      this.channel?.close?.()
    }
    this.eventTarget?.removeEventListener?.('storage', this.storageListener)
  }

  private assertOpen() {
    if (this.closed) {
      throw new Error('This action log has been closed.')
    }
  }

  private snapshotStorageKey(seq: number) {
    return `${this.storageKey}${SNAPSHOT_KEY_SUFFIX}:${seq}`
  }

  private actionStorageKey(seq: number) {
    return `${this.storageKey}${ACTION_KEY_SUFFIX}${seq}`
  }

  private readSnapshot(): StoredSnapshot | null {
    const prefix = `${this.storageKey}${SNAPSHOT_KEY_SUFFIX}:`
    let latest: StoredSnapshot | null = null

    listStorageKeys(this.storage).forEach(key => {
      if (!key.startsWith(prefix)) {
        return
      }
      const seq = Number(key.slice(prefix.length))
      if (!isPositiveInteger(seq)) {
        return
      }
      const record = readStoredJson<StoredSnapshot>(this.storage, key)
      if (
        !record ||
        record.version !== LOG_VERSION ||
        record.baseSeq !== seq ||
        !('state' in record)
      ) {
        return
      }
      if (!latest || record.baseSeq > latest.baseSeq) {
        latest = record
      }
    })

    return latest
  }

  private readActionRecord(seq: number): ActionLogRecord<A> | null {
    const record = readStoredJson<ActionLogRecord<A>>(
      this.storage,
      this.actionStorageKey(seq)
    )
    if (
      !record ||
      record.version !== LOG_VERSION ||
      record.seq !== seq ||
      !isPlainObject(record.action)
    ) {
      return null
    }
    return record
  }

  private readActionKeys() {
    const prefix = `${this.storageKey}${ACTION_KEY_SUFFIX}`
    return listStorageKeys(this.storage)
      .filter(key => key.startsWith(prefix))
      .map(key => ({
        key,
        seq: Number(key.slice(prefix.length))
      }))
      .filter((item): item is { key: string; seq: number } =>
        isPositiveInteger(item.seq)
      )
      .sort((left, right) => left.seq - right.seq)
  }

  private refresh() {
    if (this.closed) {
      return
    }

    const storedSnapshot = this.readSnapshot()
    const previousBaseSeq = this.snapshot?.baseSeq ?? 0
    let resetEvent: ResetEvent | undefined

    if (
      storedSnapshot &&
      storedSnapshot.baseSeq > Math.max(previousBaseSeq, this.deliveredSeq)
    ) {
      this.snapshot = {
        baseSeq: storedSnapshot.baseSeq,
        state: storedSnapshot.state
      }
      this.deliveredSeq = storedSnapshot.baseSeq
      this.pendingEntries.forEach((_, seq) => {
        if (seq <= storedSnapshot.baseSeq) {
          this.pendingEntries.delete(seq)
        }
      })
      this.knownEntries.forEach((_, seq) => {
        if (seq <= storedSnapshot.baseSeq) {
          this.knownEntries.delete(seq)
        }
      })
      resetEvent = {
        type: 'reset',
        snapshot: this.snapshot,
        state: storedSnapshot.state,
        hasState: true
      }
    } else if (storedSnapshot && !this.snapshot) {
      this.snapshot = {
        baseSeq: storedSnapshot.baseSeq,
        state: storedSnapshot.state
      }
      this.deliveredSeq = Math.max(this.deliveredSeq, storedSnapshot.baseSeq)
    }

    this.readActionKeys().forEach(({ seq }) => {
      if (seq <= this.deliveredSeq) {
        return
      }
      const record = this.readActionRecord(seq)
      if (!record) {
        return
      }
      const entry: ActionLogEntry<A> = {
        seq,
        action: record.action
      }
      this.knownEntries.set(seq, entry)
      if (!this.pendingEntries.has(seq)) {
        this.pendingEntries.set(seq, entry)
      }
    })

    if (resetEvent && this.started) {
      this.emit(resetEvent)
    }
    if (this.started) {
      this.drain()
    }
  }

  private scheduleRefresh() {
    if (this.closed || this.scheduledRefresh) {
      return
    }
    this.scheduledRefresh = true
    queueMicrotask(() => {
      this.scheduledRefresh = false
      this.refresh()
    })
  }

  private claimEntry(action: A): ActionLogEntry<A> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const baseSeq = this.snapshot?.baseSeq ?? 0
      let seq = baseSeq + 1
      while (this.readActionRecord(seq) !== null) {
        seq++
      }

      const record: ActionLogRecord<A> = {
        version: LOG_VERSION,
        seq,
        action,
        owner: `${this.ownerId}:${attempt}`
      }
      const key = this.actionStorageKey(seq)

      try {
        this.storage.setItem(key, JSON.stringify(record))
      } catch (error) {
        throw new Error(
          `Unable to persist the action at sequence ${seq}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }

      const persisted = readStoredJson<ActionLogRecord<A>>(this.storage, key)
      if (persisted?.owner === record.owner) {
        return { seq, action }
      }

      // Another tab claimed the same sequence. Re-read the shared log and
      // retry at the next open sequence instead of overwriting its action.
      this.refresh()
    }

    throw new Error(
      'Unable to claim the next action sequence after 100 attempts.'
    )
  }

  private drain() {
    while (!this.closed) {
      const nextSeq = this.deliveredSeq + 1
      const entry = this.pendingEntries.get(nextSeq)
      if (!entry) {
        return
      }
      this.pendingEntries.delete(nextSeq)
      this.deliveredSeq = nextSeq
      this.emit({
        type: 'action',
        entry
      })
    }
  }

  private emitReset(
    snapshot: ActionLogSnapshot | undefined,
    state: unknown,
    hasState: boolean
  ) {
    this.emit({
      type: 'reset',
      snapshot,
      state,
      hasState
    })
  }

  private emit(event: ActionLogEvent<A>) {
    this.listeners.forEach(listener => listener(event))
  }

  private broadcast(message: unknown) {
    try {
      this.channel?.postMessage(message)
    } catch {
      // A closed or unavailable channel should not break local commits.
    }
  }

  private notifyOtherLogs(entry: ActionLogEntry<A>) {
    const registryEntries = logRegistry.get(this.registryKey)
    registryEntries?.forEach(log => {
      if (log !== (this as unknown as ActionLogImpl<Action>)) {
        log.receive(entry as ActionLogEntry<Action>)
      }
    })
  }

  private notifyOtherLogsSnapshot() {
    const registryEntries = logRegistry.get(this.registryKey)
    registryEntries?.forEach(log => {
      if (log !== (this as unknown as ActionLogImpl<Action>)) {
        log.refresh()
      }
    })
  }
}

function createPersistentStoreInternal<S, A extends Action, PreloadedState>(
  reducer: Reducer<S, A, PreloadedState>,
  options: PersistentStoreOptions,
  preloadedState: PreloadedState | undefined,
  hasPreloadedState: boolean
): PersistentStore<S, A> {
  if (typeof reducer !== 'function') {
    throw new Error('Expected the root reducer to be a function.')
  }

  const storage = options.storage ?? getDefaultStorage()
  const storageKey = options.storageKey ?? options.key ?? DEFAULT_STORAGE_KEY
  const configuredMaxEntries =
    options.maxEntries ?? options.maxActionEntries ?? DEFAULT_MAX_ENTRIES
  const maxEntries = Math.max(1, Math.floor(configuredMaxEntries))
  const actionLog = new ActionLogImpl<A>(options, storage, storageKey)

  const fallbackHasState =
    hasPreloadedState || options.initialState !== undefined
  const fallbackState = hasPreloadedState
    ? preloadedState
    : options.initialState
  const initialState = actionLog.getInitialState(
    fallbackState,
    fallbackHasState
  )

  const logReducer: Reducer<S, A, PreloadedState> = (state, action) => {
    if (action.type === RESET_ACTION_TYPE) {
      const resetAction = action as unknown as {
        hasState: boolean
        state: unknown
      }
      return (
        resetAction.hasState
          ? resetAction.state
          : reducer(undefined, {
              type: ActionTypes.INIT
            } as A)
      ) as S
    }
    return reducer(state as S | PreloadedState | undefined, action)
  }

  const store = createStore(logReducer, initialState as PreloadedState)
  const baseDispatch = store.dispatch.bind(store)

  function maybeCompact() {
    if (actionLog.getStoredEntryCount() >= maxEntries) {
      actionLog.compact(actionLog.getDeliveredSequence(), store.getState())
    }
  }

  // Sequence metadata makes the position visible to reducers while keeping
  // the action object returned from `dispatch` unchanged.
  function withSequence(action: A, seq: number): A {
    const actionWithMeta = action as UnknownAction
    const meta = isPlainObject(actionWithMeta.meta)
      ? (actionWithMeta.meta as Record<string, unknown>)
      : {}
    return {
      ...action,
      meta: {
        ...meta,
        actionSeq: seq
      }
    } as A
  }

  const unsubscribe = actionLog.subscribe(event => {
    if (event.type === 'reset') {
      baseDispatch({
        type: RESET_ACTION_TYPE,
        state: event.state,
        hasState: event.hasState
      } as unknown as A)
      return
    }

    baseDispatch(withSequence(event.entry.action, event.entry.seq))
    maybeCompact()
  })

  actionLog.start()

  const persistentStore = store as PersistentStore<S, A>
  const actionLogApi: PersistentActionLog<A> = {
    submit: action => actionLog.submit(action),
    receive: entry => actionLog.receive(entry),
    getEntries: () => actionLog.getEntries(),
    getSnapshot: () => actionLog.getSnapshot(),
    getNextSequence: () => actionLog.getNextSequence(),
    subscribe: listener => actionLog.subscribe(listener),
    clear: () => actionLog.clear(),
    close: () => actionLog.close()
  }

  Object.assign(persistentStore, {
    actionLog: actionLogApi,
    dispatch: (action: A) => {
      actionLog.submit(action)
      return action
    },
    getActionLog: () => actionLog.getEntries(),
    getActionLogSnapshot: () => actionLog.getSnapshot(),
    getNextActionSequence: () => actionLog.getNextSequence(),
    receiveAction: (entry: ActionLogEntry<A>) => actionLog.receive(entry),
    clearActionLog: () => actionLog.clear(),
    closeActionLog: () => {
      unsubscribe()
      actionLog.close()
    }
  })

  return persistentStore
}

/**
 * Creates a Redux store backed by a persistent, ordered action log.
 *
 * Actions receive monotonically increasing sequence numbers. A sequence is
 * applied only after every preceding sequence has been delivered, duplicates
 * are ignored, and the same log is shared by all tabs using the same
 * `storageKey` and storage.
 *
 * When the number of stored action records reaches `maxEntries`, actions are
 * folded into a state snapshot. Replaying the snapshot and the remaining
 * records produces the same state as replaying the complete log.
 */
export function createPersistentStore<S, A extends Action, PreloadedState = S>(
  reducer: Reducer<S, A, PreloadedState>,
  options?: PersistentStoreOptions,
  preloadedState?: PreloadedState
): PersistentStore<S, A> {
  return createPersistentStoreInternal(
    reducer,
    options ?? {},
    preloadedState,
    preloadedState !== undefined
  )
}

/**
 * Alias for {@link createPersistentStore}, emphasizing cross-tab
 * synchronization.
 */
export const createSyncedStore = createPersistentStore
