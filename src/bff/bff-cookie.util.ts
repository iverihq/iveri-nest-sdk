import type { Maybe } from '@iveri/contracts';

import type { BffSessionCookieOptions } from './bff-session-module-options.interface.js';
import { BFF_PENDING_SIGN_IN_COOKIE_SUFFIX } from './bff.constant.js';

/** A session id is base64url of 32 random bytes: 43 characters from this alphabet. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The `Set-Cookie` value that hands the browser its session id.
 *
 * - **`HttpOnly`** — no script on the page can read it, which is the reason the tokens live on
 *   the server at all.
 * - **`SameSite=Lax`** — a cross-site subrequest or form POST does not carry it, while following
 *   a link to the site still arrives signed in. `Strict` would sign people out of every link from
 *   an email. Lax is a floor under the CSRF guard, not a replacement for it: two subdomains of
 *   one registrable domain are the same site.
 * - **`Path=/`**, **no `Domain`** — the cookie goes back only to the host that set it.
 * - **`Max-Age`**, so it lasts as long as the server-side record and not merely until the
 *   browser closes.
 *
 * Written by hand rather than through `cookie-parser` or Express's `res.cookie`, so the entry
 * point needs no extra peer and every attribute is visible in one place.
 */
export const serializeSessionCookie = (
    options: BffSessionCookieOptions,
    sessionId: string,
    maxAgeSeconds: number,
): string =>
    [
        `${options.name}=${sessionId}`,
        'Path=/',
        `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
        'HttpOnly',
        'SameSite=Lax',
        ...(options.secure ? ['Secure'] : []),
    ].join('; ');

/** The name of the pre-session cookie, from the session cookie's: `gym_web` → `gym_web_2fa`. */
export const pendingSignInCookieName = (options: BffSessionCookieOptions): string =>
    `${options.name}${BFF_PENDING_SIGN_IN_COOKIE_SUFFIX}`;

/**
 * The `Set-Cookie` value for a sign-in waiting for its second step: the session cookie's flags,
 * but **`SameSite=Strict`** and only as long as identity's challenge lasts.
 *
 * Strict costs nothing here: the second step is always a request from this BFF's own page, never
 * a link someone follows, so no legitimate request is cross-site. It names a pending sign-in, not
 * a session, and is useless once the second step completes or the challenge ends.
 */
export const serializePendingSignInCookie = (
    options: BffSessionCookieOptions,
    pendingId: string,
    maxAgeSeconds: number,
): string =>
    [
        `${pendingSignInCookieName(options)}=${pendingId}`,
        'Path=/',
        `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
        'HttpOnly',
        'SameSite=Strict',
        ...(options.secure ? ['Secure'] : []),
    ].join('; ');

/** The `Set-Cookie` value that makes the browser forget a pending sign-in. */
export const serializeClearedPendingSignInCookie = (options: BffSessionCookieOptions): string =>
    serializePendingSignInCookie(options, '', 0);

/** The `Set-Cookie` value that makes the browser forget its session id. */
export const serializeClearedSessionCookie = (options: BffSessionCookieOptions): string =>
    serializeSessionCookie(options, '', 0);

/**
 * The session id from a `Cookie` header, or `null`.
 *
 * Anything that is not the exact shape this module mints is treated as absent, so a forged or
 * truncated value never reaches Redis as a key.
 */
export const readSessionId = (cookieHeader: Maybe<string | string[]>, name: string): Maybe<string> => {
    const header = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;

    if (!header) {
        return null;
    }

    for (const part of header.split(';')) {
        const separator = part.indexOf('=');

        if (separator === -1 || part.slice(0, separator).trim() !== name) {
            continue;
        }

        const value = part.slice(separator + 1).trim();

        return SESSION_ID_PATTERN.test(value) ? value : null;
    }

    return null;
};
