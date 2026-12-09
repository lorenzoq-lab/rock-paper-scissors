/**
 * Which browser origins may make state-changing requests and open WebSockets (CSRF / CSWSH).
 *
 * - Production: exactly WEB_ORIGIN.
 * - Development/test: WEB_ORIGIN plus any loopback origin (localhost, *.localhost, 127.0.0.1, [::1])
 *   on any port. That lets you play two accounts side by side in ONE browser via
 *   http://p1.localhost:5173 and http://p2.localhost:5173: different hostnames get separate cookie
 *   jars, so each tab keeps its own session.
 *
 * Requests with no Origin header (curl, server-to-server) are allowed; they can't carry a victim's
 * browser cookies cross-site, and every request is still authenticated.
 */
import type { Config } from '../config';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return LOOPBACK.has(hostname) || hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  config: Pick<Config, 'webOrigin' | 'isProd'>,
): boolean {
  if (!origin) return true;
  if (origin === config.webOrigin) return true;
  return !config.isProd && isLoopbackOrigin(origin);
}
