import { defineConfig } from 'vitest/config'

// Coverage is off unless `--coverage` is passed, so the default `vitest run` path is unchanged.
// `include` every source file so untested modules surface as gaps instead of being silently absent.
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
    },
  },
})
