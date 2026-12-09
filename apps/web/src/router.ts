/**
 * Minimal router (two routes don't need a library). Presentation-only: it maps the URL to a
 * screen; lobby presence follows the route (see App).
 */
import { useSyncExternalStore } from 'react';

export type Route = { name: 'home' } | { name: 'lobby'; slug: string };

function parse(pathname: string): Route {
  const m = /^\/lobby\/([a-z0-9-]{4,32})\/?$/.exec(pathname);
  return m ? { name: 'lobby', slug: m[1]! } : { name: 'home' };
}

let current = parse(location.pathname);
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

window.addEventListener('popstate', () => {
  current = parse(location.pathname);
  emit();
});

export function navigate(path: string): void {
  if (path === location.pathname) return;
  history.pushState(null, '', path);
  current = parse(path);
  emit();
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

export const lobbyPath = (slug: string) => `/lobby/${slug}`;
export const lobbyUrl = (slug: string) => `${location.origin}${lobbyPath(slug)}`;
