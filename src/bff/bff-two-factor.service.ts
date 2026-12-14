import type { Maybe, Nullable } from '@iveri/contracts';
import type { AuthSession, Principal, TwoFactorMethod, TwoFactorMethodEnabled } from '@iveri/contracts/identity';
import { Injectable } from '@nestjs/common';
import type { Method } from 'axios';
import type { Request, Response } from 'express';

import { ExternalServiceException } from '../exception/external-service.exception.js';
import { UnauthenticatedException } from '../exception/unauthenticated.exception.js';

import { BffIdentityClient, narrowIdentitySession, REJECTED } from './bff-identity.client.js';
import type {
    BffRelayedAnswer,
    BffTwoFactorEnrollmentConfirmed,
    BffTwoFactorEnrollmentEmailEnabled,
} from './bff-pending-sign-in.interface.js';
import { type BffLoadedPendingSignIn, BffSessionService } from './bff-session.service.js';
import { BFF_TWO_FACTOR_CHALLENGE_EXPIRED, BFF_TWO_FACTOR_TERMINAL_REFUSALS } from './bff.constant.js';
import { UpstreamRefusalException } from './upstream-refusal.exception.js';

/**
 * Two-factor for a browser BFF: the second step of a sign-in, setting two-factor up when the
 * workspace requires it before the first session, and a signed-in person's own settings.
 *
 * **Nothing here is cached and nothing is logged**: the bodies carry passwords, codes, a TOTP
 * secret, its QR code and recovery codes, which pass between the browser and identity untouched.
 * Identity holds every rule (which methods, how many attempts, which password); the BFF holds the
 * credentials a browser must not see — the challenge id and the enrollment token — and turns a
 * completed step into its normal session.
 */
@Injectable()
export class BffTwoFactorService {
    constructor(
        private readonly sessionService: BffSessionService,
        private readonly identity: BffIdentityClient,
    ) {}

    /**
     * The second step: a code for the challenge this browser holds. On success the session is
     * created exactly as a password sign-in creates one. A wrong code keeps the challenge for
     * another try; an expired or exhausted one is forgotten, so the person signs in again.
     */
    async completeSignIn(
        request: Request,
        response: Response,
        body: { method: TwoFactorMethod; code: string },
    ): Promise<Principal> {
        const pending = await this.requireChallenge(request);
        const session = await this.forgettingDeadChallenge(request, response, () =>
            this.identity.completeTwoFactor(
                { challengeId: pending.challengeId, method: body.method, code: body.code },
                this.sessionService.forwardedClient(request),
            ),
        );

        return this.sessionService.completePendingSignIn(request, response, pending.loaded, session);
    }

    /** Asks identity to email a code for the challenge this browser holds, in the page's language. */
    async sendEmailCode(request: Request, response: Response, body: { localeCode?: Nullable<string> }): Promise<void> {
        const pending = await this.requireChallenge(request);

        await this.forgettingDeadChallenge(request, response, () =>
            this.identity.sendTwoFactorEmailCode(
                { challengeId: pending.challengeId, localeCode: body.localeCode ?? null },
                this.sessionService.forwardedClient(request),
            ),
        );
    }

    /** Identity's two-factor status for a person setting it up before their first session. */
    async enrollmentStatus(request: Request, response: Response): Promise<BffRelayedAnswer> {
        return this.relayEnrollment(request, response, 'GET', '');
    }

    /** Starts an authenticator setup under the enrollment token: the secret and its QR code. */
    async enrollmentSetupTotp(request: Request, response: Response, body: object): Promise<BffRelayedAnswer> {
        return this.relayEnrollment(request, response, 'POST', '/totp/setup', body);
    }

    /**
     * Confirms the authenticator under the enrollment token. Identity answers the recovery codes
     * **and a session**, which becomes this browser's session exactly as a sign-in's does; the
     * codes pass to the page to be shown once, the tokens never do.
     */
    async enrollmentConfirmTotp(
        request: Request,
        response: Response,
        body: { setupId: string; code: string },
    ): Promise<BffTwoFactorEnrollmentConfirmed> {
        const enrollment = await this.requireEnrollment(request);
        const answer = await this.relayEnrollmentWith(request, response, enrollment, 'POST', '/totp/confirm', body);
        const { recoveryCodes, session } = narrowMethodEnabled(answer.body);

        if (!session) {
            throw new ExternalServiceException('iveri-identity-api confirmed two-factor without a session');
        }

        const principal = await this.sessionService.completePendingSignIn(
            request,
            response,
            enrollment.loaded,
            session,
        );

        return { recoveryCodes, principal };
    }

    /**
     * Turns email codes on under the enrollment token. Identity answers the recovery codes and
     * **no session**: the enrollment is over, its pre-session is forgotten, and the person signs
     * in again, which now asks for an emailed code.
     */
    async enrollmentEnableEmail(
        request: Request,
        response: Response,
        body: object,
    ): Promise<BffTwoFactorEnrollmentEmailEnabled> {
        const answer = await this.relayEnrollment(request, response, 'POST', '/email', body);
        const { recoveryCodes } = narrowMethodEnabled(answer.body);

        await this.sessionService.dropPendingSignIn(request, response);

        return { recoveryCodes };
    }

    /**
     * One of the signed-in person's own two-factor settings at identity, with the session's
     * access token: refreshed once if identity refuses it, as every upstream call does.
     */
    async relaySettings(request: Request, method: Method, subPath: string, body?: object): Promise<BffRelayedAnswer> {
        const client = this.sessionService.forwardedClient(request);
        const accessToken = await this.sessionService.getAccessToken(request);
        let answer = await this.identity.relayTwoFactor(method, subPath, accessToken, client, body);

        if (answer === REJECTED) {
            const refreshed = await this.sessionService.refreshAfterRejection(request, accessToken);
            answer = await this.identity.relayTwoFactor(method, subPath, refreshed, client, body);
        }

        if (answer === REJECTED) {
            throw new UnauthenticatedException('The session has ended');
        }

        return answer;
    }

    private async requireChallenge(request: Request): Promise<{ loaded: BffLoadedPendingSignIn; challengeId: string }> {
        const loaded = await this.sessionService.requirePendingSignIn(request);

        if (loaded.record.kind !== 'challenge') {
            // The person must set two-factor up; a code has nothing to answer yet.
            throw new UnauthenticatedException('Two-factor must be set up before signing in', {
                reason: 'two-factor-enrollment-required',
            });
        }

        return { loaded, challengeId: loaded.record.challengeId };
    }

    private async requireEnrollment(
        request: Request,
    ): Promise<{ loaded: BffLoadedPendingSignIn; enrollmentToken: string }> {
        const loaded = await this.sessionService.requirePendingSignIn(request);

        if (loaded.record.kind !== 'enrollment') {
            throw new UnauthenticatedException('There is no two-factor setup in progress; sign in again', {
                reason: BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
            });
        }

        return { loaded, enrollmentToken: loaded.record.enrollmentToken };
    }

    private async relayEnrollment(
        request: Request,
        response: Response,
        method: Method,
        subPath: string,
        body?: object,
    ): Promise<BffRelayedAnswer> {
        return this.relayEnrollmentWith(
            request,
            response,
            await this.requireEnrollment(request),
            method,
            subPath,
            body,
        );
    }

    /**
     * A settings call under the enrollment token. Identity refusing the token (401) means the
     * enrollment window closed: it is forgotten, and the person signs in again.
     */
    private async relayEnrollmentWith(
        request: Request,
        response: Response,
        enrollment: { enrollmentToken: string },
        method: Method,
        subPath: string,
        body?: object,
    ): Promise<BffRelayedAnswer> {
        const answer = await this.forgettingDeadChallenge(request, response, () =>
            this.identity.relayTwoFactor(
                method,
                subPath,
                enrollment.enrollmentToken,
                this.sessionService.forwardedClient(request),
                body,
            ),
        );

        if (answer === REJECTED) {
            await this.sessionService.dropPendingSignIn(request, response);

            throw new UnauthenticatedException('The sign-in has expired; sign in again', {
                reason: BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
            });
        }

        return answer;
    }

    /**
     * Runs a call to identity, and forgets the pending sign-in when identity says it is over
     * (expired, or out of attempts), so the browser's next try starts from the password. Every
     * refusal still reaches the browser as identity sent it.
     */
    private async forgettingDeadChallenge<T>(request: Request, response: Response, call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (error: unknown) {
            if (
                error instanceof UpstreamRefusalException &&
                typeof error.details?.reason === 'string' &&
                BFF_TWO_FACTOR_TERMINAL_REFUSALS.includes(error.details.reason)
            ) {
                await this.sessionService.dropPendingSignIn(request, response);
            }

            throw error;
        }
    }
}

/**
 * Identity's `TwoFactorMethodEnabled`, narrowed: the recovery codes, and the session it answers
 * only when an authenticator was confirmed under an enrollment token.
 */
const narrowMethodEnabled = (body: unknown): { recoveryCodes: string[]; session: Maybe<AuthSession> } => {
    if (typeof body !== 'object' || body === null) {
        throw new ExternalServiceException('iveri-identity-api turned two-factor on without an answer');
    }

    const { recoveryCodes, session } = body as Partial<Record<keyof TwoFactorMethodEnabled, unknown>>;

    if (!Array.isArray(recoveryCodes) || !recoveryCodes.every((code) => typeof code === 'string')) {
        throw new ExternalServiceException('iveri-identity-api turned two-factor on without recovery codes');
    }

    return {
        recoveryCodes: recoveryCodes,
        session: session === null || session === undefined ? null : narrowIdentitySession(session),
    };
};
