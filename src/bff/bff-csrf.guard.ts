import { type CanActivate, type ExecutionContext, Inject, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { ForbiddenActionException } from '../exception/forbidden-action.exception.js';

import { decideCsrf } from './bff-csrf.util.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { BFF_CSRF_HEADER, BFF_SESSION_MODULE_OPTIONS, SKIP_CSRF_KEY } from './bff.constant.js';

/**
 * Refuses an unsafe request that did not come from one of this BFF's own pages.
 *
 * Register it as the **first** global guard of a browser BFF, before {@link BffSessionGuard}, so a
 * forged request is refused before it costs a Redis read:
 *
 * ```ts
 * { provide: APP_GUARD, useClass: BffCsrfGuard },
 * { provide: APP_GUARD, useClass: BffSessionGuard },
 * ```
 *
 * **It applies to sign-in too**, which carries no session yet: a forged sign-in would put the
 * victim's browser into the attacker's account (login CSRF), where whatever they then type is the
 * attacker's to read. {@link decideCsrf} holds the rule and why.
 */
@Injectable()
export class BffCsrfGuard implements CanActivate {
    private readonly logger = new Logger(BffCsrfGuard.name);

    constructor(
        @Inject(BFF_SESSION_MODULE_OPTIONS) private readonly options: BffSessionModuleOptions,
        private readonly reflector: Reflector,
    ) {}

    canActivate(context: ExecutionContext): boolean {
        if (context.getType() !== 'http') {
            return true;
        }

        if (
            this.reflector.getAllAndOverride<boolean | undefined>(SKIP_CSRF_KEY, [
                context.getHandler(),
                context.getClass(),
            ])
        ) {
            return true;
        }

        const request = context.switchToHttp().getRequest<Request>();
        const header = (name: string): string | undefined => {
            const value = request.headers[name];

            return Array.isArray(value) ? value[0] : value;
        };
        const refusal = decideCsrf(
            {
                method: request.method,
                origin: header('origin'),
                referer: header('referer'),
                csrfHeader: header(BFF_CSRF_HEADER),
            },
            this.options.allowedOrigins,
        );

        if (!refusal) {
            return true;
        }

        this.logger.warn({
            message: 'Refused a request that failed the CSRF check',
            reason: refusal,
            method: request.method,
            path: request.path,
            origin: header('origin'),
        });

        throw new ForbiddenActionException('This request was not sent by this site', { reason: refusal });
    }
}
