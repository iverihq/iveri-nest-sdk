/** The session cookie a browser BFF sets. */
export interface BffSessionCookieOptions {
    /**
     * The cookie's name, e.g. `gym_web_session`.
     *
     * A name starting `__Host-` is the strongest choice in production: the browser then refuses it
     * unless it is `Secure`, has `Path=/` and no `Domain`, so a sibling subdomain cannot plant or
     * shadow it. The module refuses to start with that prefix and `secure: false`.
     */
    name: string;

    /**
     * `Secure` on the cookie. **True everywhere but a local http stack**: a browser does not store
     * a `Secure` cookie set over plain http, so signing in on `http://localhost` would silently
     * fail with it on.
     */
    secure: boolean;
}

/** The refresh lock and its waiters. */
export interface BffRefreshOptions {
    /**
     * Seconds before the access token expires at which it is replaced. Default 30.
     *
     * A token valid when the decision is made can expire in flight, and the far end answers that
     * with a 401 on work that was fine.
     */
    skewSeconds?: number;

    /**
     * How long identity may take to answer a refresh. Default 30 000, at most 60 000, and never
     * below the module's `identityTimeoutMs`.
     *
     * Long on purpose, and **not what a browser waits**: that is `waitMs`. Identity commits the
     * rotation before it answers, so giving up on the answer leaves a spent token in the record.
     */
    identityTimeoutMs?: number;

    /**
     * The least the per-session refresh lock lives. **Must exceed the module's
     * `identityTimeoutMs`**, and the module refuses to start otherwise. The lock is held longer
     * than this whenever the refresh may take longer (see {@link refreshLockTtlMs}): one that
     * expires while its holder's refresh is still in flight lets a second replica send the same
     * refresh token, and identity revokes the whole chain on that replay, signing the person out
     * everywhere.
     */
    lockTtlMs: number;

    /**
     * How long a request waits for a refresh, its own or another request's, before answering 503.
     * The refresh carries on without it. Keep it below the idle timeout of the proxy in front.
     */
    waitMs: number;
}

/**
 * How a browser BFF keeps a person's session.
 *
 * Options rather than fixed environment names, like every other SDK module: each BFF reads these
 * from its own validated config class.
 */
export interface BffSessionModuleOptions {
    /**
     * Prefix of every Redis key, the BFF's own name: `gym-web-bff`. Two BFFs sharing a Redis must
     * not share sessions, since each holds tokens for its own client only.
     */
    namespace: string;

    /** `iveri-identity-api`'s base URL. A trailing slash is stripped. */
    identityApiUrl: string;

    /** How long one call to identity may take. */
    identityTimeoutMs: number;

    /**
     * How long a session lives from sign-in, in seconds, for both the cookie's `Max-Age` and the
     * Redis record. **Absolute, not sliding**: a refresh keeps the record's remaining lifetime.
     * Set it at or below identity's `REFRESH_TOKEN_TTL_DAYS`, or the record outlives the token it
     * holds and the person meets a 401 instead of a sign-in screen.
     */
    sessionTtlSeconds: number;

    cookie: BffSessionCookieOptions;

    refresh: BffRefreshOptions;

    /**
     * Origins allowed to make unsafe requests, exactly as a browser writes them:
     * `https://gym.example.com`, `http://localhost:5192`. **Never empty**: the module refuses to
     * start, because the only honest reading of an empty list for a CSRF check is "refuse
     * everything", and a BFF that refused every sign-in would be read as broken rather than safe.
     * Pass the same list to `enableCors`.
     */
    allowedOrigins: readonly string[];
}
