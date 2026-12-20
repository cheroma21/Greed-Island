import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// In development the console talks to the local Nakama through Vite's proxy, so the
// browser sees one origin. In production it is served behind the same host as the API.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/v2': process.env.NAKAMA_HOST ?? 'http://127.0.0.1:7350',
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
