import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Principal } from '@iveri/contracts/identity';
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CorrelationIdService } from '../context/correlation-id.service.js';
import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';
import { UnauthenticatedException } from '../exception/unauthenticated.exception.js';

import { BffIdentityClient } from './bff-identity.client.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import type { BffSessionRecord } from './bff-session-record.interface.js';
import type { BffRefreshLock, BffSessionStore } from './bff-session-store.service.js';
import { BffSessionService } from './bff-session.service.js';

/**
 * Renewing a session against an identity that is slow, over real HTTP: what matters is a rotation
 * that is **committed before its answer arrives**, which a fake returning promises cannot show.
 */

const PRINCIPAL = { userId: 'u-1', tenantId: 't-1', permissions: [] } as unknown as Principal;

/** Identity's rule: a refresh token works once, and a spent one ends every session of the person. */
class IdentityServer {
    refreshCalls = 0;
    replays = 0;
    /** How long an answer takes **after** the rotation is committed; `null` never answers. */
    answerDelayMs: number | null = 0;
    /** What happens elsewhere while identity is still looking the person up. */
    beforeMeAnswers: () => Promise<void> = () => Promise.resolve();
    readonly live = new Set<string>();
    private readonly spent = new Set<string>();
    private generation = 0;
    private server: Server;

    async start(): Promise<string> {
        this.server = createServer((request, response) => {
            if (request.url?.endsWith('/auth/me')) {
                void this.beforeMeAnswers().then(() => {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end(JSON.stringify({ ...PRINCIPAL, firstName: 'Nino' }));
                });

                return;
            }

            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                const { refreshToken } = JSON.parse(Buffer.concat(chunks).toString()) as { refreshToken: string };
                const answer = this.rotate(refreshToken);

                if (this.answerDelayMs === null) return;

                setTimeout(() => {
                    response.writeHead(answer ? 200 : 401, { 'content-type': 'application/json' });
                    response.end(JSON.stringify(answer ?? { error: { code: 'UNAUTHENTICATED' } }));
                }, this.answerDelayMs);
            });
        });
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));

        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    async stop(): Promise<void> {
        this.server.closeAllConnections();
        await new Promise((resolve) => this.server.close(resolve));
    }

    issue(): { accessToken: string; refreshToken: string; expiresInSeconds: number } {
        this.generation += 1;
        this.live.add(`refresh-${this.generation}`);

        return {
            accessToken: `access-${this.generation}`,
            refreshToken: `refresh-${this.generation}`,
            expiresInSeconds: 900,
        };
    }

    rotate(refreshToken: string): ReturnType<IdentityServer['issue']> | null {
        this.refreshCalls += 1;

        if (this.spent.has(refreshToken)) {
            this.replays += 1;
            this.live.clear();

            return null;
        }

        if (!this.live.delete(refreshToken)) return null;

        this.spent.add(refreshToken);

        return this.issue();
    }
}

/** The store's contract in memory, shared by every "replica" built over it. */
class MemoryStore {
    readonly records = new Map<string, BffSessionRecord>();
    private readonly locks = new Map<string, string>();

    async read(id: string): Promise<BffSessionRecord | null> {
        return Promise.resolve(this.records.get(id) ?? null);
    }

    async replace(id: string, record: BffSessionRecord): Promise<boolean> {
        if (!this.records.has(id)) return Promise.resolve(false);
        this.records.set(id, record);

        return Promise.resolve(true);
    }

    async remove(id: string): Promise<void> {
        this.records.delete(id);

        return Promise.resolve();
    }

    async tryLockRefresh(id: string): Promise<BffRefreshLock | null> {
        if (this.locks.has(id)) return Promise.resolve(null);
        const lock = { key: id, token: Math.random().toString() };
        this.locks.set(id, lock.token);

        return Promise.resolve(lock);
    }

    async releaseRefreshLock(lock: BffRefreshLock): Promise<void> {
        if (this.locks.get(lock.key) === lock.token) this.locks.delete(lock.key);

        return Promise.resolve();
    }
}

const SESSION_ID = 's'.repeat(43);
const IDENTITY_TIMEOUT_MS = 50;
const WAIT_MS = 300;
const RENEWAL_TIMEOUT_MS = 1_500;

describe('renewing a session while identity is slow', () => {
    let identity: IdentityServer;
    let identityApiUrl: string;
    let store: MemoryStore;

    beforeEach(async () => {
        identity = new IdentityServer();
        identityApiUrl = await identity.start();
        store = new MemoryStore();

        const tokens = identity.issue();
        store.records.set(SESSION_ID, {
            principal: PRINCIPAL,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessTokenExpiresAt: Date.now() - 1,
            signedInAt: new Date().toISOString(),
        });
        // The same person, signed in on a phone.
        identity.live.add('phone');
    });

    afterEach(async () => {
        await identity.stop();
    });

    const replica = (): BffSessionService => {
        const options: BffSessionModuleOptions = {
            namespace: 'gym-web-bff',
            identityApiUrl,
            identityTimeoutMs: IDENTITY_TIMEOUT_MS,
            sessionTtlSeconds: 3_600,
            cookie: { name: 'gym_web', secure: true },
            refresh: { lockTtlMs: 200, waitMs: WAIT_MS, identityTimeoutMs: RENEWAL_TIMEOUT_MS },
            allowedOrigins: ['https://gym.example.com'],
        };

        return new BffSessionService(
            options,
            store as unknown as BffSessionStore,
            new BffIdentityClient(options, new HttpService(axios.create())),
            new CorrelationIdService(),
        );
    };

    const browserRequest = (): Request =>
        ({ headers: { cookie: `gym_web=${SESSION_ID}` }, ip: '10.1.2.3' }) as unknown as Request;

    it('serves the request itself when the answer is slower than other calls but inside the wait', async () => {
        identity.answerDelayMs = IDENTITY_TIMEOUT_MS + 20;

        await expect(replica().getAccessToken(browserRequest())).resolves.toBe('access-2');
    });

    it('keeps an answer that arrives after the browser was told to try again', async () => {
        identity.answerDelayMs = WAIT_MS * 3;
        const service = replica();

        await expect(service.getAccessToken(browserRequest())).rejects.toBeInstanceOf(ServiceUnavailableException);
        // Trying again while it is still on its way joins it rather than sending the spent token.
        await expect(service.getAccessToken(browserRequest())).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(identity.replays).toBe(0);
        expect(identity.live).toContain('phone');
        await sleep(WAIT_MS * 2);

        await expect(service.getAccessToken(browserRequest())).resolves.toBe('access-2');
        expect(identity.refreshCalls).toBe(1);
        expect(identity.live).toEqual(new Set(['phone', 'refresh-2']));
    });

    it('does the same across two replicas', async () => {
        identity.answerDelayMs = WAIT_MS * 3;
        const first = replica();
        const second = replica();

        const early = await Promise.allSettled([
            first.getAccessToken(browserRequest()),
            second.getAccessToken(browserRequest()),
        ]);
        expect(early.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
        await sleep(WAIT_MS * 3);

        await expect(second.getAccessToken(browserRequest())).resolves.toBe('access-2');
        await expect(first.getAccessToken(browserRequest())).resolves.toBe('access-2');
        expect(identity.refreshCalls).toBe(1);
        expect(identity.replays).toBe(0);
    });

    it('gives a request on another replica its whole wait, however long earlier ones have waited', async () => {
        identity.answerDelayMs = WAIT_MS * 1.3;
        const holder = replica().getAccessToken(browserRequest());
        const second = replica();
        const earlier = second.getAccessToken(browserRequest());
        const both = Promise.allSettled([holder, earlier]);
        await sleep(WAIT_MS * 0.9);

        await expect(second.getAccessToken(browserRequest())).resolves.toBe('access-2');
        expect((await both).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
        expect(identity.refreshCalls).toBe(1);
    });

    it('answers 503 within the wait when no answer ever comes, and keeps the session', async () => {
        identity.answerDelayMs = null;
        const service = replica();
        const startedAt = Date.now();

        await expect(service.getAccessToken(browserRequest())).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(Date.now() - startedAt).toBeLessThan(RENEWAL_TIMEOUT_MS);
        await sleep(RENEWAL_TIMEOUT_MS);

        expect(store.records.has(SESSION_ID)).toBe(true);
        expect(identity.refreshCalls).toBe(1);
    });

    it('finishes a renewal in flight before the process stops', async () => {
        identity.answerDelayMs = WAIT_MS * 3;
        const service = replica();
        await expect(service.getAccessToken(browserRequest())).rejects.toBeInstanceOf(ServiceUnavailableException);

        await service.beforeApplicationShutdown();

        expect(store.records.get(SESSION_ID)?.refreshToken).toBe('refresh-2');
    });

    it('does not put a spent token back when a renewal lands while identity says who the person is', async () => {
        const record = store.records.get(SESSION_ID)!;
        store.records.set(SESSION_ID, { ...record, accessTokenExpiresAt: Date.now() + 60_000 });
        const service = replica();
        identity.beforeMeAnswers = async () => {
            await service.refreshAfterRejection(browserRequest(), 'access-1');
        };

        await expect(service.me(browserRequest(), {} as Response)).resolves.toMatchObject({ firstName: 'Nino' });

        expect(store.records.get(SESSION_ID)).toMatchObject({
            refreshToken: 'refresh-2',
            principal: { firstName: 'Nino' },
        });
    });

    it('still ends every session when a stolen, spent refresh token is used', async () => {
        const service = replica();
        await expect(service.getAccessToken(browserRequest())).resolves.toBe('access-2');

        expect(identity.rotate('refresh-1')).toBeNull();

        expect(identity.live.size).toBe(0);
        await expect(service.refreshAfterRejection(browserRequest(), 'access-2')).rejects.toBeInstanceOf(
            UnauthenticatedException,
        );
        expect(store.records.has(SESSION_ID)).toBe(false);
    });
});
