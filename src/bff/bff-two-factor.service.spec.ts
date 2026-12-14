import { ErrorCode } from '@iveri/contracts';
import type { AuthSession, AuthTokens, LoginResult, Principal } from '@iveri/contracts/identity';
import { TwoFactorMethod } from '@iveri/contracts/identity';
import type { Method } from 'axios';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';

import { CorrelationIdService } from '../context/correlation-id.service.js';
import { UnauthenticatedException } from '../exception/unauthenticated.exception.js';

import type { BffIdentityClient } from './bff-identity.client.js';
import { ENROLLMENT_REQUIRED, REJECTED } from './bff-identity.client.js';
import type { BffPendingSignInRecord, BffRelayedAnswer } from './bff-pending-sign-in.interface.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import type { BffSessionRecord } from './bff-session-record.interface.js';
import type { BffSessionStore } from './bff-session-store.service.js';
import { BffSessionService } from './bff-session.service.js';
import { BffTwoFactorService } from './bff-two-factor.service.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

const OPTIONS: BffSessionModuleOptions = {
    namespace: 'hr-web-bff',
    identityApiUrl: 'http://identity',
    identityTimeoutMs: 1_000,
    sessionTtlSeconds: 3600,
    cookie: { name: 'hr_web', secure: true },
    refresh: { lockTtlMs: 2_000, waitMs: 1_500 },
    allowedOrigins: ['https://hr.example.com'],
};

const PRINCIPAL = { userId: 'u-1', tenantId: 't-1', permissions: [] } as unknown as Principal;
const LOGIN = { tenantSlug: 'iveri-demo', email: 'demo@iveri.local', password: 'x' };

class MemoryStore {
    readonly records = new Map<string, string>();
    readonly pending = new Map<string, { record: string; ttlSeconds: number }>();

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

    async tryLockRefresh(id: string): Promise<{ key: string; token: string }> {
        await Promise.resolve();

        return { key: id, token: 'held' };
    }

    async releaseRefreshLock(): Promise<void> {
        await Promise.resolve();
    }

    async createPending(id: string, record: BffPendingSignInRecord, ttlSeconds: number): Promise<void> {
        await Promise.resolve();
        this.pending.set(id, { record: JSON.stringify(record), ttlSeconds });
    }

    async readPending(id: string): Promise<BffPendingSignInRecord | null> {
        await Promise.resolve();
        const entry = this.pending.get(id);

        return entry ? (JSON.parse(entry.record) as BffPendingSignInRecord) : null;
    }

    async removePending(id: string): Promise<boolean> {
        await Promise.resolve();

        return this.pending.delete(id);
    }
}

const refusal = (status: number, reason: string): UpstreamRefusalException =>
    new UpstreamRefusalException(status, ErrorCode.UNAUTHENTICATED, 'refused', { reason });

/** Identity with two-factor on for the person: sign-in answers a challenge, the code is 123456. */
class FakeIdentity {
    signInAnswer: 'challenge' | 'enrollment' | 'session' = 'challenge';
    completions = 0;
    revoked: string[] = [];
    relays: { method: Method; subPath: string; bearer: string; body: unknown }[] = [];
    /** What the next two-factor step refuses with, if anything. */
    nextRefusal: UpstreamRefusalException | null = null;
    /** Settings calls with these bearers answer 401. */
    rejectedBearers = new Set<string>();
    private generation = 0;

    issue(): AuthTokens {
        this.generation += 1;

        return {
            accessToken: `access-${this.generation}`,
            refreshToken: `refresh-${this.generation}`,
            expiresInSeconds: 900,
        };
    }

    private answer(): LoginResult {
        const expiresAt = new Date(Date.now() + 300_000).toISOString();

        if (this.signInAnswer === 'challenge') {
            return {
                twoFactor: {
                    challengeId: 'challenge-secret',
                    methods: [TwoFactorMethod.TOTP, TwoFactorMethod.EMAIL],
                    expiresAt,
                },
            };
        }

        if (this.signInAnswer === 'enrollment') {
            return { twoFactorEnrollment: { enrollmentToken: 'enrolment-secret', expiresAt } };
        }

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async login(): Promise<LoginResult> {
        await Promise.resolve();

        return this.answer();
    }

    async acceptInvitation(): Promise<LoginResult> {
        return this.login();
    }

    async completeTwoFactor(body: { challengeId: string; code: string }): Promise<AuthSession> {
        await Promise.resolve();
        if (this.nextRefusal) throw this.nextRefusal;
        if (body.challengeId !== 'challenge-secret') throw refusal(401, 'two-factor-challenge-expired');
        if (body.code !== '123456') throw refusal(401, 'two-factor-code-incorrect');
        this.completions += 1;

        return { principal: PRINCIPAL, tokens: this.issue() };
    }

    async sendTwoFactorEmailCode(): Promise<void> {
        await Promise.resolve();
        if (this.nextRefusal) throw this.nextRefusal;
    }

    async relayTwoFactor(
        method: Method,
        subPath: string,
        bearer: string,
        _client: unknown,
        body?: unknown,
    ): Promise<BffRelayedAnswer | typeof REJECTED> {
        await Promise.resolve();
        this.relays.push({ method, subPath, bearer, body });
        if (this.rejectedBearers.has(bearer)) return REJECTED;
        if (subPath === '/email' && bearer === 'enrolment-secret') {
            return { status: 200, body: { recoveryCodes: ['cccc-dddd'], session: null } };
        }
        if (subPath === '/totp/confirm' && bearer === 'enrolment-secret') {
            return {
                status: 200,
                body: { recoveryCodes: ['aaaa-bbbb'], session: { principal: PRINCIPAL, tokens: this.issue() } },
            };
        }

        return { status: 200, body: { totp: false, email: false } };
    }

    /** The workspace now requires two-factor of a session begun with a password alone. */
    refreshNeedsEnrollment = false;

    async refresh(): Promise<AuthTokens | typeof ENROLLMENT_REQUIRED> {
        await Promise.resolve();
        if (this.refreshNeedsEnrollment) return ENROLLMENT_REQUIRED;

        return this.issue();
    }

    async logout(refreshToken: string): Promise<void> {
        await Promise.resolve();
        this.revoked.push(refreshToken);
    }
}

const fakeResponse = (): Response & { cookies: string[] } => {
    const cookies: string[] = [];

    return { cookies, append: (_name: string, value: string) => cookies.push(value) } as unknown as Response & {
        cookies: string[];
    };
};

const requestWith = (cookie?: string): Request =>
    ({ headers: { ...(cookie ? { cookie } : {}), 'user-agent': 'vitest' }, ip: '10.1.2.3' }) as unknown as Request;

/** The last value the response set for a cookie, as `name=value`. */
const cookieNamed = (response: { cookies: string[] }, name: string): string =>
    (response.cookies.filter((value) => value.startsWith(`${name}=`)).at(-1) ?? '').split(';')[0] ?? '';

describe('BffTwoFactorService', () => {
    let store: MemoryStore;
    let identity: FakeIdentity;
    let sessions: BffSessionService;
    let twoFactor: BffTwoFactorService;

    beforeEach(() => {
        store = new MemoryStore();
        identity = new FakeIdentity();
        sessions = new BffSessionService(
            OPTIONS,
            store as unknown as BffSessionStore,
            identity as unknown as BffIdentityClient,
            new CorrelationIdService(),
        );
        twoFactor = new BffTwoFactorService(sessions, identity as unknown as BffIdentityClient);
    });

    /** Signs in with the password and answers the pre-session cookie. */
    const firstStep = async (
        cookie?: string,
    ): Promise<{ answer: unknown; pending: string; response: Response & { cookies: string[] } }> => {
        const response = fakeResponse();
        const answer = await sessions.signIn(requestWith(cookie), response, LOGIN);

        return { answer, pending: cookieNamed(response, 'hr_web_2fa'), response };
    };

    describe('a sign-in identity challenges', () => {
        it('creates no session and keeps the challenge id off the page', async () => {
            const { answer, pending, response } = await firstStep();

            expect(answer).toEqual({
                twoFactor: { methods: [TwoFactorMethod.TOTP, TwoFactorMethod.EMAIL], expiresAt: expect.any(String) },
            });
            expect(JSON.stringify(answer)).not.toContain('challenge-secret');
            expect(store.records.size).toBe(0);
            expect(cookieNamed(response, 'hr_web')).toBe('');
            expect(pending).toMatch(/^hr_web_2fa=[A-Za-z0-9_-]{43}$/);
            expect(response.cookies.at(-1)).toMatch(
                /; Path=\/; Max-Age=(29\d|300); HttpOnly; SameSite=Strict; Secure$/,
            );
            expect([...store.pending.values()][0]?.record).toContain('challenge-secret');
        });

        it('ends the session the browser already had, so nobody stays signed in while the code is awaited', async () => {
            identity.signInAnswer = 'session';
            const signedIn = fakeResponse();
            await sessions.signIn(requestWith(), signedIn, LOGIN);
            const previous = cookieNamed(signedIn, 'hr_web');
            identity.signInAnswer = 'challenge';

            const { response } = await firstStep(previous);

            expect(store.records.size).toBe(0);
            expect(response.cookies).toContain('hr_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure');
        });

        it('turns the right code into a session exactly as a password sign-in does', async () => {
            const { pending } = await firstStep();
            const response = fakeResponse();

            const principal = await twoFactor.completeSignIn(requestWith(pending), response, {
                method: TwoFactorMethod.TOTP,
                code: '123456',
            });

            expect(principal).toEqual(PRINCIPAL);
            expect(store.records.size).toBe(1);
            expect(store.pending.size).toBe(0);
            expect(cookieNamed(response, 'hr_web')).toMatch(/^hr_web=[A-Za-z0-9_-]{43}$/);
            expect(response.cookies).toContain('hr_web_2fa=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure');
            expect(JSON.stringify(principal)).not.toMatch(/access-|refresh-/);
        });

        it('passes a wrong code’s reason through and keeps the challenge for another try', async () => {
            const { pending } = await firstStep();

            await expect(
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '000000',
                }),
            ).rejects.toMatchObject({ details: { reason: 'two-factor-code-incorrect' } });
            expect(store.records.size).toBe(0);
            expect(store.pending.size).toBe(1);

            await expect(
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
            ).resolves.toEqual(PRINCIPAL);
        });

        it('forgets the challenge when identity says it is out of attempts', async () => {
            const { pending } = await firstStep();
            identity.nextRefusal = refusal(429, 'two-factor-attempts-exhausted');

            await expect(
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
            ).rejects.toMatchObject({ details: { reason: 'two-factor-attempts-exhausted' } });
            expect(store.pending.size).toBe(0);
        });

        it('is single use: the same pre-session cookie cannot complete twice', async () => {
            const { pending } = await firstStep();
            await twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                method: TwoFactorMethod.TOTP,
                code: '123456',
            });

            await expect(
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
            ).rejects.toMatchObject({ details: { reason: 'two-factor-challenge-expired' } });
            expect(store.records.size).toBe(1);
        });

        it('starts one session when two requests complete the same challenge at once, revoking the other', async () => {
            const { pending } = await firstStep();

            const results = await Promise.allSettled([
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
            ]);

            expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
            expect(store.records.size).toBe(1);
            expect(identity.revoked).toHaveLength(1);
        });

        it('answers 401 with the expired reason when no challenge is held', async () => {
            const attempt = twoFactor.completeSignIn(requestWith(), fakeResponse(), {
                method: TwoFactorMethod.TOTP,
                code: '1',
            });

            await expect(attempt).rejects.toBeInstanceOf(UnauthenticatedException);
            await expect(attempt).rejects.toMatchObject({ details: { reason: 'two-factor-challenge-expired' } });
        });

        it('keeps the pre-session no longer than identity’s challenge, and never shorter than the floor', async () => {
            await firstStep();
            const [entry] = [...store.pending.values()];

            expect(entry?.ttlSeconds).toBeGreaterThanOrEqual(299);
            expect(entry?.ttlSeconds).toBeLessThanOrEqual(300);
        });

        it('asks identity to email a code for the held challenge', async () => {
            const { pending } = await firstStep();

            await expect(
                twoFactor.sendEmailCode(requestWith(pending), fakeResponse(), { localeCode: 'ka' }),
            ).resolves.toBeUndefined();
        });

        it('forgets everything on sign-out, the pending sign-in included', async () => {
            const { pending } = await firstStep();
            const response = fakeResponse();

            await sessions.signOut(requestWith(pending), response);

            expect(store.pending.size).toBe(0);
            expect(response.cookies).toContain('hr_web_2fa=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure');
        });
    });

    describe('a workspace that requires two-factor of a person who has none', () => {
        beforeEach(() => {
            identity.signInAnswer = 'enrollment';
        });

        it('answers the enrollment without its token and creates no session', async () => {
            const { answer } = await firstStep();

            expect(answer).toEqual({ twoFactorEnrollment: { expiresAt: expect.any(String) } });
            expect(JSON.stringify(answer)).not.toContain('enrolment-secret');
            expect(store.records.size).toBe(0);
        });

        it('relays setup under the enrollment token, then confirming signs the person in', async () => {
            const { pending } = await firstStep();
            await twoFactor.enrollmentSetupTotp(requestWith(pending), fakeResponse(), {});
            const response = fakeResponse();

            const confirmed = await twoFactor.enrollmentConfirmTotp(requestWith(pending), response, {
                setupId: 's-1',
                code: '123456',
            });

            expect(identity.relays.map((relay) => [relay.subPath, relay.bearer])).toEqual([
                ['/totp/setup', 'enrolment-secret'],
                ['/totp/confirm', 'enrolment-secret'],
            ]);
            expect(confirmed).toEqual({ recoveryCodes: ['aaaa-bbbb'], principal: PRINCIPAL });
            expect(store.records.size).toBe(1);
            expect(store.pending.size).toBe(0);
            expect(cookieNamed(response, 'hr_web')).toMatch(/^hr_web=/);
        });

        it('turns email codes on, forgets the enrollment, and signs nobody in', async () => {
            const { pending } = await firstStep();
            const response = fakeResponse();

            await expect(twoFactor.enrollmentEnableEmail(requestWith(pending), response, {})).resolves.toEqual({
                recoveryCodes: ['cccc-dddd'],
            });
            expect(identity.relays[0]).toMatchObject({ subPath: '/email', bearer: 'enrolment-secret' });
            expect(store.records.size).toBe(0);
            expect(store.pending.size).toBe(0);
            expect(cookieNamed(response, 'hr_web')).toBe('');
        });

        it('does not take a code at the challenge step, saying setup is required', async () => {
            const { pending } = await firstStep();

            await expect(
                twoFactor.completeSignIn(requestWith(pending), fakeResponse(), {
                    method: TwoFactorMethod.TOTP,
                    code: '123456',
                }),
            ).rejects.toMatchObject({ details: { reason: 'two-factor-enrollment-required' } });
        });

        it('holds an invitation’s enrollment the same way: an invitation never skips two-factor', async () => {
            const response = fakeResponse();
            const answer = await sessions.acceptInvitation(requestWith(), response, {
                invitationToken: 't',
                password: 'p',
            });

            expect(answer).toEqual({ twoFactorEnrollment: { expiresAt: expect.any(String) } });
            expect(store.records.size).toBe(0);
            expect(cookieNamed(response, 'hr_web_2fa')).toMatch(/^hr_web_2fa=/);
        });

        it('forgets the enrollment when identity no longer accepts its token', async () => {
            const { pending } = await firstStep();
            identity.rejectedBearers.add('enrolment-secret');

            await expect(twoFactor.enrollmentStatus(requestWith(pending), fakeResponse())).rejects.toMatchObject({
                details: { reason: 'two-factor-challenge-expired' },
            });
            expect(store.pending.size).toBe(0);
        });
    });

    describe('a signed-in person’s settings', () => {
        const signedIn = async (): Promise<string> => {
            identity.signInAnswer = 'session';
            const response = fakeResponse();
            await sessions.signIn(requestWith(), response, LOGIN);

            return cookieNamed(response, 'hr_web');
        };

        it('relays with the session’s own access token', async () => {
            const cookie = await signedIn();

            await expect(
                twoFactor.relaySettings(requestWith(cookie), 'POST', '/totp/setup', { password: 'p' }),
            ).resolves.toEqual({ status: 200, body: { totp: false, email: false } });
            expect(identity.relays[0]).toMatchObject({ bearer: 'access-1', body: { password: 'p' } });
        });

        it('refreshes once when identity refuses the access token', async () => {
            const cookie = await signedIn();
            identity.rejectedBearers.add('access-1');

            await twoFactor.relaySettings(requestWith(cookie), 'GET', '');

            expect(identity.relays.map((relay) => relay.bearer)).toEqual(['access-1', 'access-2']);
        });

        it('ends a session the workspace now requires two-factor for, saying so', async () => {
            const cookie = await signedIn();
            for (const [id, raw] of store.records) {
                store.records.set(id, JSON.stringify({ ...(JSON.parse(raw) as object), accessTokenExpiresAt: 0 }));
            }
            identity.refreshNeedsEnrollment = true;

            await expect(twoFactor.relaySettings(requestWith(cookie), 'GET', '')).rejects.toMatchObject({
                status: 401,
                details: { reason: 'two-factor-enrollment-required' },
            });
            expect(store.records.size).toBe(0);
        });

        it('needs a session', async () => {
            await expect(twoFactor.relaySettings(requestWith(), 'GET', '')).rejects.toBeInstanceOf(
                UnauthenticatedException,
            );
        });
    });
});
