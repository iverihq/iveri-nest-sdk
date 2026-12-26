import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import {
    Inject,
    Injectable,
    Logger,
    type BeforeApplicationShutdown,
    type OnApplicationBootstrap,
    type OnApplicationShutdown,
    type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { SERVER_STOP_LIMIT_MS } from './health.constant.js';
import { workInHandEnded } from './work-in-hand.util.js';

/**
 * Lets a server that was told to stop answer what is open, and then end.
 *
 * Closing a Node server refuses new connections and closes the idle ones, but a connection in use
 * stays open and takes the next request as if nothing had happened. A caller that never pauses
 * therefore keeps the process alive until the platform kills it, in the middle of an answer. From
 * the moment the stop begins:
 *
 * - every answer carries `Connection: close`, so its connection takes no further request;
 * - readiness is 503, for a load balancer asking over a connection it already has;
 * - what is still open after the limit is cut, a websocket too, so that the process ends by itself: its database and
 *   Redis connections close and nothing is killed halfway;
 * - work given to `finishBeforeStop` is waited for, no longer than the same limit. Every `OutboxProcessor` gives its
 *   cycles there, so that what it has sent is written down before the database closes.
 *
 * Nest does the rest, as before: it closes the listener, waits for the connections and only then
 * closes the database and Redis. A websocket has no end to wait for, so closing it at the stop is its
 * adapter's work; one that nobody closed is cut at the limit, and its client connects again.
 *
 * Part of `HealthModule`, so a service has it without a line of its own. It begins in `onModuleDestroy`,
 * which Nest runs in every module before the next step: work that has to be **waited for** belongs in
 * `beforeApplicationShutdown`, or it would hold the beginning of the stop back.
 */
@Injectable()
export class ServerStopService
    implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown
{
    private readonly logger = new Logger(ServerStopService.name);

    /** Answers not finished yet. Those under way when the stop begins have to learn about it too. */
    private readonly open = new Set<ServerResponse>();

    /** Every connection, a websocket included: Node's own list forgets one that was upgraded. */
    private readonly connections = new Set<Socket>();

    private isStoppingNow = false;

    private limit: NodeJS.Timeout | null = null;

    constructor(
        private readonly adapterHost: HttpAdapterHost,
        @Inject(SERVER_STOP_LIMIT_MS) private readonly limitMs: number,
    ) {}

    isStopping(): boolean {
        return this.isStoppingNow;
    }

    onApplicationBootstrap(): void {
        const server = this.server();

        // First in line, so the header is set before a handler can send its answer.
        server?.prependListener('request', (_request, response: ServerResponse) => this.follow(response));
        server?.on('connection', (socket: Socket) => {
            this.connections.add(socket);
            socket.once('close', () => this.connections.delete(socket));
        });
    }

    onModuleDestroy(): void {
        const server = this.server();

        if (!server) return;

        this.isStoppingNow = true;
        this.open.forEach((response) => this.endConnectionAfter(response));

        this.limit = setTimeout(() => {
            this.logger.warn({
                message: 'Cut what was still open at the limit',
                requests: this.open.size,
                connections: this.connections.size,
            });
            this.connections.forEach((socket) => socket.destroy());
        }, this.limitMs);
        this.limit.unref();

        this.logger.log({ message: 'Stopping; open requests are answered first', open: this.open.size });
    }

    async beforeApplicationShutdown(): Promise<void> {
        if (await workInHandEnded(this.limitMs)) return;

        this.logger.warn({ message: 'Background work outlasted the limit; it may be done again by another process' });
    }

    /** Runs once Nest has closed the server, so every connection is gone by now. */
    onApplicationShutdown(): void {
        if (!this.limit) return;

        clearTimeout(this.limit);
        this.logger.log({ message: 'Every connection is closed' });
    }

    private follow(response: ServerResponse): void {
        this.open.add(response);
        response.once('close', () => {
            this.open.delete(response);

            // An answer whose headers had left before the stop could not say that its connection ends.
            if (this.isStoppingNow) setImmediate(() => this.server()?.closeIdleConnections());
        });

        if (this.isStoppingNow) this.endConnectionAfter(response);
    }

    private endConnectionAfter(response: ServerResponse): void {
        if (!response.headersSent) response.setHeader('connection', 'close');
    }

    /** None in a process without HTTP, such as a script that boots the modules only. */
    private server(): Server | undefined {
        return (this.adapterHost.httpAdapter as HttpAdapterHost['httpAdapter'] | undefined)?.getHttpServer() as
            Server | undefined;
    }
}
