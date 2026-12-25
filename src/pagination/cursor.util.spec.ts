import { describe, expect, it } from 'vitest';

import { decodeCursor, encodeCursor } from './cursor.util.js';

const ID = '3f2b8c1a-1111-4222-8333-444455556666';

describe('cursors', () => {
    it.each(['2026-11-10 17:51:25.123456+00', '2026-11-10 17:51:25+00', '2026-11-10 21:51:25.1+04'])(
        'carries %s as Postgres printed it',
        (timestamp) => {
            expect(decodeCursor(encodeCursor({ timestamp, id: ID }))).toEqual({ timestamp, id: ID });
        },
    );

    it('still reads the ISO time of an older cursor', () => {
        const position = { timestamp: '2026-11-10T17:51:25.123Z', id: ID };

        expect(decodeCursor(encodeCursor(position))).toEqual(position);
    });

    it('refuses what is not a cursor', () => {
        expect(decodeCursor('not-a-cursor')).toBeNull();
    });

    it.each(['yesterday', '2026-13-10 17:51:25+00'])('refuses the time %s', (timestamp) => {
        expect(decodeCursor(encodeCursor({ timestamp, id: ID }))).toBeNull();
    });

    it('refuses an id that is not one, since it reaches a query', () => {
        const forged = Buffer.from(`2026-11-10 17:51:25+00|1' OR '1'='1`).toString('base64url');

        expect(decodeCursor(forged)).toBeNull();
    });
});
