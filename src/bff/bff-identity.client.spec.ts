import { TwoFactorMethod } from '@iveri/contracts/identity';
import type { HttpService } from '@nestjs/axios';
import type { AxiosRequestConfig } from 'axios';
import { of } from 'rxjs';
import { describe, expect, it } from 'vitest';

import { ExternalServiceException } from '../exception/external-service.exception.js';

import { BffIdentityClient, narrowIdentitySession } from './bff-identity.client.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

const OPTIONS = {
    identityApiUrl: 'http://identity/',
    identityTimeoutMs: 1_000,
    refresh: { lockTtlMs: 2_000, waitMs: 1_500 },
} as BffSessionModuleOptions;

const CLIENT = { address: '10.1.2.3', userAgent: 'vitest', origin: 'http://localhost:5196', correlationId: 'corr-1' };

const SESSION = {
    principal: { userId: 'u-1', tenantId: 't-1', permissions: [] },
    tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresInSeconds: 900 },
};

/** Identity answering one status and body, keeping what it was asked. */
const identityAnswering = (status: number, data: unknown): { http: HttpService; calls: AxiosRequestConfig[] } => {
    const calls: AxiosRequestConfig[] = [];
    const http = {
        request: (config: AxiosRequestConfig) => {
            calls.push(config);

            return of({ status, data, headers: {}, config, statusText: '' });
        },
    } as unknown as HttpService;

    return { http, calls };
};

describe('BffIdentityClient.acceptInvitation', () => {
    const BODY = { invitationToken: 'invite-token', password: 'a new password' };

    it('posts the invitation with the browser’s address and origin, and answers identity’s session', async () => {
        const { http, calls } = identityAnswering(200, SESSION);

        await expect(new BffIdentityClient(OPTIONS, http).acceptInvitation(BODY, CLIENT)).resolves.toEqual(SESSION);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
            method: 'POST',
            url: 'http://identity/api/v1/auth/accept-invitation',
            data: BODY,
            headers: { 'x-forwarded-for': '10.1.2.3', origin: 'http://localhost:5196', 'x-correlation-id': 'corr-1' },
        });
    });

    it('relays identity’s refusal of a spent link with its reason', async () => {
        const refusal = { error: { code: 'UNAUTHENTICATED', message: 'Invitation is invalid', details: null } };
        const { http } = identityAnswering(401, refusal);

        await expect(new BffIdentityClient(OPTIONS, http).acceptInvitation(BODY, CLIENT)).rejects.toBeInstanceOf(
            UpstreamRefusalException,
        );
    });

    it('treats an answer without a usable pair as identity failing', async () => {
        const { http } = identityAnswering(200, { principal: SESSION.principal, tokens: { accessToken: 'a' } });

        await expect(new BffIdentityClient(OPTIONS, http).acceptInvitation(BODY, CLIENT)).rejects.toBeInstanceOf(
            ExternalServiceException,
        );
    });
});

describe('BffIdentityClient.register', () => {
    const BODY = {
        tenantSlug: 'baasi',
        email: 'nino@example.com',
        password: 'a long password',
        firstName: 'Nino',
        lastName: 'Beridze',
    };

    it('passes the body’s localeCode to identity untouched', async () => {
        const { http, calls } = identityAnswering(201, SESSION);

        await new BffIdentityClient(OPTIONS, http).register({ ...BODY, localeCode: 'ka' }, CLIENT);

        expect(calls[0]).toMatchObject({
            method: 'POST',
            url: 'http://identity/api/v1/auth/register',
            data: { ...BODY, localeCode: 'ka' },
        });
    });

    it('sends the browser’s Accept-Language, so identity can choose the email’s language without a localeCode', async () => {
        const { http, calls } = identityAnswering(201, SESSION);

        await new BffIdentityClient(OPTIONS, http).register(BODY, {
            ...CLIENT,
            acceptLanguage: 'ru-RU,ru;q=0.9,en;q=0.8',
        });

        expect(calls[0]?.headers).toMatchObject({ 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8' });
    });

    it('sends no Accept-Language when the browser sent none', async () => {
        const { http, calls } = identityAnswering(201, SESSION);

        await new BffIdentityClient(OPTIONS, http).register(BODY, CLIENT);

        expect(calls[0]?.headers).not.toHaveProperty('accept-language');
    });
});

describe('narrowIdentitySession', () => {
    it('keeps the principal and only the three token fields', () => {
        const session = narrowIdentitySession({ ...SESSION, tokens: { ...SESSION.tokens, extra: 'x' } });

        expect(session.tokens).toEqual(SESSION.tokens);
    });

    it('refuses a principal without a tenant', () => {
        expect(() => narrowIdentitySession({ ...SESSION, principal: { permissions: [] } })).toThrow(
            ExternalServiceException,
        );
    });
});

describe('BffIdentityClient two-factor', () => {
    const LOGIN = { tenantSlug: 'iveri-demo', email: 'member@iveri.local', password: 'x' };
    const CHALLENGE = {
        twoFactor: { challengeId: 'ch-1', methods: ['totp', 'recovery-code'], expiresAt: '2026-12-14T12:05:00.000Z' },
    };

    it('answers a challenge from sign-in rather than reading it as a broken session', async () => {
        const { http } = identityAnswering(200, CHALLENGE);

        await expect(new BffIdentityClient(OPTIONS, http).login(LOGIN, CLIENT)).resolves.toEqual(CHALLENGE);
    });

    it('answers an enrollment from sign-in, an invitation and a registration alike', async () => {
        const enrollment = { twoFactorEnrollment: { enrollmentToken: 'enrol-1', expiresAt: '2026-12-14T12:30:00Z' } };
        const { http } = identityAnswering(200, enrollment);
        const client = new BffIdentityClient(OPTIONS, http);

        await expect(client.login(LOGIN, CLIENT)).resolves.toEqual(enrollment);
        await expect(client.acceptInvitation({ invitationToken: 't', password: 'p' }, CLIENT)).resolves.toEqual(
            enrollment,
        );
    });

    it('treats a challenge missing its id or methods as identity failing', async () => {
        for (const broken of [
            { twoFactor: { methods: ['totp'], expiresAt: 'x' } },
            { twoFactor: { challengeId: 'ch-1', methods: [], expiresAt: 'x' } },
            { twoFactorEnrollment: { expiresAt: 'x' } },
        ]) {
            const { http } = identityAnswering(200, broken);

            await expect(new BffIdentityClient(OPTIONS, http).login(LOGIN, CLIENT)).rejects.toBeInstanceOf(
                ExternalServiceException,
            );
        }
    });

    it('sends the second step with the challenge id and answers the session', async () => {
        const { http, calls } = identityAnswering(200, SESSION);
        const body = { challengeId: 'ch-1', method: TwoFactorMethod.TOTP, code: '123456' };

        await expect(new BffIdentityClient(OPTIONS, http).completeTwoFactor(body, CLIENT)).resolves.toEqual(SESSION);
        expect(calls[0]).toMatchObject({
            method: 'POST',
            url: 'http://identity/api/v1/auth/login/two-factor',
            data: body,
        });
    });

    it('relays a wrong code with its reason', async () => {
        const refusal = {
            error: { code: 'UNAUTHENTICATED', message: 'Wrong code', details: { reason: 'two-factor-code-incorrect' } },
        };
        const { http } = identityAnswering(401, refusal);

        await expect(
            new BffIdentityClient(OPTIONS, http).completeTwoFactor(
                { challengeId: 'ch-1', method: TwoFactorMethod.TOTP, code: '000000' },
                CLIENT,
            ),
        ).rejects.toMatchObject({ status: 401, details: { reason: 'two-factor-code-incorrect' } });
    });

    it('relays a settings call with the bearer, answering identity’s status and body', async () => {
        const setup = {
            setupId: 's-1',
            secret: 'SECRET',
            otpauthUri: 'otpauth://x',
            qrCodeSvg: '<svg/>',
            expiresAt: 'x',
        };
        const { http, calls } = identityAnswering(201, setup);

        await expect(
            new BffIdentityClient(OPTIONS, http).relayTwoFactor('POST', '/totp/setup', 'access-1', CLIENT, {
                password: 'p',
            }),
        ).resolves.toEqual({ status: 201, body: setup });
        expect(calls[0]).toMatchObject({
            method: 'POST',
            url: 'http://identity/api/v1/auth/me/two-factor/totp/setup',
            headers: { authorization: 'Bearer access-1' },
            data: { password: 'p' },
        });
    });

    it('relays a 401 that names a reason as a refusal, not as a token to refresh', async () => {
        const { http } = identityAnswering(401, {
            error: { code: 'UNAUTHENTICATED', message: 'Wrong code', details: { reason: 'two-factor-code-incorrect' } },
        });

        await expect(
            new BffIdentityClient(OPTIONS, http).relayTwoFactor('DELETE', '/totp', 'access-1', CLIENT, {}),
        ).rejects.toMatchObject({ status: 401, details: { reason: 'two-factor-code-incorrect' } });
    });

    it('tells a refresh the workspace now requires two-factor from one that is simply refused', async () => {
        const enrollment = identityAnswering(401, {
            error: { code: 'UNAUTHENTICATED', message: 'x', details: { reason: 'two-factor-enrollment-required' } },
        });
        const plain = identityAnswering(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } });

        await expect(new BffIdentityClient(OPTIONS, enrollment.http).refresh('r', CLIENT)).resolves.toBe(
            'enrollment-required',
        );
        await expect(new BffIdentityClient(OPTIONS, plain.http).refresh('r', CLIENT)).resolves.toBe('rejected');
    });

    it('asks for an emailed code with the challenge and the page’s language', async () => {
        const { http, calls } = identityAnswering(204, '');

        await new BffIdentityClient(OPTIONS, http).sendTwoFactorEmailCode(
            { challengeId: 'ch-1', localeCode: 'ka' },
            CLIENT,
        );

        expect(calls[0]).toMatchObject({
            url: 'http://identity/api/v1/auth/login/two-factor/email-code',
            data: { challengeId: 'ch-1', localeCode: 'ka' },
        });
    });

    it('answers REJECTED for a 401 on a settings call, so the caller can refresh', async () => {
        const { http } = identityAnswering(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } });

        await expect(new BffIdentityClient(OPTIONS, http).relayTwoFactor('GET', '', 'access-1', CLIENT)).resolves.toBe(
            'rejected',
        );
    });
});
