import { describe, expect, it } from 'vitest';

import { escapeLike, foldedLikeSql, foldedSql } from './folded.sql.js';

describe('escapeLike', () => {
    it.each([
        ['100%', '100\\%'],
        ['a_b', 'a\\_b'],
        ['a\\b', 'a\\\\b'],
        ['Выставка', 'Выставка'],
    ])('turns %s into %s', (text, escaped) => {
        expect(escapeLike(text)).toBe(escaped);
    });
});

describe('foldedSql', () => {
    it('names its own collation, so the database locale never decides', () => {
        expect(foldedSql("p.first_name || ' ' || p.last_name")).toBe(
            `lower((p.first_name || ' ' || p.last_name) COLLATE "und-x-icu")`,
        );
    });
});

describe('foldedLikeSql', () => {
    it('folds both sides the same way', () => {
        expect(foldedLikeSql('p.name', ':term')).toBe(`${foldedSql('p.name')} LIKE ${foldedSql(':term')} ESCAPE '\\'`);
    });
});
