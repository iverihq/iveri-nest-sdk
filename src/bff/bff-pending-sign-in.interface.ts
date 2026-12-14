import type { Principal } from '@iveri/contracts/identity';

import type { BFF_TWO_FACTOR_METHODS } from './bff.constant.js';

/** A second-step method: an authenticator code, an emailed code, or a recovery code. */
export type BffTwoFactorMethod = (typeof BFF_TWO_FACTOR_METHODS)[number];

/** Identity asked for a second step: the password was right, and a code must follow. */
export interface BffIdentityTwoFactorChallenge {
    twoFactor: {
        challengeId: string;
        methods: BffTwoFactorMethod[];
        expiresAt: string;
    };
}

/** Identity requires two-factor in this workspace and the person has none yet: set it up first. */
export interface BffIdentityTwoFactorEnrollment {
    twoFactorEnrollment: {
        enrollmentToken: string;
        expiresAt: string;
    };
}

/**
 * A sign-in waiting for its second step, **in Redis and nowhere else**: the challenge id or the
 * enrollment token is a credential identity issued to this BFF for this browser, and the browser
 * holds only an opaque id for it in an httpOnly cookie.
 */
export type BffPendingSignInRecord =
    | { kind: 'challenge'; challengeId: string; methods: BffTwoFactorMethod[]; expiresAt: string }
    | { kind: 'enrollment'; enrollmentToken: string; expiresAt: string };

/** What the browser hears when a sign-in needs a second step. No challenge id, no token. */
export interface BffTwoFactorRequired {
    twoFactor: { methods: BffTwoFactorMethod[]; expiresAt: string };
}

/** What the browser hears when the person must set up two-factor before signing in. */
export interface BffTwoFactorEnrollmentRequired {
    twoFactorEnrollment: { expiresAt: string };
}

/**
 * The answer to a sign-in, a registration or an accepted invitation: who signed in, or the step
 * still missing. A client tells them apart by the `twoFactor` and `twoFactorEnrollment` keys,
 * which a principal never has.
 */
export type BffSignInAnswer = Principal | BffTwoFactorRequired | BffTwoFactorEnrollmentRequired;

/** Confirming an authenticator during enrollment: the codes to keep, and who is now signed in. */
export interface BffTwoFactorEnrollmentConfirmed {
    recoveryCodes: string[];
    principal: Principal;
}

/** An identity answer relayed as it came: its 2xx status and its body. */
export interface BffRelayedAnswer {
    status: number;
    body: unknown;
}
