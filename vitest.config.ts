import { defineConfig } from 'vitest/config';

const shared = {
    environment: 'node' as const,
    // `@Type()` and the class-validator decorators read design-time metadata, which only
    // exists once the polyfill is loaded. Nest does this in main.ts; a spec has no main.ts.
    setupFiles: ['reflect-metadata'],
};

/**
 * Two projects: `unit` runs with no Docker (`pnpm test`), `redis` starts a real Redis or Postgres in
 * Testcontainers for the specs named `*.redis.spec.ts` and `*.postgres.spec.ts` (`pnpm test:redis`). CI runs both.
 */
export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    ...shared,
                    name: 'unit',
                    include: ['src/**/*.spec.ts'],
                    exclude: ['src/**/*.{redis,postgres}.spec.ts'],
                },
            },
            {
                test: {
                    ...shared,
                    name: 'redis',
                    include: ['src/**/*.{redis,postgres}.spec.ts'],
                    testTimeout: 30_000,
                    hookTimeout: 120_000,
                },
            },
        ],
    },
});
