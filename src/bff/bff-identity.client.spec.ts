import type { HttpService } from '@nestjs/axios';
import type { AxiosRequestConfig } from 'axios';
import { of } from 'rxjs';
import { describe, expect, it } from 'vitest';

import { ExternalServiceException } from '../exception/external-service.exception.js';

import { BffIdentityClient, narrowIdentitySession } from './bff-identity.client.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

const OPTIONS = { identityApiUrl: 'http://identity/', identityTimeoutMs: 1_000 } as BffSessionModuleOptions;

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
