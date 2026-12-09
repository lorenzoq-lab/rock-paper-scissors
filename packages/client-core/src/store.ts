/**
 * Minimal observable store — the building block for session, wallet, matchmaking,
 * lobby and match stores. Framework-agnostic: React (or PixiJS, or anything)
 * subscribes from the outside; nothing here knows about rendering.
 */
export type Listener<S> = (state: S, prev: S) => void;

export interface Store<S> {
  get(): S;
  set(next: S | ((prev: S) => S)): void;
  subscribe(listener: Listener<S>): () => void;
}

export function createStore<S>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<Listener<S>>();

  return {
    get: () => state,
    set(next) {
      const prev = state;
      state = typeof next === 'function' ? (next as (p: S) => S)(prev) : next;
      if (Object.is(state, prev)) return;
      for (const l of [...listeners]) l(state, prev);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
