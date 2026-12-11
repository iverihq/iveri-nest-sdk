import { describe, expect, it } from 'vitest';

import { decideCsrf } from './bff-csrf.util.js';

const ALLOWED = ['https://gym.example.com', 'http://localhost:5192'];

const post = (overrides: Partial<Parameters<typeof decideCsrf>[0]> = {}): Parameters<typeof decideCsrf>[0] => ({
    method: 'POST',
    origin: 'https://gym.example.com',
    referer: null,
    csrfHeader: '1',
    ...overrides,
});

describe('decideCsrf', () => {
    it('accepts a POST from an allowed origin carrying the header', () => {
        expect(decideCsrf(post(), ALLOWED)).toBeNull();
    });

    it('refuses a cross-origin POST, header or not', () => {
        expect(decideCsrf(post({ origin: 'https://evil.example.com' }), ALLOWED)).toBe('origin-not-allowed');
        expect(decideCsrf(post({ origin: 'https://evil.example.com', csrfHeader: null }), ALLOWED)).toBe(
            'origin-not-allowed',
        );
    });

    it('refuses a near miss: another port, another scheme, a longer host', () => {
        expect(decideCsrf(post({ origin: 'http://localhost:51920' }), ALLOWED)).toBe('origin-not-allowed');
        expect(decideCsrf(post({ origin: 'http://gym.example.com' }), ALLOWED)).toBe('origin-not-allowed');
        expect(decideCsrf(post({ origin: 'https://gym.example.com.evil.example' }), ALLOWED)).toBe(
            'origin-not-allowed',
        );
    });

    it('refuses an allowed origin without the custom header, which a plain form cannot add', () => {
        expect(decideCsrf(post({ csrfHeader: null }), ALLOWED)).toBe('csrf-header-missing');
        expect(decideCsrf(post({ csrfHeader: 'true' }), ALLOWED)).toBe('csrf-header-missing');
    });

    it("falls back to the Referer's origin when Origin was stripped", () => {
        expect(
            decideCsrf(post({ origin: null, referer: 'https://gym.example.com/account?tab=2' }), ALLOWED),
        ).toBeNull();
        expect(decideCsrf(post({ origin: null, referer: 'https://evil.example.com/x' }), ALLOWED)).toBe(
            'origin-not-allowed',
        );
    });

    it('refuses an unsafe request with neither Origin nor Referer', () => {
        expect(decideCsrf(post({ origin: null }), ALLOWED)).toBe('origin-missing');
    });

    it('checks every unsafe method', () => {
        for (const method of ['PUT', 'PATCH', 'DELETE', 'post']) {
            expect(decideCsrf(post({ method, origin: 'https://evil.example.com' }), ALLOWED)).toBe(
                'origin-not-allowed',
            );
        }
    });

    it('lets a safe method through from anywhere', () => {
        expect(
            decideCsrf(post({ method: 'GET', origin: 'https://evil.example.com', csrfHeader: null }), ALLOWED),
        ).toBeNull();
    });
});
