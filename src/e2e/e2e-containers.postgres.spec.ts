import { DataSource, type MigrationInterface, type QueryRunner } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestProject } from 'vitest/node';

import { escapeLike, foldedLikeSql, foldedSql } from '../search/index.js';

import { e2eGlobalSetup } from './e2e-containers.js';

class AddExhibition1700000000000 implements MigrationInterface {
    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
        await queryRunner.query(`CREATE TABLE exhibition (title text NOT NULL)`);
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE exhibition`);
    }
}

class AddExhibitionSearch1700000000001 implements MigrationInterface {
    transaction = false;

    async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `CREATE INDEX CONCURRENTLY idx_exhibition_title ON exhibition USING gin (${foldedSql('title')} gin_trgm_ops)`,
        );
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX CONCURRENTLY idx_exhibition_title`);
    }
}

describe('e2eGlobalSetup against a real Postgres', () => {
    let teardown: () => Promise<void>;
    let dataSource: DataSource;

    beforeAll(async () => {
        const provided = new Map<string, unknown>();
        const project = {
            provide: (key: string, value: unknown) => provided.set(key, value),
        } as unknown as TestProject;

        teardown = await e2eGlobalSetup({
            database: 'sdk_test',
            // The second one is refused outright unless each migration has a transaction of its own.
            migrations: [AddExhibition1700000000000, AddExhibitionSearch1700000000001],
        })(project);
        dataSource = await new DataSource({
            type: 'postgres',
            url: provided.get('iveriE2eDatabaseUrl') as string,
        }).initialize();
        await dataSource.query(
            `INSERT INTO exhibition VALUES ('Выставка в Тбилиси'), ('გამოფენა თბილისში'), ('100% Wool')`,
        );
    });

    afterAll(async () => {
        await dataSource.destroy();
        await teardown();
    });

    const titles = async (condition: string, term: string): Promise<string[]> => {
        const rows = await dataSource.query<{ title: string }[]>(`SELECT title FROM exhibition WHERE ${condition}`, [
            `%${escapeLike(term)}%`,
        ]);

        return rows.map(({ title }) => title);
    };

    it('runs on the C locale, where ILIKE misses a Russian capital', async () => {
        expect(await titles('title ILIKE $1', 'выставка')).toEqual([]);
        expect(await titles('title ILIKE $1', 'wool')).toEqual(['100% Wool']);
    });

    it.each([
        ['выставка', 'Выставка в Тбилиси'],
        ['ВЫСТАВКА', 'Выставка в Тбилиси'],
        ['გამოფენა', 'გამოფენა თბილისში'],
        ['100% w', '100% Wool'],
    ])('finds %s through the folded search', async (term, title) => {
        expect(await titles(foldedLikeSql('title', '$1'), term)).toEqual([title]);
    });
});
