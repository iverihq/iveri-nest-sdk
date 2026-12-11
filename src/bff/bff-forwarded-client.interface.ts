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

    correlationId: string;
}
