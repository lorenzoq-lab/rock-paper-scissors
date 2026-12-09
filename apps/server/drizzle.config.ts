import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://jnp:jnp_dev_password@localhost:5432/jnp',
  },
  strict: true,
  verbose: true,
});
