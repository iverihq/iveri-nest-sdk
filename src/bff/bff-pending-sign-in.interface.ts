import type { Principal, TwoFactorMethod } from '@iveri/contracts/identity';

/**
 * A sign-in waiting for its second step, **in Redis and nowhere else**: the challenge id or the
 * enrollment token is a credential identity issued to this BFF for this browser, and the browser
 * holds only an opaque id for it in an httpOnly cookie.
 */
export type BffPendingSignInRecord =
    | { kind: 'challenge'; challengeId: string; methods: TwoFactorMethod[]; expiresAt: string }
    | { kind: 'enrollment'; enrollmentToken: string; expiresAt: string };

/** What the browser hears when a sign-in needs a second step. No challenge id, no token. */
export interface BffTwoFactorRequired {
    twoFactor: { methods: TwoFactorMethod[]; expiresAt: string };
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

/**
 * Turning a method on while signing in: the recovery codes to show once, and who is now signed in.
 * An authenticator confirmed under an enrollment token signs the person in; email codes turned on
 * that way do not (`principal` null), and the next sign-in asks for an emailed code.
 */
export interface BffTwoFactorEnrollmentConfirmed {
    recoveryCodes: string[];
    principal: Principal;
}

/** Email codes turned on while signing in: the recovery codes, and a fresh sign-in to follow. */
export interface BffTwoFactorEnrollmentEmailEnabled {
    recoveryCodes: string[];
}

/** An identity answer relayed as it came: its 2xx status and its body. */
export interface BffRelayedAnswer {
    status: number;
    body: unknown;
}
