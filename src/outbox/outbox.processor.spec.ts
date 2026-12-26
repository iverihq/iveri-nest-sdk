import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { OutboxEventStatus } from './outbox-event-status.enum.js';
import type { OutboxEventEntity } from './outbox-event.entity.js';
import { OutboxProcessor, type OutboxProcessorConfig } from './outbox.processor.js';

const CONFIG: OutboxProcessorConfig = {
    isEnabled: true,
    pollIntervalMs: 1_000,
    batchSize: 10,
    claimTimeoutMs: 60_000,
    maxAttempts: 3,
    backoffBaseMs: 100,
    backoffMaxMs: 1_000,
};

const event = (overrides: Partial<OutboxEventEntity> = {}): OutboxEventEntity =>
    ({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        claimToken: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        status: OutboxEventStatus.PROCESSING,
        attemptCount: 0,
        ...overrides,
    }) as OutboxEventEntity;

const harness = (
    options: {
        batch?: OutboxEventEntity[];
        publish?: Mock;
        isPermanentFailure?: (error: unknown) => boolean;
        config?: () => OutboxProcessorConfig;
    } = {},
) => {
    const repository = {
        claimDueBatch: vi.fn().mockResolvedValue(options.batch ?? [event()]),
        markPublished: vi.fn().mockResolvedValue(true),
        recordFailure: vi.fn().mockResolvedValue(true),
        release: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const processor = new OutboxProcessor<OutboxEventEntity>({
        name: 'test',
        repository: repository,
        logger,
        config: options.config ?? ((): OutboxProcessorConfig => CONFIG),
        publish: options.publish ?? vi.fn().mockResolvedValue(undefined),
        isPermanentFailure: options.isPermanentFailure ?? ((): boolean => false),
    });

    return { processor, repository, logger };
};

describe('OutboxProcessor', () => {
    it('publishes each claimed row and completes it against its claim', async () => {
        const publish = vi.fn().mockResolvedValue(undefined);
        const { processor, repository } = harness({ publish });

        await expect(processor.runCycle()).resolves.toBe(1);

        expect(publish).toHaveBeenCalledTimes(1);
        expect(repository.markPublished).toHaveBeenCalledWith({
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            claimToken: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        });
    });

    it('does nothing when a cycle is already in progress', async () => {
        // Load-bearing for the e2e suites: a background interval landing inside a hand-driven
        // cycle would claim nothing and leave the assertion reading an untouched row.
        let release = (): void => undefined;
        const publish = vi.fn().mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));
        const { processor, repository } = harness({ publish });

        const first = processor.runCycle();
        await expect(processor.runCycle()).resolves.toBe(0);
        release();
        await first;

        expect(repository.claimDueBatch).toHaveBeenCalledTimes(1);
    });

    it('refuses an event with no lease instead of publishing it', async () => {
        // Nothing would constrain the terminal write, so a success could not be recorded and the
        // event would be published again on every cycle.
        const publish = vi.fn();
        const { processor, repository, logger } = harness({ batch: [event({ claimToken: null })], publish });

        await processor.runCycle();

        expect(publish).not.toHaveBeenCalled();
        expect(repository.markPublished).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalled();
    });

    it('refuses an event whose status is not processing', async () => {
        const publish = vi.fn();
        const { processor } = harness({ batch: [event({ status: OutboxEventStatus.PENDING })], publish });

        await processor.runCycle();

        expect(publish).not.toHaveBeenCalled();
    });

    it('reschedules a transient failure rather than dead-lettering it', async () => {
        const publish = vi.fn().mockRejectedValue(new Error('gateway down'));
        const { processor, repository, logger } = harness({ publish });

        await processor.runCycle();

        const failure = repository.recordFailure.mock.calls[0]?.[0] as {
            attemptCount: number;
            isDeadLetter: boolean;
            nextAttemptAt: Date | null;
            lastError: string;
        };
        expect(failure.isDeadLetter).toBe(false);
        expect(failure.attemptCount).toBe(1);
        expect(failure.nextAttemptAt).toBeInstanceOf(Date);
        expect(failure.lastError).toBe('gateway down');
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('dead-letters a permanent failure on the first attempt', async () => {
        // Four more attempts cannot fix a rejected payload, and they add load to a service that
        // has already said no.
        const publish = vi.fn().mockRejectedValue(new Error('rejected'));
        const { processor, repository, logger } = harness({ publish, isPermanentFailure: () => true });

        await processor.runCycle();

        const failure = repository.recordFailure.mock.calls[0]?.[0] as {
            isDeadLetter: boolean;
            nextAttemptAt: Date | null;
        };
        expect(failure.isDeadLetter).toBe(true);
        expect(failure.nextAttemptAt).toBeNull();
        expect(logger.warn).toHaveBeenCalled();
    });

    it('dead-letters once the attempt budget is spent', async () => {
        const publish = vi.fn().mockRejectedValue(new Error('still down'));
        const { processor, repository } = harness({ batch: [event({ attemptCount: 2 })], publish });

        await processor.runCycle();

        expect((repository.recordFailure.mock.calls[0]?.[0] as { isDeadLetter: boolean }).isDeadLetter).toBe(true);
    });

    it('records a reason even when something threw a non-Error', async () => {
        const publish = vi.fn().mockRejectedValue('a bare string');
        const { processor, repository } = harness({ publish });

        await processor.runCycle();

        expect((repository.recordFailure.mock.calls[0]?.[0] as { lastError: string }).lastError).toContain('test');
    });

    it('reads its config per cycle, so a test can change it after module init', async () => {
        const config = vi.fn().mockReturnValue(CONFIG);
        const { processor } = harness({ config });

        await processor.runCycle();
        await processor.runCycle();

        expect(config.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('arms no interval when the processor is switched off', () => {
        const { processor, repository } = harness({ config: () => ({ ...CONFIG, isEnabled: false }) });

        processor.start();
        processor.stop();

        expect(repository.claimDueBatch).not.toHaveBeenCalled();
    });

    describe('told to stop in the middle of a batch', () => {
        const batch = ['1', '2', '3'].map((digit) =>
            event({ id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${digit}` as OutboxEventEntity['id'] }),
        );

        it('finishes the event in its hands and gives the others back untried', async () => {
            const publish = vi.fn().mockImplementation(() => Promise.resolve(processor.stop()));
            const { processor, repository } = harness({ batch, publish });

            await expect(processor.runCycle()).resolves.toBe(1);

            expect(publish).toHaveBeenCalledTimes(1);
            expect(repository.markPublished).toHaveBeenCalledTimes(1);
            expect(repository.recordFailure).not.toHaveBeenCalled();
            expect(repository.release).toHaveBeenCalledExactlyOnceWith(batch.slice(1));
        });

        it('gives back a batch whose claim arrives after the stop', async () => {
            const publish = vi.fn();
            const { processor, repository } = harness({ batch, publish });
            const cycle = processor.runCycle();

            processor.stop();

            await expect(cycle).resolves.toBe(0);
            expect(publish).not.toHaveBeenCalled();
            expect(repository.release).toHaveBeenCalledExactlyOnceWith(batch);
        });

        it('still runs a cycle driven by hand afterwards, as the e2e suites do', async () => {
            const { processor, repository } = harness({ batch });

            processor.start();
            processor.stop();

            await expect(processor.runCycle()).resolves.toBe(3);
            expect(repository.release).not.toHaveBeenCalled();
        });
    });
});
