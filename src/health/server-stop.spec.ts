import { once } from 'node:events';
import { Agent, get, request, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

import { Controller, Get, Module, type BeforeApplicationShutdown, Res } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HealthModule, type HealthModuleOptions } from './health.module.js';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What the routes below wait for, so a test decides when an answer is ready and when the stop goes on. */
class Gate {
    private release: () => void = () => undefined;

    readonly opened = new Promise<void>((resolve) => {
        this.release = resolve;
    });

    open(): void {
        this.release();
    }
}

let answer: Gate;
let stopHook: Gate;
let handled = 0;

@Controller()
class WorkController {
    /** Takes a moment, as a database does, so that a stop always finds some of these open. */
    @Get('quick')
    async quick(): Promise<string> {
        handled += 1;
        await wait(5);

        return 'quick';
    }

    @Get('slow')
    async slow(): Promise<string> {
        handled += 1;
        await answer.opened;

        return 'slow';
    }

    @Get('stream')
    async stream(@Res() response: Response): Promise<void> {
        response.write('first,');
        await answer.opened;
        response.end('last');
    }
}

/** Still has something to finish when the stop begins, as a background job does. */
@Module({ controllers: [WorkController] })
class WorkModule implements BeforeApplicationShutdown {
    async beforeApplicationShutdown(): Promise<void> {
        await stopHook.opened;
    }
}

interface Answer {
    status: number | undefined;
    connection: string | undefined;
    body: string;
}

const read = async (response: IncomingMessage): Promise<Answer> => {
    let body = '';

    for await (const chunk of response) body += String(chunk);

    return { status: response.statusCode, connection: response.headers.connection, body };
};

describe('A server told to stop', () => {
    let app: NestExpressApplication;
    let port: number;
    let agent: Agent;

    const start = async (options?: HealthModuleOptions): Promise<void> => {
        const moduleRef = await Test.createTestingModule({
            imports: [HealthModule.forRoot(options), WorkModule],
        }).compile();

        app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
        await app.listen(0, '127.0.0.1');
        port = (app.getHttpServer().address() as AddressInfo).port;
    };

    const call = async (path: string, through: Agent = agent): Promise<Answer> => {
        const sent = get({ host: '127.0.0.1', port, path, agent: through });
        const [response] = (await once(sent, 'response')) as [IncomingMessage];

        return read(response);
    };

    /** Whether the stop finishes in time, without waiting for it for ever. */
    const endsWithin = (stopped: Promise<void>, ms: number): Promise<boolean> =>
        Promise.race([stopped.then(() => true), wait(ms).then(() => false)]);

    beforeEach(() => {
        answer = new Gate();
        stopHook = new Gate();
        stopHook.open();
        handled = 0;
        agent = new Agent({ keepAlive: true });
    });

    afterEach(async () => {
        answer.open();
        stopHook.open();
        agent.destroy();
        app.getHttpServer().closeAllConnections();
        await app.close();
    });

    it('answers what is open, says that the connection ends, and ends', async () => {
        await start();
        const open = call('/slow');

        await expect.poll(() => handled).toBe(1);
        const stopped = app.close();

        await wait(50);
        answer.open();

        expect(await open).toEqual({ status: 200, connection: 'close', body: 'slow' });
        expect(await endsWithin(stopped, 1_000)).toBe(true);
    });

    it('ends under callers that never pause, and loses no answer', async () => {
        await start();
        let answered = 0;
        const callers = Array.from({ length: 20 }, async () => {
            const own = new Agent({ keepAlive: true, maxSockets: 1 });

            try {
                for (;;) {
                    await call('/quick', own);
                    answered += 1;
                }
            } catch {
                own.destroy();
            }
        });

        await expect.poll(() => answered).toBeGreaterThan(200);

        const isStopped = await endsWithin(app.close(), 2_000);

        app.getHttpServer().closeAllConnections();
        await Promise.all(callers);

        expect(isStopped).toBe(true);
        expect(answered).toBe(handled);
    });

    it('is no longer ready from the moment the stop begins, and still alive', async () => {
        await start();
        expect(await call('/health/ready')).toMatchObject({ status: 200 });

        stopHook = new Gate();
        const stopped = app.close();

        await wait(50);
        const ready = await call('/health/ready');

        expect(ready.status).toBe(503);
        expect(JSON.parse(ready.body)).toMatchObject({
            status: 'not_ready',
            checks: [{ name: 'server', status: 'down', error: 'stopping' }],
        });
        expect(await call('/health/live')).toMatchObject({ status: 200, connection: 'close' });

        stopHook.open();
        await stopped;
    });

    it('sends a long answer that had begun to its end, then closes its connection', async () => {
        await start();
        const sent = get({ host: '127.0.0.1', port, path: '/stream', agent });
        const [response] = (await once(sent, 'response')) as [IncomingMessage];
        const stopped = app.close();

        await wait(100);
        answer.open();

        expect(await read(response)).toMatchObject({ status: 200, body: 'first,last' });
        expect(await endsWithin(stopped, 1_000)).toBe(true);
    });

    it('cuts an answer that outlasts the limit, so that the process still ends by itself', async () => {
        await start({ stopLimitMs: 200 });
        const open = call('/slow').then(
            () => 'answered',
            () => 'cut',
        );

        await expect.poll(() => handled).toBe(1);
        const stopped = app.close();

        await wait(100);
        expect(await endsWithin(stopped, 0)).toBe(false);
        expect(await endsWithin(stopped, 1_000)).toBe(true);
        expect(await open).toBe('cut');
    });

    it('leaves a websocket to whoever owns it, and cuts it at the limit when nobody closed it', async () => {
        await start({ stopLimitMs: 400 });
        const server = app.getHttpServer();

        server.on('upgrade', (_request: IncomingMessage, socket: Socket) => {
            socket.on('error', () => undefined);
            socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
            socket.pipe(socket);
        });

        const upgrade = request({
            host: '127.0.0.1',
            port,
            path: '/',
            headers: { connection: 'Upgrade', upgrade: 'echo' },
        }).end();
        const [, client] = (await once(upgrade, 'upgrade')) as [IncomingMessage, Socket];

        client.on('error', () => undefined);
        const stopped = app.close();

        await wait(100);
        client.write('still here');
        const [echoed] = (await once(client, 'data')) as [Buffer];

        expect(echoed.toString()).toBe('still here');
        expect(await endsWithin(stopped, 1_000)).toBe(true);
    });

    it('takes no new connection once the stop goes on', async () => {
        await start();
        const open = call('/slow');

        await expect.poll(() => handled).toBe(1);
        const stopped = app.close();

        await wait(50);
        const late = connect(port, '127.0.0.1');
        const [error] = (await once(late, 'error')) as [NodeJS.ErrnoException];

        expect(error.code).toBe('ECONNREFUSED');

        answer.open();
        await open;
        await stopped;
    });
});
