import { defineConfig } from 'vitest/config';

/** Tests that start the Cloudflare runtime (workerd), kept apart from `npm test`. */
export default defineConfig({
  test: {
    include: ['tests/worker/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
