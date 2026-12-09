/**
 * Production: the API server also serves the built web app (one origin → the session cookie
 * and WebSocket just work, no CORS). Adds security headers and an SPA fallback so
 * /lobby/<slug> links load the app.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/** apps/web/dist, whether running from source (src/http) or the bundle (dist/). */
export function findWebDist(): string | null {
  const fromEnv = process.env.WEB_DIST_DIR;
  const candidates = [
    ...(fromEnv ? [fromEnv] : []),
    fileURLToPath(new URL('../../web/dist', import.meta.url)), // bundled: apps/server/dist
    fileURLToPath(new URL('../../../web/dist', import.meta.url)), // source: apps/server/src/http
  ];
  return candidates.find((dir) => existsSync(`${dir}/index.html`)) ?? null;
}

export async function registerWebApp(app: FastifyInstance): Promise<void> {
  const root = findWebDist();
  if (!root) throw new Error('SERVE_WEB is on but apps/web/dist was not found — run the web build');

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // 'self' covers same-origin ws:/wss: in current browsers.
        connectSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"], // React inline style props
        scriptSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });

  await app.register(fastifyStatic, {
    root,
    wildcard: false,
    index: ['index.html'],
    // Hashed asset files never change; index.html must always be revalidated.
    setHeaders: (res, path) => {
      res.header(
        'cache-control',
        path.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
      );
    },
  });
  // The SPA fallback lives in the app-wide not-found handler (see errors.ts).
}
