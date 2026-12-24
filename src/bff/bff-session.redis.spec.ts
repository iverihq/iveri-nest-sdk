import { ErrorCode } from '@iveri/contracts';
import type { AuthSession, AuthTokens, LoginResult, Principal } from '@iveri/contracts/identity';
import { TwoFactorMethod } from '@iveri/contracts/identity';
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
import type { BffRelayedAnswer, BffSignInAnswer } from './bff-pending-sign-in.interface.js';
import { BffRegistrationController } from './bff-registration.controller.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { BffSessionStore } from './bff-session-store.service.js';
import { BffSessionController } from './bff-session.controller.js';
import { BffSessionGuard } from './bff-session.guard.js';
import { BffSessionModule } from './bff-session.module.js';
import { BffSessionService } from './bff-session.service.js';
import { BFF_CSRF_HEADER } from './bff.constant.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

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
    refreshDelayMs = 100;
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

    /** Two-factor on for the person: sign-in answers a challenge whose code is 123456. */
    twoFactorOn = false;
    twoFactorCompletions = 0;
    relayedBearers: string[] = [];

    async login(): Promise<LoginResult> {
        await Promise.resolve();
        this.loginCalls += 1;

        if (this.twoFactorOn) {
            return {
                twoFactor: {
                    challengeId: 'challenge-secret',
                    methods: [TwoFactorMethod.TOTP, TwoFactorMethod.RECOVERY_CODE],
                    expiresAt: new Date(Date.now() + 300_000).toISOString(),
                },
            };
        }

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async completeTwoFactor(body: { challengeId: string; code: string }): Promise<AuthSession> {
        await Promise.resolve();

        if (body.challengeId !== 'challenge-secret' || body.code !== '123456') {
            throw new UpstreamRefusalException(401, ErrorCode.UNAUTHENTICATED, 'The code is not right', {
                reason: 'two-factor-code-incorrect',
            });
        }

        this.twoFactorCompletions += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async sendTwoFactorEmailCode(): Promise<void> {
        await Promise.resolve();
    }

    async relayTwoFactor(_method: string, _subPath: string, bearer: string): Promise<BffRelayedAnswer> {
        await Promise.resolve();
        this.relayedBearers.push(bearer);

        return { status: 200, body: { totp: true, email: false, recoveryCodesLeft: 10 } };
    }

    async register(): Promise<LoginResult> {
        return this.login();
    }

    async acceptInvitation(): Promise<LoginResult> {
        await Promise.resolve();
        this.invitationCalls += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async refresh(refreshToken: string): Promise<AuthTokens | typeof REJECTED> {
        this.refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, this.refreshDelayMs));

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
    ): Promise<BffSignInAnswer> {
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

    describe('two-factor sign-in', () => {
        const STEP = { method: TwoFactorMethod.TOTP, code: '123456' };

        /** The password step, answering the pre-session cookie as `name=value`. */
        const firstStep = async (): Promise<{ response: Response; pending: string }> => {
            identity.twoFactorOn = true;
            const response = await post(`${await baseUrl(first)}/session/sign-in`, browserHeaders, SIGN_IN);

            return { response, pending: (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '' };
        };

        it('answers the methods, sets only a Strict pre-session cookie, and creates no session', async () => {
            const { response, pending } = await firstStep();
            const body = await response.text();

            expect(response.status).toBe(200);
            expect(JSON.parse(body)).toEqual({
                twoFactor: {
                    methods: [TwoFactorMethod.TOTP, TwoFactorMethod.RECOVERY_CODE],
                    expiresAt: expect.any(String),
                },
            });
            expect(body).not.toContain('challenge-secret');
            expect(response.headers.get('set-cookie')).toMatch(
                /^test_web_2fa=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=(29\d|300); HttpOnly; SameSite=Strict$/,
            );
            expect(response.headers.get('cache-control')).toBe('no-store');
            // The pre-session cookie is not a session, on any replica.
            expect((await fetch(`${await baseUrl(second)}/session/me`, { headers: { cookie: pending } })).status).toBe(
                401,
            );
        });

        it('keeps the challenge in Redis only as long as identity’s, under a hashed key', async () => {
            const { pending } = await firstStep();
            const store = first.get(BffSessionStore);
            const key = store.keyOfPending(pending.split('=')[1] ?? '');
            const client = first.get(RedisService).getClient()!;

            expect(key).not.toContain(pending.split('=')[1]);
            expect(await client.ttl(key)).toBeGreaterThan(290);
            expect(await client.ttl(key)).toBeLessThanOrEqual(300);
        });

        it('turns the right code into a session on another replica, exactly as a sign-in does', async () => {
            const { pending } = await firstStep();
            const response = await post(
                `${await baseUrl(second)}/session/sign-in/two-factor`,
                { ...browserHeaders, cookie: pending },
                STEP,
            );
            const setCookies = response.headers.getSetCookie();
            const cookie = (setCookies.find((value) => value.startsWith('test_web=')) ?? '').split(';')[0] ?? '';

            expect(response.status).toBe(200);
            await expect(response.text()).resolves.not.toMatch(/access-|refresh-|challenge-secret/);
            expect(setCookies).toContain('test_web_2fa=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict');
            expect(setCookies.find((value) => value.startsWith('test_web='))).toMatch(
                /^test_web=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax$/,
            );
            expect((await fetch(`${await baseUrl(first)}/session/me`, { headers: { cookie } })).status).toBe(200);
        });

        it('passes a wrong code’s reason through, creates nothing, and lets the person try again', async () => {
            const { pending } = await firstStep();
            const wrong = await post(
                `${await baseUrl(first)}/session/sign-in/two-factor`,
                { ...browserHeaders, cookie: pending },
                { method: TwoFactorMethod.TOTP, code: '000000' },
            );

            expect(wrong.status).toBe(401);
            await expect(wrong.json()).resolves.toMatchObject({
                error: { details: { reason: 'two-factor-code-incorrect' } },
            });
            expect(wrong.headers.get('set-cookie')).toBeNull();

            const right = await post(
                `${await baseUrl(first)}/session/sign-in/two-factor`,
                { ...browserHeaders, cookie: pending },
                STEP,
            );
            expect(right.status).toBe(200);
        });

        it('is single use: the pre-session cookie cannot complete a second time', async () => {
            const { pending } = await firstStep();
            const url = `${await baseUrl(first)}/session/sign-in/two-factor`;

            expect((await post(url, { ...browserHeaders, cookie: pending }, STEP)).status).toBe(200);
            const again = await post(url, { ...browserHeaders, cookie: pending }, STEP);

            expect(again.status).toBe(401);
            await expect(again.json()).resolves.toMatchObject({
                error: { details: { reason: 'two-factor-challenge-expired' } },
            });
        });

        it('starts one session from two concurrent completions on two replicas', async () => {
            const { pending } = await firstStep();
            const answers = await Promise.all(
                [first, second].map(async (app) =>
                    post(
                        `${await baseUrl(app)}/session/sign-in/two-factor`,
                        { ...browserHeaders, cookie: pending },
                        STEP,
                    ),
                ),
            );

            expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401]);
        });

        it('forgets the challenge when its pre-session expires in Redis', async () => {
            const { pending } = await firstStep();
            const store = first.get(BffSessionStore);
            const client = first.get(RedisService).getClient()!;
            await client.pexpire(store.keyOfPending(pending.split('=')[1] ?? ''), 50);
            await new Promise((resolve) => setTimeout(resolve, 150));

            const response = await post(
                `${await baseUrl(first)}/session/sign-in/two-factor`,
                { ...browserHeaders, cookie: pending },
                STEP,
            );

            expect(response.status).toBe(401);
            await expect(response.json()).resolves.toMatchObject({
                error: { details: { reason: 'two-factor-challenge-expired' } },
            });
            expect(identity.twoFactorCompletions).toBe(0);
        });

        it('refuses the second step and the email code from another origin, and without the header', async () => {
            const { pending } = await firstStep();

            for (const path of ['/session/sign-in/two-factor', '/session/sign-in/two-factor/email-code']) {
                const foreign = await post(
                    `${await baseUrl(first)}${path}`,
                    { origin: 'https://evil.example.com', [BFF_CSRF_HEADER]: '1', cookie: pending },
                    STEP,
                );
                const headerless = await post(
                    `${await baseUrl(first)}${path}`,
                    { origin: ALLOWED_ORIGIN, cookie: pending },
                    STEP,
                );

                expect(foreign.status).toBe(403);
                expect(headerless.status).toBe(403);
            }

            expect(identity.twoFactorCompletions).toBe(0);
        });

        it('relays the email code request with 204', async () => {
            const { pending } = await firstStep();
            const response = await post(`${await baseUrl(first)}/session/sign-in/two-factor/email-code`, {
                ...browserHeaders,
                cookie: pending,
            });

            expect(response.status).toBe(204);
        });
    });

    describe('two-factor settings', () => {
        it('relays with the session’s token, never cached', async () => {
            const cookie = await signIn();
            const response = await fetch(`${await baseUrl(first)}/session/two-factor`, { headers: { cookie } });

            expect(response.status).toBe(200);
            expect(response.headers.get('cache-control')).toBe('no-store');
            await expect(response.json()).resolves.toEqual({ totp: true, email: false, recoveryCodesLeft: 10 });
            expect(identity.relayedBearers).toEqual(['access-1']);
        });

        it('needs a session', async () => {
            expect((await fetch(`${await baseUrl(first)}/session/two-factor`)).status).toBe(401);
        });

        it('refuses a change from another origin carrying the victim’s cookie', async () => {
            const cookie = await signIn();
            const response = await fetch(`${await baseUrl(first)}/session/two-factor/totp`, {
                method: 'DELETE',
                headers: { 'content-type': 'application/json', origin: 'https://evil.example.com', cookie },
                body: JSON.stringify({ password: 'p', code: '123456' }),
            });

            expect(response.status).toBe(403);
            expect(identity.relayedBearers).toEqual([]);
        });

        it('relays a change with its body from the page', async () => {
            const cookie = await signIn();
            const response = await fetch(`${await baseUrl(first)}/session/two-factor/totp`, {
                method: 'DELETE',
                headers: { 'content-type': 'application/json', ...browserHeaders, cookie },
                body: JSON.stringify({ password: 'p', code: '123456' }),
            });

            expect(response.status).toBe(200);
            expect(identity.relayedBearers).toEqual(['access-1']);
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

        it('keeps one refresh across two replicas when identity is slower than the configured lock', async () => {
            const cookie = await signIn();
            const store = first.get(BffSessionStore);
            const sessionId = cookie.split('=')[1] ?? '';
            const record = await store.read(sessionId);
            await store.replace(sessionId, { ...record!, accessTokenExpiresAt: Date.now() - 1 });
            // Past the 2.5 s a browser waits and the 3 s lock the options name.
            identity.refreshDelayMs = 4_000;

            const me = async (app: INestApplication): Promise<number> =>
                (await fetch(`${await baseUrl(app)}/session/me`, { headers: { cookie } })).status;

            await expect(Promise.all([me(first), me(second)])).resolves.toEqual([503, 503]);
            await expect(Promise.all([me(first), me(second)])).resolves.toEqual([200, 200]);

            expect(identity.refreshCalls).toBe(1);
            expect(identity.replays).toBe(0);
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
            // Past the 30 s identity is given, not the 3 s this BFF configured.
            expect(ttl).toBeGreaterThan(30_000);
            expect(ttl).toBeLessThanOrEqual(35_000);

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
