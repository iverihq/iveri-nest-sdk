import { describe, expect, it } from 'vitest';

import { readSessionId, serializeClearedSessionCookie, serializeSessionCookie } from './bff-cookie.util.js';

const SESSION_ID = 'a'.repeat(43);

describe('serializeSessionCookie', () => {
    it('sets every attribute a session cookie needs', () => {
        const cookie = serializeSessionCookie({ name: '__Host-gym_web', secure: true }, SESSION_ID, 3600);

        expect(cookie.split('; ')).toEqual([
            `__Host-gym_web=${SESSION_ID}`,
            'Path=/',
            'Max-Age=3600',
            'HttpOnly',
            'SameSite=Lax',
            'Secure',
        ]);
    });

    it('leaves Secure off only when told to, for a local http stack', () => {
        const cookie = serializeSessionCookie({ name: 'gym_web', secure: false }, SESSION_ID, 3600);

        expect(cookie).not.toContain('Secure');
        expect(cookie).toContain('HttpOnly');
        expect(cookie).toContain('SameSite=Lax');
    });

    it('never sets a Domain, so a sibling subdomain does not receive it', () => {
        expect(serializeSessionCookie({ name: 'gym_web', secure: true }, SESSION_ID, 60)).not.toMatch(/domain/i);
    });

    it('clears with an empty value and Max-Age=0, keeping the attributes the browser matches on', () => {
        expect(serializeClearedSessionCookie({ name: 'gym_web', secure: true })).toBe(
            'gym_web=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure',
        );
    });
});

describe('readSessionId', () => {
    it('finds the cookie among others', () => {
        expect(readSessionId(`theme=dark; gym_web=${SESSION_ID}; lang=ka`, 'gym_web')).toBe(SESSION_ID);
    });

    it('does not match a cookie whose name only ends with the configured one', () => {
        expect(readSessionId(`x_gym_web=${SESSION_ID}`, 'gym_web')).toBeNull();
    });

    it('treats a value of the wrong shape as absent, so it never becomes a Redis key', () => {
        expect(readSessionId('gym_web=short', 'gym_web')).toBeNull();
        expect(readSessionId(`gym_web=${'a'.repeat(42)}*`, 'gym_web')).toBeNull();
    });

    it('answers null with no header', () => {
        expect(readSessionId(undefined, 'gym_web')).toBeNull();
    });
});
