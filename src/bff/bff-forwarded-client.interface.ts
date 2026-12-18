import type { Maybe } from '@iveri/contracts';

/** What a BFF tells the services it calls about the browser behind it. */
export interface BffForwardedClient {
    /** The browser's address as this BFF sees it, after its own `trust proxy`. */
    address: Maybe<string>;

    userAgent: Maybe<string>;

    /**
     * The browser's `Origin`, already checked against the allowlist. Identity reads it to choose
     * which app a password-reset or confirmation link opens.
     */
    origin: Maybe<string>;

    /**
     * The browser's `Accept-Language`, as it sent it. Identity writes an email in a body's
     * `localeCode` first and in this header's first language otherwise, so a client that sends no
     * `localeCode` (registering, a reset) still gets the email in its reader's language rather than
     * English. Optional so a BFF that builds this object itself keeps compiling.
     */
    acceptLanguage?: Maybe<string>;

    correlationId: string;
}
