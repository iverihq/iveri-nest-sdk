import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';
import type { RedisService } from '../redis/redis.service.js';

import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { BffSessionStore } from './bff-session-store.service.js';

const OPTIONS = {
    namespace: 'gym-web-bff',
    sessionTtlSeconds: 3600,
    refresh: { lockTtlMs: 10_000, waitMs: 8_000 },
} as BffSessionModuleOptions;

const SESSION_ID = 'b'.repeat(43);

const redisServiceWith = (client: Redis | null): RedisService =>
    ({ getClient: () => client, isConfigured: () => client !== null }) as unknown as RedisService;

/** A client whose every command fails the way a dropped connection does. */
const downClient = (): Redis => {
    const fail = (): Promise<never> =>
        Promise.reject(new Error("Stream isn't writeable and enableOfflineQueue is false"));

    return { get: fail, set: fail, del: fail, ttl: fail, eval: fail } as unknown as Redis;
};

describe('BffSessionStore', () => {
    describe('fails closed', () => {
        it('answers 503, never "no session", when Redis drops a read', async () => {
            const store = new BffSessionStore(OPTIONS, redisServiceWith(downClient()));

            await expect(store.read(SESSION_ID)).rejects.toBeInstanceOf(ServiceUnavailableException);
        });

        it('answers 503 when it cannot write a new session', async () => {
            const store = new BffSessionStore(OPTIONS, redisServiceWith(downClient()));

            await expect(
                store.create(SESSION_ID, {
                    principal: {} as never,
                    accessToken: 'a',
                    refreshToken: 'r',
                    accessTokenExpiresAt: 0,
                    signedInAt: '',
                }),
            ).rejects.toBeInstanceOf(ServiceUnavailableException);
        });

        it('answers 503 when it cannot take the refresh lock', async () => {
            const store = new BffSessionStore(OPTIONS, redisServiceWith(downClient()));

            await expect(store.tryLockRefresh(SESSION_ID)).rejects.toBeInstanceOf(ServiceUnavailableException);
        });

        it('answers 503 with no Redis configured at all', async () => {
            const store = new BffSessionStore(OPTIONS, redisServiceWith(null));

            await expect(store.read(SESSION_ID)).rejects.toBeInstanceOf(ServiceUnavailableException);
        });

        it('refuses to start without Redis', () => {
            expect(() => new BffSessionStore(OPTIONS, redisServiceWith(null)).onModuleInit()).toThrow(/Redis/);
        });

        it('does not turn a failed lock release into an error', async () => {
            const store = new BffSessionStore(OPTIONS, redisServiceWith(downClient()));

            await expect(store.releaseRefreshLock({ key: 'k', token: 't' })).resolves.toBeUndefined();
        });
    });

    it('keys a session by a hash of its id, under one hash tag, never the id itself', () => {
        const key = new BffSessionStore(OPTIONS, redisServiceWith(null)).keyOf(SESSION_ID);

        expect(key).toMatch(/^gym-web-bff:bff:session:\{[A-Za-z0-9_-]{43}\}$/);
        expect(key).not.toContain(SESSION_ID);
    });
});
