import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Loads the committed documentation fixture for every test file (tests/setup.ts).
    setupFiles: ['tests/setup.ts'],
    // Used by `npm run test:coverage` (CI). The thresholds sit a few points below the
    // measured coverage so a real drop fails CI; raise them when coverage rises.
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // Generated map-view bundles (built from apps/, which runs in the browser).
      exclude: ['src/apps/generated/**'],
      reporter: ['text-summary', 'text'],
      thresholds: { lines: 85, statements: 85, functions: 85, branches: 75 },
    },
  },
});
