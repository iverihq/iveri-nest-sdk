import type { TwoFactorMethod } from '@iveri/contracts/identity';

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

/**
 * Default time identity is given to answer a refresh. Far above any answer seen (5.5 s on a busy
 * machine), because giving up on one is what costs the person every session they have.
 */
export const BFF_DEFAULT_REFRESH_IDENTITY_TIMEOUT_MS = 30_000;

/** The longest a refresh may be given: a session with no answer cannot be renewed until then. */
export const BFF_MAX_REFRESH_IDENTITY_TIMEOUT_MS = 60_000;

/** How much longer than the refresh itself its lock lives, for reading and writing the record. */
export const BFF_REFRESH_LOCK_MARGIN_MS = 5_000;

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

/**
 * Appended to the session cookie's name for the pre-session cookie that carries a sign-in waiting
 * for its second step: `gym_web` → `gym_web_2fa`. A `__Host-` session cookie therefore names a
 * `__Host-` pre-session cookie too, with the same guarantees.
 */
export const BFF_PENDING_SIGN_IN_COOKIE_SUFFIX = '_2fa';

/**
 * Bounds on how long a sign-in waits for its second step, in seconds. Identity's `expiresAt` is
 * the real limit; these keep a clock disagreement from either dropping a challenge identity still
 * honours (the floor) or keeping a credential in Redis longer than any challenge lasts (the cap).
 */
export const BFF_PENDING_SIGN_IN_MIN_SECONDS = 30;
export const BFF_PENDING_SIGN_IN_MAX_SECONDS = 1_800;

/**
 * The second-step methods identity offers, as plain strings for validation. Kept beside the
 * contracts' `TwoFactorMethod` rather than read from it at runtime, so a BFF on an older
 * `@iveri/contracts` still loads this entry point; `satisfies` fails the build if they disagree.
 */
export const BFF_TWO_FACTOR_METHODS = [
    'totp',
    'email',
    'recovery-code',
] as const satisfies readonly `${TwoFactorMethod}`[];

/**
 * Identity's refusal for a sign-in whose second step can no longer be completed, which the BFF
 * also answers when it holds no pending sign-in for the browser: one reason, one sentence.
 */
export const BFF_TWO_FACTOR_CHALLENGE_EXPIRED = 'two-factor-challenge-expired';

/** Identity's refusals after which the challenge is dead and the person starts again. */
export const BFF_TWO_FACTOR_TERMINAL_REFUSALS: readonly string[] = [
    BFF_TWO_FACTOR_CHALLENGE_EXPIRED,
    'two-factor-attempts-exhausted',
];
