import type { Maybe } from '@iveri/contracts';
import type {
    AcceptInvitationBody,
    AuthSession,
    AuthTokens,
    LoginBody,
    LoginResult,
    Principal,
    RegisterShopperBody,
    RequestTwoFactorEmailCodeBody,
    TwoFactorMethod,
    VerifyTwoFactorLoginBody,
} from '@iveri/contracts/identity';
import { HttpService } from '@nestjs/axios';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AxiosResponse, Method } from 'axios';
import { firstValueFrom } from 'rxjs';

import { HeaderKey } from '../constant/header-key.constant.js';
import { ExternalServiceException } from '../exception/external-service.exception.js';
import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';

import type { BffForwardedClient } from './bff-forwarded-client.interface.js';
import type { BffRelayedAnswer } from './bff-pending-sign-in.interface.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { refreshIdentityTimeoutMs } from './bff-session-options.util.js';
import { BFF_SESSION_MODULE_OPTIONS } from './bff.constant.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

/** Identity refused a credential the session held: the session is over. */
export const REJECTED = 'rejected';

/**
 * Identity refused to refresh a session begun with a password alone, because the workspace now
 * requires two-factor: the session is over, and the next sign-in sets two-factor up.
 */
export const ENROLLMENT_REQUIRED = 'enrollment-required';

/** The reason identity gives for {@link ENROLLMENT_REQUIRED}. */
export const TWO_FACTOR_ENROLLMENT_REQUIRED_REASON = 'two-factor-enrollment-required';

/** The path of identity's own two-factor settings, which the BFF relays one to one. */
export const IDENTITY_TWO_FACTOR_PATH = '/api/v1/auth/me/two-factor';

/**
 * The calls a browser session makes to `iveri-identity-api`, and nothing else.
 *
 * Every call carries the browser's address, user agent and origin, and the correlation id, so
 * identity rate-limits and records the person rather than the BFF. Identity honours the address
 * only from a peer in its `TRUSTED_PROXY_CIDRS`.
 *
 * **Every status is read, never thrown by Axios**: Axios's error message carries the request,
 * and the request carries a password or a refresh token.
 */
@Injectable()
export class BffIdentityClient {
    private readonly logger = new Logger(BffIdentityClient.name);
    private readonly baseUrl: string;

    constructor(
        @Inject(BFF_SESSION_MODULE_OPTIONS) private readonly options: BffSessionModuleOptions,
        private readonly httpService: HttpService,
    ) {
        this.baseUrl = options.identityApiUrl.replace(/\/+$/, '');
    }

    /** A session, or, when the workspace or the person has two-factor on, the step still missing. */
    async login(body: LoginBody, client: BffForwardedClient): Promise<LoginResult> {
        const response = await this.send('POST', '/api/v1/auth/login', client, { data: body });

        return narrowIdentitySignIn(this.expectSuccess(response));
    }

    /** A session, or, when the workspace or the person has two-factor on, the step still missing. */
    async register(body: RegisterShopperBody, client: BffForwardedClient): Promise<LoginResult> {
        const response = await this.send('POST', '/api/v1/auth/register', client, { data: body });

        return narrowIdentitySignIn(this.expectSuccess(response));
    }

    /**
     * Redeems an invitation: identity sets the invitee's first password, activates the membership
     * and answers **with a session of its own**, which the caller adopts rather than signing in a
     * second time with the password just chosen.
     */
    async acceptInvitation(body: AcceptInvitationBody, client: BffForwardedClient): Promise<LoginResult> {
        const response = await this.send('POST', '/api/v1/auth/accept-invitation', client, { data: body });

        return narrowIdentitySignIn(this.expectSuccess(response));
    }

    /** The second step of a sign-in: a code against the challenge identity issued. */
    async completeTwoFactor(body: VerifyTwoFactorLoginBody, client: BffForwardedClient): Promise<AuthSession> {
        const response = await this.send('POST', '/api/v1/auth/login/two-factor', client, { data: body });

        return narrowIdentitySession(this.expectSuccess(response));
    }

    /** Asks identity to email the person a code for the challenge. */
    async sendTwoFactorEmailCode(body: RequestTwoFactorEmailCodeBody, client: BffForwardedClient): Promise<void> {
        const response = await this.send('POST', '/api/v1/auth/login/two-factor/email-code', client, {
            data: body,
        });

        this.expectSuccess(response);
    }

    /**
     * One of identity's two-factor settings routes, under `/auth/me/two-factor`, with a bearer:
     * the session's access token, or the enrollment token of a sign-in that must set two-factor
     * up first. Answers identity's 2xx status and body as they came, since the BFF reshapes
     * nothing here; a 401 with no `details.reason` is {@link REJECTED}, so the caller can refresh
     * once, and any other 4xx (a 401 naming a reason included) is relayed as a refusal.
     *
     * The body can hold a password, a code, a TOTP secret and recovery codes; none of it is
     * logged, here or in {@link send}.
     */
    async relayTwoFactor(
        method: Method,
        subPath: string,
        bearer: string,
        client: BffForwardedClient,
        body?: unknown,
    ): Promise<BffRelayedAnswer | typeof REJECTED> {
        const response = await this.send(method, `${IDENTITY_TWO_FACTOR_PATH}${subPath}`, client, {
            accessToken: bearer,
            data: body,
        });

        // A 401 naming a reason is identity refusing what the person typed (a wrong code, say) and
        // reaches the browser as such; a bare 401 is the bearer no longer accepted, refreshed once.
        if (response.status === 401 && !hasRefusalReason(response.data)) {
            return REJECTED;
        }

        return { status: response.status, body: this.expectSuccess(response) };
    }

    /**
     * Rotates the pair. A 401 is {@link REJECTED}: the refresh token was spent, revoked or expired,
     * and the session cannot be saved. Anything else that is not a success is an outage, and the
     * session is kept for the next attempt.
     *
     * Given far longer than any other call: identity commits the rotation before it answers, so
     * an answer nobody waited for leaves the session holding a spent token.
     */
    async refresh(
        refreshToken: string,
        client: BffForwardedClient,
    ): Promise<AuthTokens | typeof REJECTED | typeof ENROLLMENT_REQUIRED> {
        const response = await this.send('POST', '/api/v1/auth/refresh', client, {
            data: { refreshToken },
            timeoutMs: refreshIdentityTimeoutMs(this.options),
        });

        if (response.status === 401) {
            return refusalReason(response.data) === TWO_FACTOR_ENROLLMENT_REQUIRED_REASON
                ? ENROLLMENT_REQUIRED
                : REJECTED;
        }

        return narrowTokens(this.expectSuccess(response));
    }

    /** Revokes the refresh token. Identity answers 204 for an unknown one too. */
    async logout(refreshToken: string, client: BffForwardedClient): Promise<void> {
        const response = await this.send('POST', '/api/v1/auth/logout', client, { data: { refreshToken } });

        this.expectSuccess(response);
    }

    /** Who the session is now, read live so a rename or a confirmed address shows at once. */
    async me(accessToken: string, client: BffForwardedClient): Promise<Principal | typeof REJECTED> {
        const response = await this.send('GET', '/api/v1/auth/me', client, { accessToken });

        if (response.status === 401) {
            return REJECTED;
        }

        return narrowPrincipal(this.expectSuccess(response));
    }

    private async send(
        method: Method,
        path: string,
        client: BffForwardedClient,
        request: { data?: unknown; accessToken?: string; timeoutMs?: number },
    ): Promise<AxiosResponse<unknown>> {
        try {
            return await firstValueFrom(
                this.httpService.request<unknown>({
                    url: `${this.baseUrl}${path}`,
                    method,
                    headers: {
                        ...buildForwardingHeaders(client),
                        ...(request.accessToken ? { [HeaderKey.AUTHORIZATION]: `Bearer ${request.accessToken}` } : {}),
                        ...(request.data === undefined ? {} : { 'content-type': 'application/json' }),
                    },
                    data: request.data,
                    timeout: request.timeoutMs ?? this.options.identityTimeoutMs,
                    validateStatus: () => true,
                }),
            );
        } catch (error: unknown) {
            // A timeout lands here too. The reason is Axios's own message about the transport,
            // never the request, which would carry a password or a token.
            this.logger.error({
                message: 'iveri-identity-api unreachable',
                path,
                error: error instanceof Error && 'code' in error ? String(error.code) : 'unknown',
            });

            throw new ServiceUnavailableException('Sign-in is unavailable right now', { reason: 'identity' });
        }
    }

    private expectSuccess(response: AxiosResponse<unknown>): unknown {
        if (response.status >= 200 && response.status < 300) {
            return response.data;
        }

        if (response.status >= 400 && response.status < 500) {
            throw UpstreamRefusalException.fromResponse(response.status, response.data);
        }

        this.logger.error({ message: 'iveri-identity-api failed', status: response.status });

        throw new ExternalServiceException('Sign-in failed upstream', { reason: 'identity', status: response.status });
    }
}

/**
 * The headers that tell a service which browser is behind this BFF.
 *
 * `X-Forwarded-For` is **the one address this BFF vouches for**, never the chain the browser
 * sent: anything in an incoming `X-Forwarded-For` was written by the client, and appending it
 * would let a browser choose which rate-limit bucket it lands in.
 */
export const buildForwardingHeaders = (client: BffForwardedClient): Record<string, string> => ({
    [HeaderKey.CORRELATION_ID]: client.correlationId,
    ...(client.address ? { [HeaderKey.X_FORWARDED_FOR]: client.address } : {}),
    ...(client.userAgent ? { [HeaderKey.USER_AGENT]: client.userAgent } : {}),
    ...(client.origin ? { origin: client.origin } : {}),
    ...(client.acceptLanguage ? { [HeaderKey.ACCEPT_LANGUAGE]: client.acceptLanguage } : {}),
});

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const narrowTokens = (body: unknown): AuthTokens => {
    if (
        !isObject(body) ||
        typeof body.accessToken !== 'string' ||
        body.accessToken.length === 0 ||
        typeof body.refreshToken !== 'string' ||
        body.refreshToken.length === 0 ||
        typeof body.expiresInSeconds !== 'number' ||
        body.expiresInSeconds <= 0
    ) {
        throw new ExternalServiceException('iveri-identity-api answered without usable tokens');
    }

    return { accessToken: body.accessToken, refreshToken: body.refreshToken, expiresInSeconds: body.expiresInSeconds };
};

const narrowPrincipal = (body: unknown): Principal => {
    if (!isObject(body) || typeof body.tenantId !== 'string' || !Array.isArray(body.permissions)) {
        throw new ExternalServiceException('iveri-identity-api answered without a principal');
    }

    return body as unknown as Principal;
};

/**
 * An identity `AuthSession`, narrowed field by field, never cast: a principal and a usable pair. A
 * body that is not one is identity failing (502), never a session started with half of one.
 */
export const narrowIdentitySession = (body: unknown): AuthSession => {
    const session: Maybe<Record<string, unknown>> = isObject(body) ? body : null;

    return { principal: narrowPrincipal(session?.principal), tokens: narrowTokens(session?.tokens) };
};

const refusalReason = (body: unknown): Maybe<string> =>
    isObject(body) &&
    isObject(body.error) &&
    isObject(body.error.details) &&
    typeof body.error.details.reason === 'string'
        ? body.error.details.reason
        : null;

const hasRefusalReason = (body: unknown): boolean => refusalReason(body) !== null;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/**
 * Identity's answer to a sign-in, narrowed: a challenge, an enrollment, or a session. A challenge
 * or an enrollment missing any part is identity failing (502), never a sign-in half started.
 */
export const narrowIdentitySignIn = (body: unknown): LoginResult => {
    if (isObject(body) && 'twoFactor' in body) {
        const challenge = body.twoFactor;

        if (
            !isObject(challenge) ||
            !isNonEmptyString(challenge.challengeId) ||
            !isNonEmptyString(challenge.expiresAt) ||
            !Array.isArray(challenge.methods) ||
            challenge.methods.length === 0 ||
            !challenge.methods.every(isNonEmptyString)
        ) {
            throw new ExternalServiceException('iveri-identity-api answered an unusable two-factor challenge');
        }

        return {
            twoFactor: {
                challengeId: challenge.challengeId,
                methods: challenge.methods as TwoFactorMethod[],
                expiresAt: challenge.expiresAt,
            },
        };
    }

    if (isObject(body) && 'twoFactorEnrollment' in body) {
        const enrollment = body.twoFactorEnrollment;

        if (
            !isObject(enrollment) ||
            !isNonEmptyString(enrollment.enrollmentToken) ||
            !isNonEmptyString(enrollment.expiresAt)
        ) {
            throw new ExternalServiceException('iveri-identity-api answered an unusable two-factor enrollment');
        }

        return {
            twoFactorEnrollment: { enrollmentToken: enrollment.enrollmentToken, expiresAt: enrollment.expiresAt },
        };
    }

    return narrowIdentitySession(body);
};
