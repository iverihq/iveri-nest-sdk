import type { Response } from 'express';

import type { BffRelayedAnswer } from './bff-pending-sign-in.interface.js';

/**
 * Sends an identity answer to the browser with identity's own 2xx status, and `no-store`: a TOTP
 * secret, a QR code or recovery codes must never sit in a cache between the BFF and the page.
 */
export const sendRelayedAnswer = (response: Response, answer: BffRelayedAnswer): void => {
    response.setHeader('Cache-Control', 'no-store');

    if (answer.status === 204 || answer.body === undefined || answer.body === '') {
        response.status(answer.status).end();

        return;
    }

    response.status(answer.status).json(answer.body);
};
