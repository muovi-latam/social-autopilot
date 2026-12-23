import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const apiTarget = process.env.API_URL ?? 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Resolve @social-autopilot/core to its TypeScript source, so it needs no build step.
  resolve: { conditions: ['source'] },
  // The tests run in Node: the same condition, so they need no build step either.
  ssr: { resolve: { conditions: ['source'], externalConditions: ['source'] } },
  server: {
    proxy: { '/api': { target: apiTarget, rewrite: (path) => path.replace(/^\/api/, '') } },
  },
  test: { include: ['src/**/*.test.{ts,tsx}'], passWithNoTests: true },
});
