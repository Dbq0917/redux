---
id: createpersistentstore
title: createPersistentStore
hide_title: true
description: 'API > createPersistentStore: a sequenced, cross-tab action log'
---

&nbsp;

# `createPersistentStore(reducer, options?, preloadedState?)`

Creates a Redux store whose actions are persisted as an ordered log and
shared by every tab that uses the same storage and `storageKey`.

```ts
import { createPersistentStore } from 'redux'

const store = createPersistentStore(reducer, {
  storageKey: 'shopping-cart',
  maxEntries: 200
})

store.dispatch({ type: 'cart/add', id: 'sku-1' })
```

## Arguments

1. `reducer` _(Function)_: The root reducer.
2. [`options`] _(Object)_: Persistent log options.
3. [`preloadedState`] _(any)_: Initial state used when no snapshot exists.

### Options

- `storageKey` / `key` _(string)_: Storage namespace. Defaults to
  `@@redux/action-log`.
- `storage` _(Storage)_: A `localStorage`-compatible object. Defaults to
  browser `localStorage`, or shared in-memory storage outside the browser.
- `maxEntries` / `maxActionEntries` _(number)_: Maximum number of persisted
  action records. Reaching the limit folds the records into a state
  snapshot. Defaults to 500.
- `channel` _(BroadcastChannel | null)_: Channel used for immediate
  cross-tab delivery. Pass `null` to disable it.
- `eventTarget` _(EventTarget | null)_: Target for `storage` events. Defaults
  to `window` when available.
- `initialState` _(any)_: Equivalent to `preloadedState`.

## Sequencing and delivery

Every submitted action receives the next open integer sequence. Actions are
applied strictly in sequence order:

- If a later action arrives before an earlier one, it waits until the gap is
  filled.
- A sequence is delivered at most once. Re-sent records are ignored.
- If two tabs try to claim the same sequence, only one record remains at that
  position. The other submitter retries at the next open sequence instead of
  overwriting the winner.
- Reducers receive the sequence in `action.meta.actionSeq`. The original
  action object is still returned unchanged from `dispatch`.

Sequence positions live in one persisted action record per storage key, so
commits from different tabs do not replace a single shared JSON blob.

## Compaction

When the number of stored action records reaches `maxEntries`, the log writes
a snapshot of the current state and removes the records covered by that
snapshot. Reloading the store starts from the snapshot and replays only the
remaining records, producing the same state as replaying the original log.

## Returns

`PersistentStore`, which is a normal Redux store plus:

- `actionLog`: Low-level log operations (`submit`, `receive`, `getEntries`,
  `getSnapshot`, `getNextSequence`, `subscribe`, `clear`, `close`).
- `getActionLog()`: Current stored entries, sorted by sequence.
- `getActionLogSnapshot()`: The latest state checkpoint.
- `getNextActionSequence()`: Next open sequence.
- `receiveAction(entry)`: Deliver a `{ seq, action }` record supplied by a
  custom transport.
- `clearActionLog()`: Remove all persisted records and reset the store.
- `closeActionLog()`: Detach storage, channel, and storage event listeners.
