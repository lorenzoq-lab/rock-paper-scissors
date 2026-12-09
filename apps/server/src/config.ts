import { z } from 'zod';

/** Dev default: in-process Postgres stored on disk, so the app runs without Docker. */
const DEV_DATABASE_URL = 'pglite:.data/pglite';
const DAY_MS = 24 * 60 * 60 * 1000;

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    WEB_ORIGIN: z.url().default('http://localhost:5173'),
    DATABASE_URL: z.string().optional(),
    /** PEM CA certificate for verified TLS to Postgres (e.g. Supabase's). */
    DATABASE_CA_CERT: z.string().optional(),
    /** Max connections in the pool (keep under your provider's pooler limit). */
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    AUTH_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(10),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
    /** Bearer token for GET /api/metrics. Unset in production → endpoint disabled. */
    METRICS_TOKEN: z.string().min(16).optional(),
    /** Behind a load balancer / reverse proxy: trust X-Forwarded-* (client IP, https). */
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    /** On SIGTERM: stop new matches, wait up to this long for live ones to finish. */
    SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).default(120_000),
    /** Serve the built web app (apps/web/dist) from this server. Default: on in production. */
    SERVE_WEB: z.enum(['true', 'false']).optional(),
    // Dev/E2E-only round timing overrides (ignored in production).
    JNP_ROUND_MS: z.coerce.number().int().min(500).optional(),
    JNP_INTRO_MS: z.coerce.number().int().min(0).optional(),
    JNP_REVEAL_MS: z.coerce.number().int().min(0).optional(),
  })
  .transform((env, ctx) => {
    const isProd = env.NODE_ENV === 'production';
    const databaseUrl =
      env.DATABASE_URL ??
      (isProd ? undefined : env.NODE_ENV === 'test' ? 'pglite:memory' : DEV_DATABASE_URL);
    if (!databaseUrl) {
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'Required in production' });
      return z.NEVER;
    }
    if (isProd && !/^postgres(ql)?:\/\//.test(databaseUrl)) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'Production requires a postgres:// URL (PGlite is for dev/tests only)',
      });
      return z.NEVER;
    }
    return {
      env: env.NODE_ENV,
      isProd,
      host: env.HOST,
      port: env.PORT,
      webOrigin: env.WEB_ORIGIN,
      databaseUrl,
      database: { caCert: env.DATABASE_CA_CERT ?? null, poolMax: env.DATABASE_POOL_MAX },
      sessionTtlMs: env.SESSION_TTL_DAYS * DAY_MS,
      authRateLimitPerMin: env.AUTH_RATE_LIMIT_PER_MIN,
      logLevel: env.LOG_LEVEL ?? (env.NODE_ENV === 'test' ? 'silent' : 'info'),
      metricsToken: env.METRICS_TOKEN ?? null,
      trustProxy: env.TRUST_PROXY === 'true',
      shutdownGraceMs: env.SHUTDOWN_GRACE_MS,
      serveWeb: env.SERVE_WEB ? env.SERVE_WEB === 'true' : isProd,
      /** Round timing overrides; always empty in production. */
      matchTiming: isProd
        ? {}
        : {
            ...(env.JNP_ROUND_MS !== undefined && { roundMs: env.JNP_ROUND_MS }),
            ...(env.JNP_INTRO_MS !== undefined && { introMs: env.JNP_INTRO_MS }),
            ...(env.JNP_REVEAL_MS !== undefined && { revealMs: env.JNP_REVEAL_MS }),
          },
    };
  });

export type Config = z.infer<typeof envSchema>;

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
