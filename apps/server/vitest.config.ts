import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // A shared real Postgres (CI) can't be used by several test files at once.
    fileParallelism: !process.env.TEST_DATABASE_URL,
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
