import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    // Scaffold only: remove this when the first feature adds real tests.
    passWithNoTests: true,
  },
});
