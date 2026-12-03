import { defineConfig } from 'vitest/config';
import { swcPlugin } from './vitest.shared.js';

export default defineConfig({
  plugins: [swcPlugin],
  test: {
    include: ['test/integration/**/*.test.ts'],
    environment: 'node',
    // each test file creates and drops its own disposable database
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
