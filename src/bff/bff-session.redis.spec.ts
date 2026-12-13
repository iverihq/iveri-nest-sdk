import type { AuthSession, AuthTokens, Principal } from '@iveri/contracts/identity';
import {
    Body,
    Controller,
    HttpCode,
    HttpStatus,
    type INestApplication,
    Module,
    Post,
    Req,
    Res,
    ValidationPipe,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { IsNotEmpty, IsString } from 'class-validator';
import type { Request, Response as ExpressResponse } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Public } from '../auth/public.decorator.js';
import { E2E_REDIS_IMAGE } from '../e2e/e2e.constant.js';
import { GlobalExceptionFilter } from '../exception/global-exception.filter.js';
import { RedisModule } from '../redis/redis.module.js';
import { RedisService } from '../redis/redis.service.js';

import { BffCsrfGuard } from './bff-csrf.guard.js';
import { BffIdentityClient, REJECTED } from './bff-identity.client.js';
import { BffRegistrationController } from './bff-registration.controller.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { BffSessionStore } from './bff-session-store.service.js';
import { BffSessionController } from './bff-session.controller.js';
import { BffSessionGuard } from './bff-session.guard.js';
import { BffSessionModule } from './bff-session.module.js';
import { BffSessionService } from './bff-session.service.js';
import { BFF_CSRF_HEADER } from './bff.constant.js';

/**
 * The module against a real Redis in Testcontainers, behind a real Nest HTTP app.
 *
 * What a fake cannot prove lives here: `SET … KEEPTTL XX` and `SET … PX NX` behave as the store
 * relies on, the compare-and-delete script frees only its holder's lock, two replicas on two
 * connections send one refresh between them, the cookie the browser receives carries every flag,
 * the CSRF guard sits in front of the routes, and a Redis that goes away is a 503.
 *
 * Identity is the one fake: the BFF talks to it over HTTP, and what is under test is the BFF.
 * It behaves as identity does where it matters — a refresh token works once.
 */

const ALLOWED_ORIGIN = 'http://localhost:5192';

const PRINCIPAL = {
    userId: '6b3c4a5e-0000-4000-8000-000000000001',
    email: 'member@iveri.local',
    tenantId: '6b3c4a5e-0000-4000-8000-0000000000aa',
    permissions: [],
} as unknown as Principal;

class FakeIdentity {
    loginCalls = 0;
    invitationCalls = 0;
    refreshCalls = 0;
    replays = 0;
    private generation = 0;
    private readonly live = new Set<string>();

    private issue(): AuthTokens {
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

    async register(): Promise<AuthSession> {
        return this.login();
    }

    async acceptInvitation(): Promise<AuthSession> {
        await Promise.resolve();
        this.invitationCalls += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async refresh(refreshToken: string): Promise<AuthTokens | typeof REJECTED> {
        this.refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));

        if (!this.live.delete(refreshToken)) {
            this.replays += 1;

            return REJECTED;
        }

        return this.issue();
    }

    async logout(refreshToken: string): Promise<void> {
        await Promise.resolve();
        this.live.delete(refreshToken);
    }

    async me(): Promise<Principal> {
        await Promise.resolve();

        return PRINCIPAL;
    }
}

class AcceptInvitationBodyDto {
    @IsString()
    @IsNotEmpty()
    invitationToken: string;

    @IsString()
    @IsNotEmpty()
    password: string;
}

/** A BFF's own account route, as hr-web-bff mounts one, calling the session service. */
@Controller('account')
class InvitationController {
    constructor(private readonly sessionService: BffSessionService) {}

    @Public()
    @Post('accept-invitation')
    @HttpCode(HttpStatus.OK)
    async accept(
        @Req() request: Request,
        @Res({ passthrough: true }) response: ExpressResponse,
        @Body() body: AcceptInvitationBodyDto,
    ): Promise<Principal> {
        return this.sessionService.acceptInvitation(request, response, body);
    }
}

const options = (redisUrl: string): BffSessionModuleOptions & { redisUrl: string } => ({
    redisUrl,
    namespace: 'test-web-bff',
    identityApiUrl: 'http://identity.invalid',
    identityTimeoutMs: 1_000,
    sessionTtlSeconds: 3_600,
    cookie: { name: 'test_web', secure: false },
    refresh: { lockTtlMs: 3_000, waitMs: 2_500 },
    allowedOrigins: [ALLOWED_ORIGIN],
});

/** One BFF replica: its own Nest app, its own Redis connection, the shared fake identity. */
const startReplica = async (redisUrl: string, identity: FakeIdentity): Promise<INestApplication> => {
    @Module({ controllers: [BffSessionController, BffRegistrationController, InvitationController] })
    class SessionRoutesModule {}

    const moduleRef = await Test.createTestingModule({
        imports: [
            RedisModule.forRootAsync({ useFactory: () => ({ url: redisUrl, commandTimeoutMs: 500 }) }),
            BffSessionModule.forRootAsync({ useFactory: () => options(redisUrl) }),
            SessionRoutesModule,
        ],
        providers: [
            { provide: APP_GUARD, useClass: BffCsrfGuard },
            { provide: APP_GUARD, useClass: BffSessionGuard },
            { provide: APP_FILTER, useValue: new GlobalExceptionFilter() },
        ],
    })
        .overrideProvider(BffIdentityClient)
        .useValue(identity)
        .compile();

    const app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');

    // The connection has no offline queue (by design), so a command sent before it is ready fails;
    // a real replica meets that as a 503 in its first instant, a test should not.
    const client = app.get(RedisService).getClient()!;
    if (client.status !== 'ready') {
        await new Promise((resolve) => client.once('ready', resolve));
    }

    return app;
};

const baseUrl = async (app: INestApplication): Promise<string> => app.getUrl();

const SIGN_IN = { tenantSlug: 'iveri-demo', email: 'member@iveri.local', password: 'correct horse' };

const post = (url: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
    fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

const browserHeaders = { origin: ALLOWED_ORIGIN, [BFF_CSRF_HEADER]: '1' };

describe('BffSessionModule against a real Redis', () => {
    let container: StartedRedisContainer;
    let identity: FakeIdentity;
    let first: INestApplication;
    let second: INestApplication;

    beforeAll(async () => {
        container = await new RedisContainer(E2E_REDIS_IMAGE).start();
    }, 120_000);

    beforeEach(async () => {
        await first?.close();
        await second?.close();
        identity = new FakeIdentity();
        first = await startReplica(container.getConnectionUrl(), identity);
        second = await startReplica(container.getConnectionUrl(), identity);
    });

    afterAll(async () => {
        await first?.close();
        await second?.close();
        await container?.stop();
    });

    const signIn = async (): Promise<string> => {
        const response = await post(`${await baseUrl(first)}/session/sign-in`, browserHeaders, SIGN_IN);
        expect(response.status).toBe(200);

        return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    };

    describe('the cookie', () => {
        it('is httpOnly, SameSite=Lax, Path=/, lasts the session, and carries no token', async () => {
            const response = await post(`${await baseUrl(first)}/session/sign-in`, browserHeaders, SIGN_IN);
            const setCookie = response.headers.get('set-cookie') ?? '';
            const body = await response.text();

            expect(setCookie).toMatch(/^test_web=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax$/);
            expect(body).not.toMatch(/access-|refresh-/);
            expect(JSON.parse(body)).toMatchObject({ email: 'member@iveri.local' });
        });

        it('lets me read the principal on another replica, without a token in the answer', async () => {
            const cookie = await signIn();
            const response = await fetch(`${await baseUrl(second)}/session/me`, { headers: { cookie } });

            expect(response.status).toBe(200);
            await expect(response.text()).resolves.not.toMatch(/access-|refresh-/);
        });

        it('is cleared on sign-out, and the session is gone everywhere', async () => {
            const cookie = await signIn();
            const signOut = await post(`${await baseUrl(second)}/session/sign-out`, { ...browserHeaders, cookie });

            expect(signOut.status).toBe(204);
            expect(signOut.headers.get('set-cookie')).toBe('test_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
            expect((await fetch(`${await baseUrl(first)}/session/me`, { headers: { cookie } })).status).toBe(401);
        });
    });

    describe('CSRF', () => {
        it('refuses a sign-in posted from another origin, before identity is asked', async () => {
            const response = await post(
                `${await baseUrl(first)}/session/sign-in`,
                { origin: 'https://evil.example.com', [BFF_CSRF_HEADER]: '1' },
                SIGN_IN,
            );

            expect(response.status).toBe(403);
            await expect(response.json()).resolves.toMatchObject({
                error: { details: { reason: 'origin-not-allowed' } },
            });
            expect(response.headers.get('set-cookie')).toBeNull();
        });

        it('refuses a cross-origin sign-out carrying the victim’s cookie', async () => {
            const cookie = await signIn();
            const response = await post(`${await baseUrl(first)}/session/sign-out`, {
                origin: 'https://evil.example.com',
                cookie,
            });

            expect(response.status).toBe(403);
            expect((await fetch(`${await baseUrl(first)}/session/me`, { headers: { cookie } })).status).toBe(200);
        });

        it('refuses the allowed origin without the custom header', async () => {
            const response = await post(`${await baseUrl(first)}/session/sign-in`, { origin: ALLOWED_ORIGIN }, SIGN_IN);

            expect(response.status).toBe(403);
        });

        it('accepts the allowed origin with the header', async () => {
            const response = await post(`${await baseUrl(first)}/session/sign-in`, browserHeaders, SIGN_IN);

            expect(response.status).toBe(200);
        });
    });

    describe('accepting an invitation', () => {
        const INVITATION = { invitationToken: 'invite-token', password: 'a new password' };

        it('signs the invitee in with the session identity issued, and never a second time', async () => {
            const response = await post(
                `${await baseUrl(first)}/account/accept-invitation`,
                browserHeaders,
                INVITATION,
            );
            const setCookie = response.headers.get('set-cookie') ?? '';
            const cookie = setCookie.split(';')[0] ?? '';

            expect(response.status).toBe(200);
            expect(setCookie).toMatch(/^test_web=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax$/);
            await expect(response.text()).resolves.not.toMatch(/access-|refresh-/);
            expect(identity.invitationCalls).toBe(1);
            expect(identity.loginCalls).toBe(0);
            expect((await fetch(`${await baseUrl(second)}/session/me`, { headers: { cookie } })).status).toBe(200);
        });

        it('ends the session the browser already had', async () => {
            const previous = await signIn();
            const response = await post(
                `${await baseUrl(first)}/account/accept-invitation`,
                {
                    ...browserHeaders,
                    cookie: previous,
                },
                INVITATION,
            );
            const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

            expect(cookie).not.toBe(previous);
            expect((await fetch(`${await baseUrl(second)}/session/me`, { headers: { cookie: previous } })).status).toBe(
                401,
            );
            expect((await fetch(`${await baseUrl(second)}/session/me`, { headers: { cookie } })).status).toBe(200);
        });

        it('is refused from another origin before identity is asked', async () => {
            const response = await post(
                `${await baseUrl(first)}/account/accept-invitation`,
                { origin: 'https://evil.example.com', [BFF_CSRF_HEADER]: '1' },
                INVITATION,
            );

            expect(response.status).toBe(403);
            expect(response.headers.get('set-cookie')).toBeNull();
            expect(identity.invitationCalls).toBe(0);
        });
    });

    describe('refresh', () => {
        it('sends one identity refresh when two replicas meet the same expired token at once', async () => {
            const cookie = await signIn();
            const store = first.get(BffSessionStore);
            const sessionId = cookie.split('=')[1] ?? '';
            const record = await store.read(sessionId);
            await store.replace(sessionId, { ...record!, accessTokenExpiresAt: Date.now() - 1 });

            const request = (): { headers: Record<string, string>; ip: string } => ({
                headers: { cookie },
                ip: '127.0.0.1',
            });
            const tokens = await Promise.all([
                first.get(BffSessionService).getAccessToken(request() as never),
                second.get(BffSessionService).getAccessToken(request() as never),
                first.get(BffSessionService).getAccessToken(request() as never),
                second.get(BffSessionService).getAccessToken(request() as never),
            ]);

            expect(identity.refreshCalls).toBe(1);
            expect(identity.replays).toBe(0);
            expect(new Set(tokens)).toEqual(new Set(['access-2']));
        });

        it('keeps the session’s remaining lifetime across a refresh, and cannot bring back a removed one', async () => {
            const cookie = await signIn();
            const store = first.get(BffSessionStore);
            const sessionId = cookie.split('=')[1] ?? '';
            const client = first.get(RedisService).getClient()!;
            await client.expire(store.keyOf(sessionId), 100);
            const record = await store.read(sessionId);

            await expect(store.replace(sessionId, record!)).resolves.toBe(true);
            await expect(store.remainingSeconds(sessionId)).resolves.toBeLessThanOrEqual(100);

            await store.remove(sessionId);
            await expect(store.replace(sessionId, record!)).resolves.toBe(false);
            await expect(store.read(sessionId)).resolves.toBeNull();
        });

        it('frees the refresh lock only for its holder, and the lock carries a TTL', async () => {
            const store = first.get(BffSessionStore);
            const sessionId = 'd'.repeat(43);
            const lock = await store.tryLockRefresh(sessionId);

            expect(lock).not.toBeNull();
            await expect(store.tryLockRefresh(sessionId)).resolves.toBeNull();

            const client = first.get(RedisService).getClient()!;
            const ttl = await client.pttl(lock!.key);
            expect(ttl).toBeGreaterThan(0);
            expect(ttl).toBeLessThanOrEqual(3_000);

            await store.releaseRefreshLock({ key: lock!.key, token: 'someone-else' });
            await expect(store.tryLockRefresh(sessionId)).resolves.toBeNull();

            await store.releaseRefreshLock(lock!);
            await expect(store.tryLockRefresh(sessionId)).resolves.not.toBeNull();
        });
    });

    describe('Redis unreachable', () => {
        it('answers 503 and never "signed in", then signs nobody in', async () => {
            const cookie = await signIn();
            await container.stop();

            const me = await fetch(`${await baseUrl(first)}/session/me`, { headers: { cookie } });
            expect(me.status).toBe(503);

            const signIn503 = await post(`${await baseUrl(second)}/session/sign-in`, browserHeaders, SIGN_IN);
            expect(signIn503.status).toBe(503);
            expect(signIn503.headers.get('set-cookie')).toBeNull();
        }, 30_000);
    });
});
