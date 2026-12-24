import { createHash, randomUUID } from 'node:crypto';

import type { Maybe } from '@iveri/contracts';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { ServiceUnavailableException } from '../exception/service-unavailable.exception.js';
import { RedisService } from '../redis/redis.service.js';

import type { BffPendingSignInRecord } from './bff-pending-sign-in.interface.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { refreshLockTtlMs } from './bff-session-options.util.js';
import type { BffSessionRecord } from './bff-session-record.interface.js';
import { BFF_RELEASE_LOCK_SCRIPT, BFF_SESSION_MODULE_OPTIONS } from './bff.constant.js';

/** A held refresh lock: the key and the token only its holder knows. */
export interface BffRefreshLock {
    key: string;
    token: string;
}

/**
 * Session records and the per-session refresh lock, in Redis.
 *
 * **It fails closed, the opposite of the rate limiter.** The limiter bounds resource use and
 * authorizes nothing, so a Redis it cannot reach lets traffic through. This store is the
 * authorization: a record it cannot read is a session it cannot vouch for, so every failure is a
 * 503 and never "signed in", and never "signed out" either (a 401 would make the browser drop a
 * session that is still good the moment Redis comes back).
 *
 * Keys are `<namespace>:bff:session:{<sha256 of the id>}`, and the lock is the same key with
 * `:refresh-lock` after it. The id is hashed because it is a live credential and Redis keys turn
 * up in `MONITOR`, `SLOWLOG` and `--bigkeys`; the braces put a record and its lock in one cluster
 * slot.
 */
@Injectable()
export class BffSessionStore implements OnModuleInit {
    private readonly logger = new Logger(BffSessionStore.name);

    constructor(
        @Inject(BFF_SESSION_MODULE_OPTIONS) private readonly options: BffSessionModuleOptions,
        private readonly redisService: RedisService,
    ) {}

    /**
     * Refuses to start without Redis. A browser BFF with nowhere to keep sessions can sign nobody
     * in, and finding that out on the first sign-in is later than it needs to be.
     */
    onModuleInit(): void {
        if (!this.redisService.isConfigured()) {
            throw new Error('BffSessionModule needs Redis: configure RedisModule with a URL');
        }
    }

    /** The Redis key of a session, from its id. */
    keyOf(sessionId: string): string {
        const digest = createHash('sha256').update(sessionId).digest('base64url');

        return `${this.options.namespace}:bff:session:{${digest}}`;
    }

    async read(sessionId: string): Promise<Maybe<BffSessionRecord>> {
        const key = this.keyOf(sessionId);
        const raw = await this.run((client) => client.get(key));

        if (raw === null) {
            return null;
        }

        const record = parseRecord(raw);

        if (!record) {
            // Not a record this module wrote. Removing it is safer than trusting any of it, and
            // the person simply signs in again.
            this.logger.warn({ message: 'Discarded an unreadable session record' });
            await this.remove(sessionId);
        }

        return record;
    }

    /** Writes a new session, with its whole lifetime. */
    async create(sessionId: string, record: BffSessionRecord): Promise<void> {
        const key = this.keyOf(sessionId);

        await this.run((client) => client.set(key, JSON.stringify(record), 'EX', this.options.sessionTtlSeconds));
    }

    /**
     * Replaces a session's tokens, **keeping its remaining lifetime** (the session is absolute
     * from sign-in). `XX` so a refresh that finishes after a sign-out cannot bring the record
     * back. Answers whether a record was there to replace.
     */
    async replace(sessionId: string, record: BffSessionRecord): Promise<boolean> {
        const key = this.keyOf(sessionId);
        const result = await this.run((client) => client.set(key, JSON.stringify(record), 'KEEPTTL', 'XX'));

        return result === 'OK';
    }

    /** Seconds the session has left, for the cookie's `Max-Age`; 0 when it is gone. */
    async remainingSeconds(sessionId: string): Promise<number> {
        const key = this.keyOf(sessionId);
        const ttl = await this.run((client) => client.ttl(key));

        return Math.max(0, ttl);
    }

    async remove(sessionId: string): Promise<void> {
        const key = this.keyOf(sessionId);

        await this.run((client) => client.del(key));
    }

    /** The Redis key of a pending sign-in, from the id its pre-session cookie carries. */
    keyOfPending(pendingId: string): string {
        const digest = createHash('sha256').update(pendingId).digest('base64url');

        return `${this.options.namespace}:bff:pending-sign-in:{${digest}}`;
    }

    /** Writes a sign-in waiting for its second step, living exactly `ttlSeconds`. */
    async createPending(pendingId: string, record: BffPendingSignInRecord, ttlSeconds: number): Promise<void> {
        const key = this.keyOfPending(pendingId);

        await this.run((client) => client.set(key, JSON.stringify(record), 'EX', Math.max(1, Math.floor(ttlSeconds))));
    }

    async readPending(pendingId: string): Promise<Maybe<BffPendingSignInRecord>> {
        const key = this.keyOfPending(pendingId);
        const raw = await this.run((client) => client.get(key));

        if (raw === null) {
            return null;
        }

        const record = parsePendingRecord(raw);

        if (!record) {
            this.logger.warn({ message: 'Discarded an unreadable pending sign-in' });
            await this.removePending(pendingId);
        }

        return record;
    }

    /**
     * Deletes a pending sign-in and answers **whether this call was the one that deleted it**.
     * That is what makes the second step single use: of two requests that both completed it at
     * identity, exactly one sees `true`, and the other's session is thrown away.
     */
    async removePending(pendingId: string): Promise<boolean> {
        const key = this.keyOfPending(pendingId);

        return (await this.run((client) => client.del(key))) === 1;
    }

    /**
     * Takes the session's refresh lock, or answers `null` when another request holds it.
     *
     * `SET NX PX` with a random token: one round trip, always with a TTL, so a replica that dies
     * mid-refresh cannot hold the session for ever.
     */
    async tryLockRefresh(sessionId: string): Promise<Maybe<BffRefreshLock>> {
        const lock = { key: `${this.keyOf(sessionId)}:refresh-lock`, token: randomUUID() };
        const result = await this.run((client) =>
            client.set(lock.key, lock.token, 'PX', refreshLockTtlMs(this.options), 'NX'),
        );

        return result === 'OK' ? lock : null;
    }

    /**
     * Releases a lock only if it is still this holder's. Never throws: the lock expires on its
     * own, and a failed release must not turn a successful refresh into an error.
     */
    async releaseRefreshLock(lock: BffRefreshLock): Promise<void> {
        try {
            await this.run((client) => client.eval(BFF_RELEASE_LOCK_SCRIPT, 1, lock.key, lock.token));
        } catch {
            this.logger.warn({ message: 'Could not release a session refresh lock; it will expire on its own' });
        }
    }

    private async run<T>(command: (client: Redis) => Promise<T>): Promise<T> {
        const client = this.redisService.getClient();

        if (!client) {
            throw new ServiceUnavailableException('The session store is not configured');
        }

        try {
            return await command(client);
        } catch (error: unknown) {
            this.logger.error({
                message: 'Session store unreachable',
                error: error instanceof Error ? error.message : 'unknown',
            });

            throw new ServiceUnavailableException('Sessions are unavailable right now', { reason: 'session-store' });
        }
    }
}

/** Narrows a stored value, so a record from another version or another writer is refused. */
const parseRecord = (raw: string): Maybe<BffSessionRecord> => {
    let value: unknown;

    try {
        value = JSON.parse(raw);
    } catch {
        return null;
    }

    if (typeof value !== 'object' || value === null) {
        return null;
    }

    const { principal, accessToken, refreshToken, accessTokenExpiresAt, signedInAt } = value as Record<string, unknown>;

    if (
        typeof principal !== 'object' ||
        principal === null ||
        typeof accessToken !== 'string' ||
        typeof refreshToken !== 'string' ||
        typeof accessTokenExpiresAt !== 'number' ||
        typeof signedInAt !== 'string'
    ) {
        return null;
    }

    return value as BffSessionRecord;
};

/** Narrows a stored pending sign-in, so nothing another writer left is trusted. */
const parsePendingRecord = (raw: string): Maybe<BffPendingSignInRecord> => {
    let value: unknown;

    try {
        value = JSON.parse(raw);
    } catch {
        return null;
    }

    if (typeof value !== 'object' || value === null) {
        return null;
    }

    const record = value as Record<string, unknown>;

    if (typeof record.expiresAt !== 'string') {
        return null;
    }

    if (
        record.kind === 'challenge' &&
        typeof record.challengeId === 'string' &&
        Array.isArray(record.methods) &&
        record.methods.every((method) => typeof method === 'string')
    ) {
        return value as BffPendingSignInRecord;
    }

    if (record.kind === 'enrollment' && typeof record.enrollmentToken === 'string') {
        return value as BffPendingSignInRecord;
    }

    return null;
};
