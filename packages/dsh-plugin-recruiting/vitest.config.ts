import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    globalSetup: ['./tests/vitest-global-setup.ts'],
    setupFiles: ['./tests/vitest-setup.ts'],
    globals: false,
    clearMocks: true,
    restoreMocks: true
  }
})
