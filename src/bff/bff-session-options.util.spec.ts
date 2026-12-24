import { describe, expect, it } from 'vitest';

import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { assertBffSessionOptions, refreshIdentityTimeoutMs, refreshLockTtlMs } from './bff-session-options.util.js';

const VALID: BffSessionModuleOptions = {
    namespace: 'gym-web-bff',
    identityApiUrl: 'http://identity:3000',
    identityTimeoutMs: 5_000,
    sessionTtlSeconds: 30 * 24 * 3600,
    cookie: { name: '__Host-gym_web', secure: true },
    refresh: { lockTtlMs: 10_000, waitMs: 8_000 },
    allowedOrigins: ['https://gym.example.com'],
};

describe('assertBffSessionOptions', () => {
    it('accepts a sound configuration', () => {
        expect(assertBffSessionOptions(VALID)).toBe(VALID);
    });

    it('refuses an empty origin allowlist rather than reading it as "allow all"', () => {
        expect(() => assertBffSessionOptions({ ...VALID, allowedOrigins: [] })).toThrow(/allowedOrigins/);
    });

    it('refuses a wildcard or a path in an origin', () => {
        expect(() => assertBffSessionOptions({ ...VALID, allowedOrigins: ['*'] })).toThrow(/wildcard/);
        expect(() => assertBffSessionOptions({ ...VALID, allowedOrigins: ['https://gym.example.com/'] })).toThrow();
    });

    it('refuses a refresh lock that could expire while its holder is still waiting on identity', () => {
        expect(() => assertBffSessionOptions({ ...VALID, refresh: { lockTtlMs: 5_000, waitMs: 5_000 } })).toThrow(
            /lockTtlMs/,
        );
    });

    it('refuses a refresh given less time than any other call, or more than a minute', () => {
        const refreshing = (identityTimeoutMs: number): BffSessionModuleOptions => ({
            ...VALID,
            refresh: { ...VALID.refresh, identityTimeoutMs },
        });

        expect(() => assertBffSessionOptions(refreshing(4_000))).toThrow(/refresh\.identityTimeoutMs/);
        expect(() => assertBffSessionOptions(refreshing(60_001))).toThrow(/refresh\.identityTimeoutMs/);
        expect(() => assertBffSessionOptions(refreshing(20_000))).not.toThrow();
    });

    it('holds the lock past the refresh for a BFF that never heard of the longer timeout', () => {
        expect(refreshIdentityTimeoutMs(VALID)).toBe(30_000);
        expect(refreshLockTtlMs(VALID)).toBe(35_000);
        expect(refreshLockTtlMs({ ...VALID, refresh: { ...VALID.refresh, lockTtlMs: 90_000 } })).toBe(90_000);
    });

    it('refuses a __Host- cookie without Secure', () => {
        expect(() => assertBffSessionOptions({ ...VALID, cookie: { name: '__Host-gym_web', secure: false } })).toThrow(
            /__Host-/,
        );
    });
});
