import type { Maybe } from '@iveri/contracts';

import type { BffSessionCookieOptions } from './bff-session-module-options.interface.js';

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
