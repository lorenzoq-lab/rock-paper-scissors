/**
 * Production migration entry point (bundled to dist/migrate.js):
 *   DATABASE_URL=postgres://… [DATABASE_CA_CERT=…] node dist/migrate.js
 * Run it once per deploy, BEFORE starting the new server version (Fly: release_command).
 */
import { createDb } from './db/client';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

// Same TLS settings as the server, so migrations never connect less securely than the app.
const db = createDb(url, { caCert: process.env.DATABASE_CA_CERT ?? null, poolMax: 1 });
try {
  await db.migrate();
  console.log('migrations applied');
} finally {
  await db.close();
}
