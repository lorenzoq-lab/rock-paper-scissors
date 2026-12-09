/** Tiny typed event emitter (used for presentation cues). */
export type CueListener<T> = (payload: T) => void;

export interface Emitter<M extends Record<string, unknown>> {
  on<K extends keyof M>(event: K, listener: CueListener<M[K]>): () => void;
  /** Subscribe to every event (e.g. an animation queue). */
  onAny(listener: <K extends keyof M>(event: K, payload: M[K]) => void): () => void;
  emit<K extends keyof M>(event: K, payload: M[K]): void;
}

export function createEmitter<M extends Record<string, unknown>>(): Emitter<M> {
  const listeners = new Map<keyof M, Set<CueListener<never>>>();
  const anyListeners = new Set<<K extends keyof M>(event: K, payload: M[K]) => void>();
  return {
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(listener as CueListener<never>);
      return () => set.delete(listener as CueListener<never>);
    },
    onAny(listener) {
      anyListeners.add(listener);
      return () => anyListeners.delete(listener);
    },
    emit(event, payload) {
      for (const l of [...(listeners.get(event) ?? [])])
        (l as CueListener<typeof payload>)(payload);
      for (const l of [...anyListeners]) l(event, payload);
    },
  };
}
