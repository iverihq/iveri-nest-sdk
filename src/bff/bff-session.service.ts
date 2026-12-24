import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Maybe } from '@iveri/contracts';
import type {
    AcceptInvitationBody,
    AuthSession,
    LoginBody,
    LoginResult,
    Principal,
    RegisterShopperBody,
} from '@iveri/contracts/identity';
import { type BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

import { HeaderKey } from '../constant/header-key.constant.js';
import { CorrelationIdService } from '../context/correlation-id.service.js';
import { ExternalServiceException } from '../exception/external-service.exception.js';
import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';
import { UnauthenticatedException } from '../exception/unauthenticated.exception.js';

import {
    pendingSignInCookieName,
    readSessionId,
    serializeClearedPendingSignInCookie,
    serializeClearedSessionCookie,
    serializePendingSignInCookie,
    serializeSessionCookie,
} from './bff-cookie.util.js';
import type { BffForwardedClient } from './bff-forwarded-client.interface.js';
import {
    BffIdentityClient,
    buildForwardingHeaders,
    ENROLLMENT_REQUIRED,
    narrowIdentitySession,
    REJECTED,
    TWO_FACTOR_ENROLLMENT_REQUIRED_REASON,
} from './bff-identity.client.js';
import type { BffPendingSignInRecord, BffSignInAnswer } from './bff-pending-sign-in.interface.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { refreshLockTtlMs } from './bff-session-options.util.js';
import type { BffSessionRecord } from './bff-session-record.interface.js';
import { BffSessionStore } from './bff-session-store.service.js';
import {
    BFF_DEFAULT_REFRESH_SKEW_SECONDS,
    BFF_PENDING_SIGN_IN_MAX_SECONDS,
    BFF_PENDING_SIGN_IN_MIN_SECONDS,
    BFF_REFRESH_POLL_INTERVAL_MS,
    BFF_SESSION_ID_BYTES,
    BFF_SESSION_MODULE_OPTIONS,
    BFF_SESSION_REQUEST_PROPERTY,
    BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
} from './bff.constant.js';

/** A pending sign-in this request carries: the id in its pre-session cookie, and the record. */
export interface BffLoadedPendingSignIn {
    pendingId: string;
    record: BffPendingSignInRecord;
}

/** What a request carries once its session has been loaded. */
export interface BffLoadedSession {
    sessionId: string;
    record: BffSessionRecord;
}

/** A request this module has looked at. */
export type BffRequest = Request & { [BFF_SESSION_REQUEST_PROPERTY]?: BffLoadedSession };

/**
 * A browser's session: sign-in, sign-out, who it is, and a valid access token for upstream calls.
 *
 * ## Refresh is single-flight per session, across replicas
 *
 * Identity rotates the refresh token on every use and treats a spent one as a leak, revoking
 * every token the person holds. A page that fires four requests on an expired access token must
 * therefore send **one** refresh, not four, and two BFF replicas must not each send one either.
 *
 * - **In process**, concurrent requests for one session share one promise.
 * - **Across replicas**, a Redis lock (`SET NX PX`, a random token, released only by its holder)
 *   lets one request refresh while the others wait and re-read the record.
 * - **After taking the lock the record is read again.** The previous holder may have refreshed
 *   while this request waited, and sending the refresh token it read before waiting would be
 *   exactly the replay the lock exists to prevent.
 *
 * ## A refresh outlives the request that asked for it
 *
 * Identity commits the rotation and then answers, so a BFF that stops listening keeps a spent
 * token, and its next attempt is a replay. A request therefore waits `refresh.waitMs` and answers
 * 503, while the refresh carries on for up to `refresh.identityTimeoutMs` and stores what it gets.
 * Requests arriving meanwhile join it or wait on its lock, which outlives it.
 *
 * What this cannot prevent: a rotation whose answer never arrives at all, or arrives when it can no
 * longer be stored (identity, this process or Redis dying in between). The stored refresh token is
 * then spent, and the next attempt is the replay identity ends every session for.
 */
@Injectable()
export class BffSessionService implements BeforeApplicationShutdown {
    private readonly logger = new Logger(BffSessionService.name);

    /** Refreshes in flight in this process, by session id. */
    private readonly refreshing = new Map<string, Promise<BffSessionRecord>>();

    constructor(
        @Inject(BFF_SESSION_MODULE_OPTIONS) private readonly options: BffSessionModuleOptions,
        private readonly store: BffSessionStore,
        private readonly identity: BffIdentityClient,
        private readonly correlationIdService: CorrelationIdService,
    ) {}

    /** Lets refreshes in flight land while Redis is still connected; their requests may be long answered. */
    async beforeApplicationShutdown(): Promise<void> {
        await Promise.allSettled(this.refreshing.values());
    }

    /**
     * Signs in at identity, keeps the tokens, and sets the session cookie. Answers the principal,
     * **never a token**.
     *
     * When identity asks for a second step, **no session is created**: the challenge (or the
     * enrollment token, when the workspace requires two-factor and the person has none) is kept in
     * Redis behind a short-lived pre-session cookie, and the answer says only which methods are
     * offered and until when. `BffTwoFactorService` finishes it.
     *
     * A session the browser already had is ended first, so signing in as somebody else on a
     * shared computer never leaves the previous person's tokens behind, and an id planted before
     * sign-in is never the one that ends up authenticated.
     */
    async signIn(request: Request, response: Response, body: LoginBody): Promise<BffSignInAnswer> {
        return this.startSignIn(request, response, await this.identity.login(body, this.forwardedClient(request)));
    }

    /**
     * Registers a self-service account (a shopper, a member) and signs it in, or answers the
     * second step identity asks for, as {@link signIn} does.
     */
    async register(request: Request, response: Response, body: RegisterShopperBody): Promise<BffSignInAnswer> {
        return this.startSignIn(request, response, await this.identity.register(body, this.forwardedClient(request)));
    }

    /**
     * Redeems an invitation at identity and **adopts the session identity answers with**: one
     * identity session, and no second sign-in with the password the person has just chosen.
     * Identity's refusals (a used or expired link, a weak password) pass through with their
     * `details.reason`.
     *
     * A workspace that requires two-factor answers an enrollment here rather than a session, and
     * it is held exactly as at sign-in: an invitation never skips the second factor.
     */
    async acceptInvitation(request: Request, response: Response, body: AcceptInvitationBody): Promise<BffSignInAnswer> {
        return this.startSignIn(
            request,
            response,
            await this.identity.acceptInvitation(body, this.forwardedClient(request)),
        );
    }

    /**
     * Starts the browser's session from an `AuthSession` identity has just issued to this BFF on
     * another route, under exactly the rules of a sign-in: a new random id, the cookie with the
     * session's lifetime, the tokens in Redis and never in the answer, and any session the browser
     * already had ended first.
     *
     * For an identity route that answers with tokens and that this module does not call itself.
     * The session must come **from identity, over this BFF's own call** — never from a request
     * body, which would let a browser plant a session. It is narrowed again here, so a body that is
     * not one (no refresh token, a principal without a tenant) is a 502 rather than a session that
     * fails at its first refresh.
     */
    async adoptIdentitySession(request: Request, response: Response, session: AuthSession): Promise<Principal> {
        return this.startSession(request, response, narrowIdentitySession(session));
    }

    /**
     * Revokes the refresh token at identity, deletes the record and clears the cookie.
     *
     * Idempotent: no session is not an error. **An identity that cannot be reached does not stop
     * the sign-out** — the record and the cookie go regardless, since that is what the person
     * asked for and what this BFF controls; the refresh token is then left to expire unused.
     */
    async signOut(request: Request, response: Response): Promise<void> {
        const sessionId = readSessionId(request.headers.cookie, this.options.cookie.name);

        this.clearCookie(response);
        await this.dropPendingSignIn(request, response);

        if (!sessionId) {
            return;
        }

        const record = await this.store.read(sessionId);

        if (record) {
            try {
                await this.identity.logout(record.refreshToken, this.forwardedClient(request));
            } catch (error: unknown) {
                this.logger.warn({
                    message: 'Could not revoke a refresh token at sign-out; the session is removed regardless',
                    error: error instanceof Error ? error.message : 'unknown',
                });
            }
        }

        await this.store.remove(sessionId);
    }

    /**
     * Who the session is, read live from identity and kept, so a renamed person or a confirmed
     * address shows without signing in again. A 401 ends the session and clears the cookie.
     *
     * **Identity being slow or down is not the person being signed out.** With an access token
     * still fresh, the principal the session kept is answered instead: the product APIs verify
     * that token without identity, so the page works, and the principal is as current as the
     * token's own claims. Only when the token needs a refresh, which identity alone can give, is
     * an outage a 503 (`details.reason` `identity` or `session-refresh`), which a client says as "sign-in cannot be
     * reached", never as the sign-in page.
     */
    async me(request: Request, response: Response): Promise<Principal> {
        const session = await this.requireSessionClearingCookie(request, response);
        const fresh = await this.freshRecord(request, session);
        const accessToken = fresh.accessToken;
        let principal: Principal | typeof REJECTED;

        try {
            principal = await this.identity.me(accessToken, this.forwardedClient(request));
        } catch (error: unknown) {
            if (!isIdentityOutage(error)) {
                throw error;
            }

            this.logger.warn({
                message: 'iveri-identity-api could not say who the session is; answering the principal it kept',
                status: error.status,
            });

            return fresh.principal;
        }

        if (principal === REJECTED) {
            // A token identity no longer accepts before its expiry: minted before a signing key
            // changed, say. One refresh, then the answer stands.
            const refreshed = await this.refreshAfterRejection(request, accessToken);
            principal = await this.identity.me(refreshed, this.forwardedClient(request));

            if (principal === REJECTED) {
                await this.endSession(request, response);
                throw new UnauthenticatedException('The session has ended');
            }
        }

        await this.keepPrincipal(request, principal);

        return principal;
    }

    /**
     * Stores who identity says the person is, **under the refresh lock and onto the record as it is
     * now**. The one this request loaded may be older than a refresh that landed meanwhile, and
     * writing it back would restore the spent refresh token. A refresh holding the lock wins: the
     * principal is only a copy, and the next `me` stores it.
     */
    private async keepPrincipal(request: Request, principal: Principal): Promise<void> {
        const { sessionId, record: loaded } = await this.requireSession(request);

        if (JSON.stringify(loaded.principal) === JSON.stringify(principal)) {
            return;
        }

        const lock = await this.store.tryLockRefresh(sessionId);

        if (!lock) {
            return;
        }

        try {
            const current = await this.store.read(sessionId);
            const record = current && { ...current, principal };

            if (record && (await this.store.replace(sessionId, record))) {
                this.remember(request, { sessionId, record });
            }
        } finally {
            await this.store.releaseRefreshLock(lock);
        }
    }

    /**
     * The session this request carries, loaded once per request. **401 when there is none**;
     * 503 when Redis cannot say.
     */
    async requireSession(request: Request): Promise<BffLoadedSession> {
        const loaded = (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];

        if (loaded) {
            return loaded;
        }

        const sessionId = readSessionId(request.headers.cookie, this.options.cookie.name);
        const record = sessionId ? await this.store.read(sessionId) : null;

        if (!sessionId || !record) {
            throw new UnauthenticatedException('Not signed in');
        }

        return this.remember(request, { sessionId, record });
    }

    /** {@link requireSession}, clearing a stale cookie on the way out of a 401. */
    async requireSessionClearingCookie(request: Request, response: Response): Promise<BffLoadedSession> {
        try {
            return await this.requireSession(request);
        } catch (error: unknown) {
            if (
                error instanceof UnauthenticatedException &&
                request.headers.cookie?.includes(this.options.cookie.name)
            ) {
                this.clearCookie(response);
            }

            throw error;
        }
    }

    /** The principal kept in the session, without asking identity. */
    async principal(request: Request): Promise<Principal> {
        return (await this.requireSession(request)).record.principal;
    }

    /** An access token valid for at least the configured skew, refreshing first if it is not. */
    async getAccessToken(request: Request): Promise<string> {
        return (await this.freshRecord(request, await this.requireSession(request))).accessToken;
    }

    /**
     * For a 401 from upstream: refreshes **only if `rejectedAccessToken` is still the one stored**.
     *
     * If another request already replaced it, that newer token is the answer. Refreshing again
     * would spend a refresh token for nothing, and comparing against "is it expired" instead would
     * keep handing back the token that was just refused.
     */
    async refreshAfterRejection(request: Request, rejectedAccessToken: string): Promise<string> {
        const session = await this.requireSession(request);

        return (await this.refresh(request, session.sessionId, rejectedAccessToken)).accessToken;
    }

    /**
     * The headers for a call to a service behind this BFF: the bearer from the session, the
     * correlation id, and the browser's address and user agent. Spread them into the request.
     */
    async upstreamHeaders(request: Request): Promise<Record<string, string>> {
        const accessToken = await this.getAccessToken(request);

        return {
            ...buildForwardingHeaders(this.forwardedClient(request)),
            [HeaderKey.AUTHORIZATION]: `Bearer ${accessToken}`,
        };
    }

    /**
     * The sign-in this browser left waiting for its second step. **401 with `details.reason`
     * `two-factor-challenge-expired`** when there is none: the cookie expired, the step already
     * completed, or it never existed. Identity says the same of a challenge it no longer honours,
     * so a client words both one way: sign in again.
     */
    async requirePendingSignIn(request: Request): Promise<BffLoadedPendingSignIn> {
        const pendingId = readSessionId(request.headers.cookie, pendingSignInCookieName(this.options.cookie));
        const record = pendingId ? await this.store.readPending(pendingId) : null;

        if (!pendingId || !record) {
            throw new UnauthenticatedException('The sign-in has expired; sign in again', {
                reason: BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
            });
        }

        return { pendingId, record };
    }

    /**
     * Turns a pending sign-in into a session, **once**: the record is deleted first, and only the
     * request that deleted it starts the session. A second request that completed the same step
     * at identity (a double click, two tabs) has its fresh tokens revoked and hears the sign-in
     * has expired, so one challenge never yields two sessions.
     */
    async completePendingSignIn(
        request: Request,
        response: Response,
        pending: BffLoadedPendingSignIn,
        session: AuthSession,
    ): Promise<Principal> {
        const narrowed = narrowIdentitySession(session);

        this.clearPendingCookie(response);

        if (!(await this.store.removePending(pending.pendingId))) {
            await this.identity
                .logout(narrowed.tokens.refreshToken, this.forwardedClient(request))
                .catch(() => undefined);

            throw new UnauthenticatedException('The sign-in has expired; sign in again', {
                reason: BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
            });
        }

        return this.startSession(request, response, narrowed);
    }

    /** Forgets the pending sign-in this browser carries, if any, and clears its cookie. */
    async dropPendingSignIn(request: Request, response: Response): Promise<void> {
        const pendingId = readSessionId(request.headers.cookie, pendingSignInCookieName(this.options.cookie));

        if (!pendingId) {
            return;
        }

        this.clearPendingCookie(response);
        await this.store.removePending(pendingId);
    }

    /**
     * What this BFF says about the browser behind it.
     *
     * The browser's `Accept-Language` goes along, so a service that writes an email for this
     * request (identity's confirmation after registering, above all) can write it in the reader's
     * language when the body names none.
     *
     * The address is `request.ip`, so it is only the browser's when this BFF's own `trust proxy`
     * is set for whatever stands in front of it. The IPv4-mapped prefix is dropped so one browser
     * is one address to identity, whichever socket family it arrived on.
     */
    forwardedClient(request: Request): BffForwardedClient {
        const origin = request.headers.origin;

        return {
            address: request.ip?.replace(/^::ffff:/, '') ?? null,
            userAgent: request.headers[HeaderKey.USER_AGENT] ?? null,
            origin: typeof origin === 'string' && origin.length > 0 ? origin : null,
            acceptLanguage: readAcceptLanguage(request.headers[HeaderKey.ACCEPT_LANGUAGE]),
            correlationId: this.correlationIdService.getCorrelationIdOrGenerate(),
        };
    }

    clearCookie(response: Response): void {
        response.append('Set-Cookie', serializeClearedSessionCookie(this.options.cookie));
    }

    private clearPendingCookie(response: Response): void {
        response.append('Set-Cookie', serializeClearedPendingSignInCookie(this.options.cookie));
    }

    /**
     * Whatever identity answered a sign-in with, started: a session, or a pending second step.
     *
     * A pending sign-in the browser already had is forgotten either way, since this one replaces
     * it. A challenge also ends the session the browser had, exactly as a completed sign-in
     * would: the person at the keyboard has said they are somebody else, and leaving the previous
     * person signed in while the second step waits would hand that session to whoever is there.
     */
    private async startSignIn(request: Request, response: Response, answer: LoginResult): Promise<BffSignInAnswer> {
        await this.dropPendingSignIn(request, response);

        if ('principal' in answer) {
            return this.startSession(request, response, answer);
        }

        await this.endBrowserSession(request, response);

        const pendingId = randomBytes(BFF_SESSION_ID_BYTES).toString('base64url');
        const record: BffPendingSignInRecord =
            'twoFactor' in answer
                ? { kind: 'challenge', ...answer.twoFactor }
                : { kind: 'enrollment', ...answer.twoFactorEnrollment };
        const ttlSeconds = pendingTtlSeconds(record.expiresAt);

        await this.store.createPending(pendingId, record, ttlSeconds);
        response.append('Set-Cookie', serializePendingSignInCookie(this.options.cookie, pendingId, ttlSeconds));

        return record.kind === 'challenge'
            ? { twoFactor: { methods: record.methods, expiresAt: record.expiresAt } }
            : { twoFactorEnrollment: { expiresAt: record.expiresAt } };
    }

    /** Removes the session the browser's cookie names, if any, without asking identity. */
    private async endBrowserSession(request: Request, response: Response): Promise<void> {
        const previous = readSessionId(request.headers.cookie, this.options.cookie.name);

        if (previous) {
            await this.store.remove(previous);
            this.clearCookie(response);
        }

        delete (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];
    }

    private async startSession(request: Request, response: Response, session: AuthSession): Promise<Principal> {
        const previous = readSessionId(request.headers.cookie, this.options.cookie.name);

        if (previous) {
            // The previous person's refresh token is not revoked here: a sign-in must not fail
            // because identity could not be reached a second time. Its record goes, so nothing
            // on this BFF can use it again, and it expires on its own at identity.
            await this.store.remove(previous);
        }

        const sessionId = randomBytes(BFF_SESSION_ID_BYTES).toString('base64url');
        const record: BffSessionRecord = {
            principal: session.principal,
            accessToken: session.tokens.accessToken,
            refreshToken: session.tokens.refreshToken,
            accessTokenExpiresAt: Date.now() + session.tokens.expiresInSeconds * 1_000,
            signedInAt: new Date().toISOString(),
        };

        await this.store.create(sessionId, record);
        response.append(
            'Set-Cookie',
            serializeSessionCookie(this.options.cookie, sessionId, this.options.sessionTtlSeconds),
        );
        this.remember(request, { sessionId, record });

        return session.principal;
    }

    private async endSession(request: Request, response: Response): Promise<void> {
        const loaded = (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];

        if (loaded) {
            await this.store.remove(loaded.sessionId);
            delete (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];
        }

        this.clearCookie(response);
    }

    /** The loaded record, refreshed first when its access token is inside the skew. */
    private async freshRecord(request: Request, session: BffLoadedSession): Promise<BffSessionRecord> {
        if (this.isFresh(session.record)) {
            return session.record;
        }

        return this.refresh(request, session.sessionId, session.record.accessToken);
    }

    private isFresh(record: BffSessionRecord): boolean {
        const skewMs = (this.options.refresh.skewSeconds ?? BFF_DEFAULT_REFRESH_SKEW_SECONDS) * 1_000;

        return record.accessTokenExpiresAt - skewMs > Date.now();
    }

    /**
     * Replaces the session's tokens, unless somebody already replaced `staleAccessToken`.
     * Concurrent callers in this process share one attempt, and each waits for it no longer than
     * `refresh.waitMs`; the attempt itself is never abandoned.
     */
    private async refresh(request: Request, sessionId: string, staleAccessToken: string): Promise<BffSessionRecord> {
        let attempt = this.refreshing.get(sessionId);

        if (!attempt) {
            attempt = this.refreshAcrossReplicas(request, sessionId, staleAccessToken).finally(() => {
                this.refreshing.delete(sessionId);
            });
            this.refreshing.set(sessionId, attempt);
        }

        const record = await this.withinWait(attempt);

        this.remember(request, { sessionId, record });

        return record;
    }

    private async withinWait(attempt: Promise<BffSessionRecord>): Promise<BffSessionRecord> {
        const waiting = new AbortController();

        try {
            return await Promise.race([attempt, this.refuseAfterWait(waiting.signal)]);
        } finally {
            waiting.abort();
        }
    }

    private async refuseAfterWait(signal: AbortSignal): Promise<never> {
        await sleep(this.options.refresh.waitMs, undefined, { signal });

        throw this.refreshTooSlow();
    }

    private refreshTooSlow(): ServiceUnavailableException {
        return new ServiceUnavailableException('The session could not be refreshed in time', {
            reason: 'session-refresh',
        });
    }

    private async refreshAcrossReplicas(
        request: Request,
        sessionId: string,
        staleAccessToken: string,
    ): Promise<BffSessionRecord> {
        // Requests join this attempt at any moment and each counts its own wait, so it must not end
        // on the first one's. The lock it watches is gone by then, whatever became of its holder.
        const deadline = Date.now() + refreshLockTtlMs(this.options);

        for (;;) {
            const lock = await this.store.tryLockRefresh(sessionId);

            if (lock) {
                try {
                    return await this.refreshHoldingLock(request, sessionId, staleAccessToken);
                } finally {
                    await this.store.releaseRefreshLock(lock);
                }
            }

            // Another request holds the lock. Its result lands in the record, so that is what
            // is watched; the lock is tried again in case its holder died.
            const replaced = await this.replacedRecord(sessionId, staleAccessToken);

            if (replaced) {
                return replaced;
            }

            if (Date.now() >= deadline) {
                throw this.refreshTooSlow();
            }

            await sleep(BFF_REFRESH_POLL_INTERVAL_MS);
        }
    }

    private async refreshHoldingLock(
        request: Request,
        sessionId: string,
        staleAccessToken: string,
    ): Promise<BffSessionRecord> {
        // Read again under the lock: the previous holder may have refreshed while this request
        // waited, and the refresh token read before waiting is then already spent.
        const current = await this.store.read(sessionId);

        if (!current) {
            throw new UnauthenticatedException('The session has ended');
        }

        if (current.accessToken !== staleAccessToken && this.isFresh(current)) {
            return current;
        }

        // Read now: the request may be answered, and its socket gone, before identity is.
        const client = this.forwardedClient(request);
        const tokens = await this.identity.refresh(current.refreshToken, client);

        if (tokens === ENROLLMENT_REQUIRED) {
            // The workspace has required two-factor since this person signed in with a password
            // alone. Their session is over; the reason tells the page to say why, and the next
            // sign-in answers the enrollment.
            await this.store.remove(sessionId);
            delete (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];

            throw new UnauthenticatedException('This workspace now requires two-factor; sign in to set it up', {
                reason: TWO_FACTOR_ENROLLMENT_REQUIRED_REASON,
            });
        }

        if (tokens === REJECTED) {
            // Spent, revoked or expired: nothing can save this session. If identity saw a replay
            // it has already revoked every token the person holds, and this record is one of them.
            await this.store.remove(sessionId);
            delete (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY];
            this.logger.warn({ message: 'Identity refused a session refresh token; the session is ended' });

            throw new UnauthenticatedException('The session has ended');
        }

        const record: BffSessionRecord = {
            ...current,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessTokenExpiresAt: Date.now() + tokens.expiresInSeconds * 1_000,
        };

        if (!(await this.store.replace(sessionId, record))) {
            // Signed out while the refresh was in flight. The new pair is revoked rather than
            // left alive with nobody holding it.
            await this.identity.logout(tokens.refreshToken, client).catch(() => undefined);

            throw new UnauthenticatedException('The session has ended');
        }

        return record;
    }

    /** The stored record, if it no longer holds `staleAccessToken` and is fresh. */
    private async replacedRecord(sessionId: string, staleAccessToken: string): Promise<Maybe<BffSessionRecord>> {
        const record = await this.store.read(sessionId);

        if (!record) {
            throw new UnauthenticatedException('The session has ended');
        }

        return record.accessToken !== staleAccessToken && this.isFresh(record) ? record : null;
    }

    private remember(request: Request, session: BffLoadedSession): BffLoadedSession {
        (request as BffRequest)[BFF_SESSION_REQUEST_PROPERTY] = session;

        return session;
    }
}

/**
 * How long a pending sign-in is kept: until identity's `expiresAt`, within bounds, so a clock
 * disagreement neither drops a challenge identity still honours nor keeps one for long.
 */
const pendingTtlSeconds = (expiresAt: string): number => {
    const seconds = Math.ceil((Date.parse(expiresAt) - Date.now()) / 1_000);

    if (!Number.isFinite(seconds)) {
        return BFF_PENDING_SIGN_IN_MIN_SECONDS;
    }

    return Math.min(BFF_PENDING_SIGN_IN_MAX_SECONDS, Math.max(BFF_PENDING_SIGN_IN_MIN_SECONDS, seconds));
};

/** Identity unreachable (503) or failing (502), as opposed to answering: a refusal is never an outage. */
const isIdentityOutage = (error: unknown): error is ServiceUnavailableException | ExternalServiceException =>
    error instanceof ServiceUnavailableException || error instanceof ExternalServiceException;

/** The longest `Accept-Language` passed on: a real browser sends a few dozen bytes, and a header is no place for more. */
const ACCEPT_LANGUAGE_MAX_LENGTH = 256;

/** The browser's `Accept-Language`, or null when it sent none, an empty one, or one too long to be a browser's. */
const readAcceptLanguage = (header: string | undefined): Maybe<string> => {
    const value = header?.trim();

    return value && value.length <= ACCEPT_LANGUAGE_MAX_LENGTH ? value : null;
};
