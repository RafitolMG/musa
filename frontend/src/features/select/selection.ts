import { createContext, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { useLocation } from 'react-router-dom'
import type { LibraryItem } from '@/shared/api/types'
import { useWithKept } from '@/features/player/previewKeep'
import { between, follow, inOrder, keyOf, type Picked } from './pick'

/**
 * Selecting many songs (docs/SELECTION.md). A page puts its list in a
 * `Selectable`; its rows then take part in the selection, which lives here and
 * not in them: long lists only mount the rows on screen, and picking one must
 * repaint that one only. There is one selection at a time, and the bar
 * (SelectionBar) acts on it.
 */

type Playlist = {
  id: string
  /** Both leave the page as it was, and throw, when they fail. */
  remove: (songs: LibraryItem[]) => Promise<unknown>
  move: (songs: LibraryItem[], to: { id: string; name: string }) => Promise<unknown>
}

type ListOptions = {
  /** Every song of the list, in its order. */
  items: LibraryItem[]
  /** The ones its filter lets through. */
  shown?: LibraryItem[]
  /** `items` is only what the server has sent of the list (a filter of its
   *  own, more pages): a song missing from it hasn't left it. */
  partial?: boolean
  /** For a playlist of yours. */
  playlist?: Playlist
}

export class SelectScope {
  items: LibraryItem[] = []
  shown: LibraryItem[] = []
  partial = false
  playlist: Playlist | undefined

  /** Start selecting, with none picked. */
  start = () => begin(this, new Map(), null)
}

type Selection = {
  scope: SelectScope
  picked: Picked<LibraryItem>
  /** The last row touched, where a range starts. */
  anchor: string | null
  /** An action is under way: what it takes out of the list stays picked until
   *  it's known to have gone well. */
  busy: boolean
}

let state: Selection | null = null
const listeners = new Set<() => void>()

function set(next: Selection | null) {
  state = next
  for (const l of listeners) l()
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function useSelection(): Selection | null {
  return useSyncExternalStore(subscribe, () => state)
}

function begin(scope: SelectScope, picked: Picked<LibraryItem>, anchor: string | null) {
  set({ scope, picked, anchor, busy: false })
}

const of = (scope: SelectScope) => (state?.scope === scope ? state : null)

function toggle(scope: SelectScope, song: LibraryItem) {
  const key = keyOf(song)
  const cur = of(scope)
  const picked = new Map(cur?.picked)
  if (!picked.delete(key)) picked.set(key, song)
  if (cur) set({ ...cur, picked, anchor: key })
  else begin(scope, picked, key)
}

function pickRange(scope: SelectScope, song: LibraryItem) {
  const key = keyOf(song)
  const cur = of(scope)
  const picked = new Map(cur?.picked)
  for (const x of between(scope.shown, cur?.anchor ?? null, key)) picked.set(keyOf(x), x)
  if (cur) set({ ...cur, picked, anchor: key })
  else begin(scope, picked, key)
}

/** Everything the list shows, on top of what was picked. */
export function pickAll() {
  if (!state) return
  const picked = new Map(state.picked)
  for (const x of state.scope.shown) picked.set(keyOf(x), x)
  set({ ...state, picked })
}

export function pickNone() {
  if (state) set({ ...state, picked: new Map() })
}

export function endSelection(scope: SelectScope | undefined = state?.scope) {
  if (state && state.scope === scope) set(null)
}

/** Run an action on the selection, which ends if it goes well and stays as it
 *  was if it throws or answers false. One ended by hand meanwhile isn't
 *  brought back. */
export async function withSelection(action: () => unknown): Promise<void> {
  const scope = state?.scope
  if (!state || !scope) return
  set({ ...state, busy: true })
  let ok = false
  try {
    ok = (await action()) !== false
  } finally {
    // The list, which may be about to show again what it took out, catches up
    // on its own.
    if (!ok && state?.scope === scope) set({ ...state, busy: false })
  }
  if (ok) endSelection(scope)
}

/** The songs picked, in the order of the list. */
export const pickedSongs = (s: Selection) => inOrder(s.picked, s.scope.items)

function listChanged(scope: SelectScope) {
  const cur = of(scope)
  if (!cur || cur.busy) return
  if (scope.items.length === 0 && !scope.partial) return set(null)
  // A new state either way: the bar also tells whether all of it is picked.
  set({ ...cur, picked: follow(cur.picked, scope.items, scope.partial) })
}

export const SelectContext = createContext<SelectScope | null>(null)

/** A list of songs to select from, for the pages that need its `start`. Its
 *  rows go in a SelectList of what this returns; the others use Selectable. */
export function useSelectable({ items: listed, shown: filtered, partial = false, playlist }: ListOptions): SelectScope {
  const [scope] = useState(() => new SelectScope())
  const items = useWithKept(listed)
  const shown = useWithKept(filtered ?? listed)
  useLayoutEffect(() => {
    scope.playlist = playlist
  })
  useLayoutEffect(() => {
    scope.items = items
    scope.shown = shown
    scope.partial = partial
    listChanged(scope)
  }, [scope, items, shown, partial])
  // Another address in the same page (the next radio batch, another artist) is
  // another list.
  const { pathname, search } = useLocation()
  useEffect(() => () => endSelection(scope), [scope, pathname, search])
  return scope
}

/** Its part in the selection of the list a row is in, if there is one. */
export function useRowSelect(song: LibraryItem) {
  const scope = useContext(SelectContext)
  const key = keyOf(song)
  // A number, so only the rows whose answer changes render again.
  const phase = useSyncExternalStore(subscribe, () => (!scope || state?.scope !== scope ? 0 : state.picked.has(key) ? 2 : 1))
  return {
    key,
    selecting: phase > 0,
    picked: phase === 2,
    start: scope ? () => toggle(scope, song) : undefined,
    /** Whether a press on the row was for the selection. */
    press: (e: MouseEvent): boolean => {
      if (!scope) return false
      if (e.shiftKey) pickRange(scope, song)
      else if (phase > 0 || e.ctrlKey || e.metaKey) toggle(scope, song)
      else return false
      return true
    },
  }
}
