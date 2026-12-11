import { describe, expect, it } from 'vitest';

import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { assertBffSessionOptions } from './bff-session-options.util.js';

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

    it('refuses a __Host- cookie without Secure', () => {
        expect(() => assertBffSessionOptions({ ...VALID, cookie: { name: '__Host-gym_web', secure: false } })).toThrow(
            /__Host-/,
        );
    });
});
