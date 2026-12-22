import type { AuthSession, AuthTokens, Principal } from '@iveri/contracts/identity';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';

import { CorrelationIdService } from '../context/correlation-id.service.js';
import { ExternalServiceException } from '../exception/external-service.exception.js';
import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';
import { UnauthenticatedException } from '../exception/unauthenticated.exception.js';

import type { BffIdentityClient } from './bff-identity.client.js';
import { REJECTED } from './bff-identity.client.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import type { BffSessionRecord } from './bff-session-record.interface.js';
import type { BffRefreshLock, BffSessionStore } from './bff-session-store.service.js';
import { BffSessionService } from './bff-session.service.js';

const OPTIONS: BffSessionModuleOptions = {
    namespace: 'gym-web-bff',
    identityApiUrl: 'http://identity',
    identityTimeoutMs: 1_000,
    sessionTtlSeconds: 3600,
    cookie: { name: 'gym_web', secure: true },
    refresh: { lockTtlMs: 2_000, waitMs: 1_500 },
    allowedOrigins: ['https://gym.example.com'],
};

const PRINCIPAL = { userId: 'u-1', tenantId: 't-1', permissions: [] } as unknown as Principal;

/** The store's contract, in memory, shared by every "replica" built over it. */
class MemoryStore {
    readonly records = new Map<string, string>();
    readonly locks = new Map<string, string>();

    async read(id: string): Promise<BffSessionRecord | null> {
        await Promise.resolve();
        const raw = this.records.get(id);

        return raw ? (JSON.parse(raw) as BffSessionRecord) : null;
    }

    async create(id: string, record: BffSessionRecord): Promise<void> {
        await Promise.resolve();
        this.records.set(id, JSON.stringify(record));
    }

    async replace(id: string, record: BffSessionRecord): Promise<boolean> {
        await Promise.resolve();
        if (!this.records.has(id)) return false;
        this.records.set(id, JSON.stringify(record));

        return true;
    }

    async remove(id: string): Promise<void> {
        await Promise.resolve();
        this.records.delete(id);
    }

    async tryLockRefresh(id: string): Promise<BffRefreshLock | null> {
        await Promise.resolve();
        if (this.locks.has(id)) return null;
        const lock = { key: id, token: Math.random().toString() };
        this.locks.set(id, lock.token);

        return lock;
    }

    async releaseRefreshLock(lock: BffRefreshLock): Promise<void> {
        await Promise.resolve();
        if (this.locks.get(lock.key) === lock.token) this.locks.delete(lock.key);
    }
}

/** Identity as the BFF sees it: rotates on refresh, and treats a spent refresh token as a replay. */
class FakeIdentity {
    loginCalls = 0;
    invitationCalls = 0;
    refreshCalls = 0;
    replays = 0;
    private generation = 0;
    private live = new Set<string>();

    issue(): AuthTokens {
        this.generation += 1;
        const tokens = {
            accessToken: `access-${this.generation}`,
            refreshToken: `refresh-${this.generation}`,
            expiresInSeconds: 900,
        };
        this.live.add(tokens.refreshToken);

        return tokens;
    }

    async login(): Promise<AuthSession> {
        await Promise.resolve();
        this.loginCalls += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    /** Identity answers an accepted invitation with a session of its own, as a login would. */
    async acceptInvitation(): Promise<AuthSession> {
        await Promise.resolve();
        this.invitationCalls += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async refresh(refreshToken: string): Promise<AuthTokens | typeof REJECTED> {
        this.refreshCalls += 1;
        // Slow enough that concurrent callers overlap.
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (!this.live.delete(refreshToken)) {
            this.replays += 1;

            return REJECTED;
        }

        return this.issue();
    }

    /** What `logout` does next: revoke, or fail as an identity that cannot be reached does. */
    logoutFails: Error | null = null;

    async logout(refreshToken: string): Promise<void> {
        await Promise.resolve();
        if (this.logoutFails) throw this.logoutFails;
        this.live.delete(refreshToken);
    }

    /** What `me` does next: answer, or fail as an identity that cannot be reached does. */
    meFails: Error | null = null;

    async me(): Promise<Principal> {
        await Promise.resolve();
        if (this.meFails) throw this.meFails;

        return { ...PRINCIPAL, firstName: 'Nino' };
    }
}

const replica = (store: MemoryStore, identity: FakeIdentity): BffSessionService =>
    new BffSessionService(
        OPTIONS,
        store as unknown as BffSessionStore,
        identity as unknown as BffIdentityClient,
        new CorrelationIdService(),
    );

const fakeResponse = (): Response & { cookies: string[] } => {
    const cookies: string[] = [];

    return { cookies, append: (_name: string, value: string) => cookies.push(value) } as unknown as Response & {
        cookies: string[];
    };
};

/** A fresh request object per call, as Express gives one, carrying the cookie. */
const requestWith = (cookie?: string): Request =>
    ({
        headers: { ...(cookie ? { cookie } : {}), 'user-agent': 'vitest' },
        ip: '::ffff:10.1.2.3',
    }) as unknown as Request;

const cookieFrom = (response: { cookies: string[] }): string => {
    const value = response.cookies.at(-1) ?? '';

    return value.split(';')[0] ?? '';
};

describe('BffSessionService', () => {
    let store: MemoryStore;
    let identity: FakeIdentity;

    beforeEach(() => {
        store = new MemoryStore();
        identity = new FakeIdentity();
    });

    const signIn = async (): Promise<string> => {
        const response = fakeResponse();
        await replica(store, identity).signIn(requestWith(), response, {
            tenantSlug: 'iveri-demo',
            email: 'member@iveri.local',
            password: 'x',
        });

        return cookieFrom(response);
    };

    const expireAccessToken = (): void => {
        for (const [id, raw] of store.records) {
            store.records.set(
                id,
                JSON.stringify({ ...(JSON.parse(raw) as object), accessTokenExpiresAt: Date.now() - 1 }),
            );
        }
    };

    it('answers the principal on sign-in and keeps every token off the response', async () => {
        const response = fakeResponse();
        const principal = await replica(store, identity).signIn(requestWith(), response, {
            tenantSlug: 'iveri-demo',
            email: 'member@iveri.local',
            password: 'x',
        });

        expect(principal).toBe(PRINCIPAL);
        expect(JSON.stringify(principal)).not.toMatch(/access-|refresh-/);
        expect(response.cookies).toHaveLength(1);
        expect(response.cookies[0]).toMatch(
            /^gym_web=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure$/,
        );
    });

    it('ends a session the browser already had when somebody signs in', async () => {
        const first = await signIn();
        const response = fakeResponse();

        await replica(store, identity).signIn(requestWith(first), response, {
            tenantSlug: 'iveri-demo',
            email: 'other@iveri.local',
            password: 'x',
        });

        expect(store.records.size).toBe(1);
        expect(cookieFrom(response)).not.toBe(first);
    });

    it('returns the stored access token while it is fresh, without asking identity', async () => {
        const cookie = await signIn();

        await expect(replica(store, identity).getAccessToken(requestWith(cookie))).resolves.toBe('access-1');
        expect(identity.refreshCalls).toBe(0);
    });

    it('sends one refresh for many concurrent requests in one process', async () => {
        const cookie = await signIn();
        expireAccessToken();
        const service = replica(store, identity);

        const tokens = await Promise.all(Array.from({ length: 5 }, () => service.getAccessToken(requestWith(cookie))));

        expect(identity.refreshCalls).toBe(1);
        expect(identity.replays).toBe(0);
        expect(new Set(tokens)).toEqual(new Set(['access-2']));
    });

    it('sends one refresh when two replicas see the same expired token at once', async () => {
        const cookie = await signIn();
        expireAccessToken();

        const tokens = await Promise.all([
            replica(store, identity).getAccessToken(requestWith(cookie)),
            replica(store, identity).getAccessToken(requestWith(cookie)),
        ]);

        expect(identity.refreshCalls).toBe(1);
        expect(identity.replays).toBe(0);
        expect(tokens).toEqual(['access-2', 'access-2']);
    });

    it('after an upstream 401 refreshes only if the refused token is still the stored one', async () => {
        const cookie = await signIn();
        const service = replica(store, identity);

        await expect(service.refreshAfterRejection(requestWith(cookie), 'access-1')).resolves.toBe('access-2');
        // A second request refused with the old token gets the new one, and identity is not asked again.
        await expect(service.refreshAfterRejection(requestWith(cookie), 'access-1')).resolves.toBe('access-2');
        expect(identity.refreshCalls).toBe(1);
    });

    it('ends the session when identity refuses the refresh token', async () => {
        const cookie = await signIn();
        expireAccessToken();
        identity.logout('refresh-1').catch(() => undefined);
        await Promise.resolve();

        await expect(replica(store, identity).getAccessToken(requestWith(cookie))).rejects.toBeInstanceOf(
            UnauthenticatedException,
        );
        expect(store.records.size).toBe(0);
    });

    it('answers 401 with no cookie, and with a cookie naming no session', async () => {
        const service = replica(store, identity);

        await expect(service.getAccessToken(requestWith())).rejects.toBeInstanceOf(UnauthenticatedException);
        await expect(service.getAccessToken(requestWith(`gym_web=${'c'.repeat(43)}`))).rejects.toBeInstanceOf(
            UnauthenticatedException,
        );
    });

    it('builds upstream headers with the bearer, the correlation id and the real client address', async () => {
        const cookie = await signIn();
        const correlation = new CorrelationIdService();

        const headers = await correlation.runWith({ correlationId: 'corr-1' }, () =>
            replica(store, identity).upstreamHeaders(requestWith(cookie)),
        );

        expect(headers).toEqual({
            authorization: 'Bearer access-1',
            'x-correlation-id': 'corr-1',
            'x-forwarded-for': '10.1.2.3',
            'user-agent': 'vitest',
        });
    });

    it('passes the browser’s Accept-Language on to the services behind it', async () => {
        const cookie = await signIn();
        const request = requestWith(cookie);
        request.headers['accept-language'] = 'ka-GE,ka;q=0.9';

        const headers = await replica(store, identity).upstreamHeaders(request);

        expect(headers).toMatchObject({ 'accept-language': 'ka-GE,ka;q=0.9' });
    });

    it('drops an Accept-Language too long to be a browser’s, and an empty one', () => {
        const service = replica(store, identity);
        const long = requestWith();
        long.headers['accept-language'] = 'ka,'.repeat(100);
        const empty = requestWith();
        empty.headers['accept-language'] = '  ';

        expect(service.forwardedClient(long).acceptLanguage).toBeNull();
        expect(service.forwardedClient(empty).acceptLanguage).toBeNull();
    });

    it('reads me live and never returns a token', async () => {
        const cookie = await signIn();
        const principal = await replica(store, identity).me(requestWith(cookie), fakeResponse());

        expect(principal).toMatchObject({ firstName: 'Nino' });
        expect(JSON.stringify(principal)).not.toMatch(/access-|refresh-/);
    });

    it('answers the kept principal when identity cannot be reached and the token is fresh', async () => {
        const cookie = await signIn();
        identity.meFails = new ServiceUnavailableException('Sign-in is unavailable right now', { reason: 'identity' });
        const response = fakeResponse();

        const principal = await replica(store, identity).me(requestWith(cookie), response);

        expect(principal).toEqual(PRINCIPAL);
        expect(response.cookies).toEqual([]);
        expect(store.records.size).toBe(1);
    });

    it('answers the kept principal when identity fails with a 5xx', async () => {
        const cookie = await signIn();
        identity.meFails = new ExternalServiceException('Sign-in failed upstream', { reason: 'identity' });

        await expect(replica(store, identity).me(requestWith(cookie), fakeResponse())).resolves.toEqual(PRINCIPAL);
    });

    it('is a 503, never a 401, when the token needs a refresh identity cannot give', async () => {
        const cookie = await signIn();
        expireAccessToken();
        identity.refresh = async (): Promise<AuthTokens | typeof REJECTED> => {
            await Promise.resolve();
            throw new ServiceUnavailableException('Sign-in is unavailable right now', { reason: 'identity' });
        };
        const response = fakeResponse();

        await expect(replica(store, identity).me(requestWith(cookie), response)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
        expect(response.cookies).toEqual([]);
        expect(store.records.size).toBe(1);
    });

    it('lets a refusal from identity through rather than reading it as an outage', async () => {
        const cookie = await signIn();
        identity.meFails = new UnauthenticatedException('nope');

        await expect(replica(store, identity).me(requestWith(cookie), fakeResponse())).rejects.toBeInstanceOf(
            UnauthenticatedException,
        );
    });

    it('signs out: revokes at identity, deletes the record, clears the cookie', async () => {
        const cookie = await signIn();
        const response = fakeResponse();

        await replica(store, identity).signOut(requestWith(cookie), response);

        expect(store.records.size).toBe(0);
        expect(response.cookies).toEqual(['gym_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure']);
        await expect(identity.refresh('refresh-1')).resolves.toBe(REJECTED);
    });

    /** What a web app relies on when it says "signed out": an answer means this browser's session is gone. */
    describe('signing out while something is down', () => {
        it('ends the browser’s session although identity cannot be reached', async () => {
            const cookie = await signIn();
            const response = fakeResponse();
            identity.logoutFails = new ServiceUnavailableException('Sign-in is unavailable right now');

            await expect(replica(store, identity).signOut(requestWith(cookie), response)).resolves.toBeUndefined();

            expect(store.records.size).toBe(0);
            expect(response.cookies).toEqual(['gym_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure']);
        });

        it('succeeds when the session is already gone', async () => {
            const cookie = await signIn();
            await replica(store, identity).signOut(requestWith(cookie), fakeResponse());

            await expect(
                replica(store, identity).signOut(requestWith(cookie), fakeResponse()),
            ).resolves.toBeUndefined();
            await expect(replica(store, identity).signOut(requestWith(), fakeResponse())).resolves.toBeUndefined();
        });

        it('fails when the session store is down, with the cookie cleared so a second try succeeds', async () => {
            const cookie = await signIn();
            const response = fakeResponse();
            store.read = () => Promise.reject(new ServiceUnavailableException('Sessions are unavailable right now'));

            await expect(replica(store, identity).signOut(requestWith(cookie), response)).rejects.toBeInstanceOf(
                ServiceUnavailableException,
            );
            expect(response.cookies).toEqual(['gym_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure']);

            // The browser dropped the cookie with that answer, so its next request carries none.
            await expect(replica(store, identity).signOut(requestWith(), fakeResponse())).resolves.toBeUndefined();
        });
    });

    describe('adopting a session identity issued', () => {
        const INVITATION = { invitationToken: 'invite-token', password: 'a new password' };

        it('accepts an invitation with one identity session and no second sign-in', async () => {
            const response = fakeResponse();
            const principal = await replica(store, identity).acceptInvitation(requestWith(), response, INVITATION);

            expect(principal).toBe(PRINCIPAL);
            expect(JSON.stringify(principal)).not.toMatch(/access-|refresh-/);
            expect(identity.invitationCalls).toBe(1);
            expect(identity.loginCalls).toBe(0);
            expect(response.cookies[0]).toMatch(
                /^gym_web=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure$/,
            );
            const [record] = [...store.records.values()].map((raw) => JSON.parse(raw) as BffSessionRecord);
            expect(record).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' });
        });

        it('keeps the adopted session working: its refresh token is the one identity issued', async () => {
            const response = fakeResponse();
            await replica(store, identity).acceptInvitation(requestWith(), response, INVITATION);
            expireAccessToken();

            await expect(replica(store, identity).getAccessToken(requestWith(cookieFrom(response)))).resolves.toBe(
                'access-2',
            );
            expect(identity.replays).toBe(0);
        });

        it('ends a session the browser already had and mints a new id', async () => {
            const previous = await signIn();
            const response = fakeResponse();

            await replica(store, identity).acceptInvitation(requestWith(previous), response, INVITATION);

            expect(store.records.size).toBe(1);
            expect(cookieFrom(response)).not.toBe(previous);
            await expect(replica(store, identity).getAccessToken(requestWith(previous))).rejects.toBeInstanceOf(
                UnauthenticatedException,
            );
        });

        it('adopts a session from another identity route under the same rules', async () => {
            const response = fakeResponse();
            const principal = await replica(store, identity).adoptIdentitySession(requestWith(), response, {
                principal: PRINCIPAL,
                tokens: { accessToken: 'access-x', refreshToken: 'refresh-x', expiresInSeconds: 900 },
            });

            expect(principal).toBe(PRINCIPAL);
            await expect(replica(store, identity).getAccessToken(requestWith(cookieFrom(response)))).resolves.toBe(
                'access-x',
            );
        });

        it('refuses something that is not a session, and starts nothing', async () => {
            const response = fakeResponse();
            const broken = {
                principal: PRINCIPAL,
                tokens: { accessToken: 'access-x', refreshToken: '', expiresInSeconds: 900 },
            };

            await expect(
                replica(store, identity).adoptIdentitySession(requestWith(), response, broken),
            ).rejects.toBeInstanceOf(ExternalServiceException);
            expect(store.records.size).toBe(0);
            expect(response.cookies).toHaveLength(0);
        });
    });
});
