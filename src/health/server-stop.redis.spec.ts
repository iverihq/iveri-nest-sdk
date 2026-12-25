import { once } from 'node:events';
import { get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { E2E_REDIS_IMAGE } from '../e2e/e2e.constant.js';
import { RedisModule } from '../redis/redis.module.js';
import { RedisService } from '../redis/redis.service.js';

import { HealthModule } from './health.module.js';

let isAsked = false;
let goOn: () => void = () => undefined;
const stopHasBegun = new Promise<void>((resolve) => {
    goOn = resolve;
});

@Controller()
class CounterController {
    constructor(private readonly redisService: RedisService) {}

    /** Turns to Redis only once the stop is well under way, as a request in its last second does. */
    @Get('count')
    async count(): Promise<number> {
        isAsked = true;
        await stopHasBegun;

        return (await this.redisService.getClient()?.incr('server-stop:count')) ?? 0;
    }
}

describe('A request still open when the server is told to stop', () => {
    let redis: StartedRedisContainer;
    let app: INestApplication;

    beforeAll(async () => {
        redis = await new RedisContainer(E2E_REDIS_IMAGE).start();
        const moduleRef = await Test.createTestingModule({
            imports: [
                RedisModule.forRootAsync({
                    useFactory: () => ({ url: redis.getConnectionUrl(), commandTimeoutMs: 1_000 }),
                }),
                HealthModule.forRoot(),
            ],
            controllers: [CounterController],
        }).compile();

        app = moduleRef.createNestApplication({ logger: false });
        await app.listen(0, '127.0.0.1');
    });

    afterAll(async () => {
        await redis.stop();
    });

    it('still has Redis for its answer, and Redis closes after it', async () => {
        const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
        const answered = once(get({ host: '127.0.0.1', port, path: '/count' }), 'response');

        await expect.poll(() => isAsked).toBe(true);
        const stopped = app.close();

        await new Promise((resolve) => setTimeout(resolve, 200));
        goOn();

        const [response] = (await answered) as [IncomingMessage];

        response.resume();
        await stopped;

        expect(response.statusCode).toBe(200);
        await expect.poll(() => app.get(RedisService).getClient()?.status).toBe('end');
    });
});
