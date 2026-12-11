import type { Maybe } from '@iveri/contracts';

import { BFF_CSRF_HEADER_VALUE, BFF_SAFE_METHODS } from './bff.constant.js';

/** Why an unsafe request was refused, or `null` when it may proceed. */
export type BffCsrfRefusal = 'origin-missing' | 'origin-not-allowed' | 'csrf-header-missing';

/** What the CSRF check reads from a request. */
export interface BffCsrfRequest {
    method: string;
    origin: Maybe<string>;
    referer: Maybe<string>;
    csrfHeader: Maybe<string>;
}

/**
 * The CSRF decision for one request: an origin allowlist **and** a required custom header.
 *
 * - **The origin** must be in the list. Every current browser sends `Origin` on a POST, PUT, PATCH
 *   or DELETE, same-origin included; where a privacy setting strips it, the `Referer`'s origin
 *   stands in. **Neither present is a refusal**, not a pass: a browser request without both is
 *   one this guard cannot vouch for, and a non-browser client has no cookie to protect.
 * - **The header** (`X-Iveri-Csrf: 1`) is the second, independent line. A page on another origin
 *   cannot add a custom header without a CORS preflight, which this BFF's CORS list refuses, and a
 *   plain HTML form cannot add one at all. It also covers the case the origin check alone does not:
 *   two hosts of one registrable domain are the same *site*, so `SameSite=Lax` lets a sibling
 *   subdomain's form carry the cookie.
 *
 * Safe methods pass: they change nothing, and a GET that did would be the bug to fix.
 */
export const decideCsrf = (request: BffCsrfRequest, allowedOrigins: readonly string[]): Maybe<BffCsrfRefusal> => {
    if (BFF_SAFE_METHODS.includes(request.method.toUpperCase())) {
        return null;
    }

    const origin = request.origin ?? originOf(request.referer);

    if (!origin) {
        return 'origin-missing';
    }

    if (!allowedOrigins.includes(origin)) {
        return 'origin-not-allowed';
    }

    if (request.csrfHeader !== BFF_CSRF_HEADER_VALUE) {
        return 'csrf-header-missing';
    }

    return null;
};

/** `scheme://host[:port]` of a URL, or `null`. `null` is also what a sandboxed page sends as Origin. */
const originOf = (url: Maybe<string>): Maybe<string> => {
    if (!url) {
        return null;
    }

    try {
        const { origin } = new URL(url);

        return origin === 'null' ? null : origin;
    } catch {
        return null;
    }
};
