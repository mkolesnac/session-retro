import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.mjs', 'lib/**/*.test.mjs', 'tools/**/*.test.mjs'],
    exclude: ['**/node_modules/**', 'tests/fixtures/**'],
    testTimeout: 30000,
  },
});
