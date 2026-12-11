import { ErrorCode } from '@iveri/contracts';
import { describe, expect, it } from 'vitest';

import { UpstreamRefusalException } from './upstream-refusal.exception.js';

describe('UpstreamRefusalException.fromResponse', () => {
    it('keeps the code, message and details the service sent', () => {
        const exception = UpstreamRefusalException.fromResponse(403, {
            success: false,
            error: { code: ErrorCode.FORBIDDEN, message: 'Wrong password', details: { reason: 'password-incorrect' } },
        });

        expect(exception.status).toBe(403);
        expect(exception.code).toBe(ErrorCode.FORBIDDEN);
        expect(exception.message).toBe('Wrong password');
        expect(exception.details).toEqual({ reason: 'password-incorrect' });
    });

    it('falls back to the status when the body is not an Iveri error', () => {
        const exception = UpstreamRefusalException.fromResponse(429, '<html>Too many</html>');

        expect(exception.code).toBe(ErrorCode.RATE_LIMIT_EXCEEDED);
        expect(exception.details).toBeUndefined();
    });

    it('does not pass on a code the contracts do not know', () => {
        expect(UpstreamRefusalException.fromResponse(404, { error: { code: 'TEAPOT' } }).code).toBe(
            ErrorCode.RESOURCE_NOT_FOUND,
        );
    });
});
