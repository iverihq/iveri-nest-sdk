/** Injection token for the resolved {@link BffSessionModuleOptions}. */
export const BFF_SESSION_MODULE_OPTIONS = Symbol('BFF_SESSION_MODULE_OPTIONS');

/**
 * The header a browser BFF requires on every unsafe request, with the value `1`.
 *
 * A page on another origin cannot set a custom header on a cross-origin request without a CORS
 * preflight, and the BFF's CORS allowlist refuses that preflight. A plain HTML form cannot set
 * one at all. See {@link BffCsrfGuard}.
 */
export const BFF_CSRF_HEADER = 'x-iveri-csrf';

/** The only value {@link BFF_CSRF_HEADER} is accepted with. */
export const BFF_CSRF_HEADER_VALUE = '1';

/** Metadata key set by {@link SkipCsrf}. */
export const SKIP_CSRF_KEY = 'iveri:bff:skipCsrf';

/** Where {@link BffSessionGuard} leaves the session it loaded, for the rest of the request. */
export const BFF_SESSION_REQUEST_PROPERTY = 'iveriBffSession';

/** Bytes of randomness in a session id: 256 bits, the same as a refresh token. */
export const BFF_SESSION_ID_BYTES = 32;

/** Default seconds before an access token's expiry at which it is replaced. */
export const BFF_DEFAULT_REFRESH_SKEW_SECONDS = 30;

/** How often a request waiting on another replica's refresh looks at the record again. */
export const BFF_REFRESH_POLL_INTERVAL_MS = 50;

/** Methods that change nothing, and so need no CSRF check (RFC 9110 §9.2.1). */
export const BFF_SAFE_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/**
 * Compare-and-delete: the refresh lock is released only by the holder of its token.
 *
 * A plain `DEL` after a slow refresh could free a lock that expired and was taken by another
 * replica, which would then let a third send the same refresh token as the second.
 */
export const BFF_RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
return 0
`;
