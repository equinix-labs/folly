import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Many tests load the API descriptions of the catalog, and that takes 3 to 5 seconds on a CI runner.
    // The default of 5 seconds is too short for the slowest of them.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
