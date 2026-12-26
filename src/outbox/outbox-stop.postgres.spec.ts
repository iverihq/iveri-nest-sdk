import { randomUUID } from 'node:crypto';

import type { UUID } from '@iveri/contracts';
import { Injectable, Module, type INestApplication, type OnModuleDestroy } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, Entity } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import { e2eGlobalSetup } from '../e2e/index.js';
import { HealthModule } from '../health/index.js';

import { OutboxEventStatus } from './outbox-event-status.enum.js';
import { OutboxEventEntity } from './outbox-event.entity.js';
import { OutboxEventRepository } from './outbox-event.repository.js';
import { OutboxProcessor } from './outbox.processor.js';

@Entity({ name: 'letter' })
class LetterEntity extends OutboxEventEntity {}

class LetterRepository extends OutboxEventRepository<LetterEntity> {
    constructor(dataSource: DataSource) {
        super(dataSource, LetterEntity, 'letter');
    }
}

const TENANT_ID: UUID = randomUUID();

/** What the provider was given, and the moment it answers the letter in hand. */
let sent: UUID[];
let answer: () => void;
let dataSource: DataSource;

/** As every service writes it: `stop()` in `onModuleDestroy`, and nothing about waiting. */
@Injectable()
class LetterProcessor implements OnModuleDestroy {
    readonly processor = new OutboxProcessor<LetterEntity>({
        name: 'Letter',
        repository: new LetterRepository(dataSource),
        logger: { warn: vi.fn(), error: vi.fn() },
        config: () => ({
            isEnabled: true,
            pollIntervalMs: 60_000,
            batchSize: 10,
            claimTimeoutMs: 60_000,
            maxAttempts: 3,
            backoffBaseMs: 100,
            backoffMaxMs: 1_000,
        }),
        publish: async (event): Promise<void> => {
            sent.push(event.id);
            await new Promise<void>((resolve) => (answer = resolve));
        },
        isPermanentFailure: () => false,
    });

    onModuleDestroy(): void {
        this.processor.stop();
    }
}

@Module({ providers: [LetterProcessor] })
class LetterModule {}

describe('A server told to stop while it sends', () => {
    let teardown: () => Promise<void>;
    let app: INestApplication;

    const start = async (stopLimitMs?: number): Promise<LetterProcessor> => {
        const moduleRef = await Test.createTestingModule({
            imports: [HealthModule.forRoot({ stopLimitMs }), LetterModule],
        }).compile();

        app = moduleRef.createNestApplication({ logger: false });
        await app.listen(0, '127.0.0.1');

        return app.get(LetterProcessor);
    };

    const letters = (): Promise<LetterEntity[]> =>
        dataSource.getRepository(LetterEntity).find({ order: { nextAttemptAt: 'ASC' } });

    beforeAll(async () => {
        const provided = new Map<string, unknown>();

        teardown = await e2eGlobalSetup({ database: 'sdk_outbox_test', migrations: [] })({
            provide: (key: string, value: unknown) => provided.set(key, value),
        } as unknown as TestProject);
        dataSource = await new DataSource({
            type: 'postgres',
            url: provided.get('iveriE2eDatabaseUrl') as string,
            entities: [LetterEntity],
            synchronize: true,
        }).initialize();
    });

    beforeEach(async () => {
        sent = [];
        await dataSource.getRepository(LetterEntity).clear();
        await dataSource.query(
            `INSERT INTO letter (tenant_id, aggregate_id, aggregate_version, correlation_id, next_attempt_at)
             SELECT $1, gen_random_uuid(), 1, 'stop', NOW() - (4 - n) * INTERVAL '1 minute' FROM generate_series(1, 3) n`,
            [TENANT_ID],
        );
    });

    afterEach(async () => {
        answer();
        await app.close();
    });

    afterAll(async () => {
        await dataSource.destroy();
        await teardown();
    });

    it('writes down what it sent before the stop ends, and the next server sends each of the others once', async () => {
        const [first, second, third] = await letters();
        const old = await start();
        const cycle = old.processor.runCycle();

        await vi.waitFor(() => expect(sent).toEqual([first?.id]));

        let hasEnded = false;
        const stopped = app.close().then(() => (hasEnded = true));

        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(hasEnded).toBe(false);

        answer();
        await stopped;

        // No wait for the cycle here: once the stop is over, everything has to be in the table.
        expect(
            (await letters()).map(({ status, claimToken, attemptCount }) => ({ status, claimToken, attemptCount })),
        ).toEqual([
            { status: OutboxEventStatus.PENDING, claimToken: null, attemptCount: 0 },
            { status: OutboxEventStatus.PENDING, claimToken: null, attemptCount: 0 },
            { status: OutboxEventStatus.PUBLISHED, claimToken: null, attemptCount: 0 },
        ]);
        await cycle;

        const next = await start();
        const rest = next.processor.runCycle();

        await vi.waitFor(() => expect(sent).toHaveLength(2));
        answer();
        await vi.waitFor(() => expect(sent).toHaveLength(3));
        answer();

        await expect(rest).resolves.toBe(2);
        expect(sent).toEqual([first?.id, second?.id, third?.id]);
    });

    it('does not wait for ever: a provider that never answers ends with the limit', async () => {
        const old = await start(200);
        const cycle = old.processor.runCycle();

        await vi.waitFor(() => expect(sent).toHaveLength(1));

        const begun = Date.now();

        await app.close();
        expect(Date.now() - begun).toBeLessThan(2_000);

        answer();
        await cycle;
    });
});
