import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Cap file-level workers on oversized hosts without raising concurrency on smaller machines,
    // preserving 15s testTimeout and preventing nested tsx subprocess CPU oversubscription.
    maxWorkers: Math.min(availableParallelism(), 4),
  },
});
