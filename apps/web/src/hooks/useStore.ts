import type { Store } from '@jnp/client-core';
import { useSyncExternalStore } from 'react';

/** React binding for client-core stores. The only place React touches store internals. */
export function useStore<S>(store: Store<S>): S {
  return useSyncExternalStore((onChange) => store.subscribe(onChange), store.get, store.get);
}
