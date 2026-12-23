import { useCallback, useRef, useState } from 'react';

/**
 * Document state with undo/redo. commit() records an undo step; mutate() changes the present
 * without one (live dragging), after checkpoint() has recorded where the drag started.
 * While frozen.current is true nothing changes the document.
 */
export function useHistory<T>(initial: T | (() => T), frozen?: { readonly current: boolean }) {
  const [state, setAny] = useState(() => ({ past: [] as T[], present: typeof initial === 'function' ? (initial as () => T)() : initial, future: [] as T[] }));
  const ref = useRef(state);
  ref.current = state;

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
  const undo = useCallback(() => setState((s) => (s.past.length ? { past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future] } : s)), [setState]);
  const redo = useCallback(() => setState((s) => (s.future.length ? { past: [...s.past, s.present], present: s.future[0], future: s.future.slice(1) } : s)), [setState]);
  const reset = useCallback((d: T) => setState({ past: [], present: d, future: [] }), [setState]);

  return { doc: state.present, canUndo: state.past.length > 0, canRedo: state.future.length > 0, commit, mutate, checkpoint, undo, redo, reset };
}
