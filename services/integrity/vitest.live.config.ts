import { defineConfig } from 'vitest/config';

// Live tests drive the Docker Compose stack; run with `npm run e2e:strict` from the root.
export default defineConfig({
  test: {
    include: ['test-live/**/*.live.test.ts'],
    testTimeout: 60000,
    hookTimeout: 300000,
    fileParallelism: false,
  },
});
