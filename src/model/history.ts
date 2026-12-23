import { useCallback, useRef, useState, useSyncExternalStore } from 'react';

/**
 * What Ctrl+Z and the Undo button act on while a feature is open. A sketch being drawn has steps of its own;
 * any other open feature has none, so undo waits instead of taking away the features underneath it.
 */
export interface UndoScope { undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean }
let scope: UndoScope | null = null;
const scopeListeners = new Set<() => void>();
/** Take over undo and redo (null gives them back to the document). */
export function setUndoScope(s: UndoScope | null) {
  if (scope === s) return;
  scope = s;
  for (const l of scopeListeners) l();
}
const subscribeScope = (fn: () => void) => (scopeListeners.add(fn), () => void scopeListeners.delete(fn));

/**
 * Document state with undo/redo. commit() records an undo step; mutate() changes the present
 * without one (live dragging), after checkpoint() has recorded where the drag started.
 * While frozen.current is true nothing changes the document. While a feature is open, undo and redo go
 * to it (setUndoScope).
 */
export function useHistory<T>(initial: T | (() => T), frozen?: { readonly current: boolean }) {
  const [state, setAny] = useState(() => ({ past: [] as T[], present: typeof initial === 'function' ? (initial as () => T)() : initial, future: [] as T[] }));
  const ref = useRef(state);
  ref.current = state;
  const open = useSyncExternalStore(subscribeScope, () => scope);

  const setState = useCallback<typeof setAny>((s) => { if (!frozen?.current) setAny(s); }, [frozen]);

  const commit = useCallback((fn: (d: T) => T) => {
    setState((s) => {
      const next = fn(s.present);
      if (next === s.present) return s;
      return { past: [...s.past.slice(-99), s.present], present: next, future: [] };
    });
  }, [setState]);
  const mutate = useCallback((fn: (d: T) => T) => setState((s) => ({ ...s, present: fn(s.present) })), [setState]);
  const checkpoint = useCallback(() => setState((s) => ({ past: [...s.past.slice(-99), s.present], present: s.present, future: [] })), [setState]);
  const undo = useCallback(() => {
    if (scope) return scope.undo();
    setState((s) => (s.past.length ? { past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future] } : s));
  }, [setState]);
  const redo = useCallback(() => {
    if (scope) return scope.redo();
    setState((s) => (s.future.length ? { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1) } : s));
  }, [setState]);
  const reset = useCallback((d: T) => setState({ past: [], present: d, future: [] }), [setState]);

  return { doc: state.present, canUndo: open ? open.canUndo : state.past.length > 0, canRedo: open ? open.canRedo : state.future.length > 0, commit, mutate, checkpoint, undo, redo, reset };
}
