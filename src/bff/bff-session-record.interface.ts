import type { Principal } from '@iveri/contracts/identity';

/**
 * What a browser session holds, in Redis and nowhere else.
 *
 * **The browser never sees any of it** beyond the principal: the cookie carries only an opaque
 * id. That is the whole reason a browser BFF exists — a token in `localStorage` is readable by any
 * script on the page, and one in an httpOnly cookie is not.
 */
export interface BffSessionRecord {
    principal: Principal;

    accessToken: string;

    /** Rotated by identity on every refresh; the previous value stops working at once. */
    refreshToken: string;

    /** Epoch milliseconds at which {@link accessToken} expires. */
    accessTokenExpiresAt: number;

    /** When the person signed in, ISO 8601. */
    signedInAt: string;
}
