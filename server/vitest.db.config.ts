import { defineConfig } from 'vitest/config';

// Database tests run against the Docker Compose Postgres (`npm run dev:up` first).
// They exercise the PL/pgSQL ledger functions directly, including concurrent callers.
export default defineConfig({
  test: {
    include: ['test-db/**/*.db.test.ts'],
    testTimeout: 30000,
    fileParallelism: false,
  },
});
