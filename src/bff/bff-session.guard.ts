import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';

import { BffSessionService } from './bff-session.service.js';

/**
 * Requires a session on every route not marked `@Public()`, the SDK's own decorator.
 *
 * It loads the record once and leaves it on the request, so a handler's calls to
 * `BffSessionService` read Redis no more than they must. A cookie that names no session is
 * cleared on the 401, so the browser stops sending it. Redis unreachable is a 503 from the store,
 * never a pass.
 */
@Injectable()
export class BffSessionGuard implements CanActivate {
    constructor(
        private readonly sessionService: BffSessionService,
        private readonly reflector: Reflector,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        if (context.getType() !== 'http') {
            return true;
        }

        if (
            this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
                context.getHandler(),
                context.getClass(),
            ])
        ) {
            return true;
        }

        const http = context.switchToHttp();

        await this.sessionService.requireSessionClearingCookie(
            http.getRequest<Request>(),
            http.getResponse<Response>(),
        );

        return true;
    }
}
