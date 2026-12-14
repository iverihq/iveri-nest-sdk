import { HttpModule } from '@nestjs/axios';
import { type DynamicModule, type FactoryProvider, Module, type ModuleMetadata } from '@nestjs/common';

import { CorrelationIdService } from '../context/correlation-id.service.js';

import { BffCsrfGuard } from './bff-csrf.guard.js';
import { BffIdentityClient } from './bff-identity.client.js';
import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import { assertBffSessionOptions } from './bff-session-options.util.js';
import { BffSessionStore } from './bff-session-store.service.js';
import { BffSessionGuard } from './bff-session.guard.js';
import { BffSessionService } from './bff-session.service.js';
import { BffTwoFactorService } from './bff-two-factor.service.js';
import { BFF_SESSION_MODULE_OPTIONS } from './bff.constant.js';

/** How {@link BffSessionModule.forRootAsync} resolves its options. */
export interface BffSessionModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
    /** Providers the factory takes, in order — `[ConfigService]` in every real case. */
    inject?: FactoryProvider['inject'];

    // `never[]` rather than `any[]`, for the reason RedisModule records.
    useFactory: (...args: never[]) => BffSessionModuleOptions | Promise<BffSessionModuleOptions>;
}

/**
 * A browser BFF's sessions: an httpOnly cookie in the browser, the tokens in Redis.
 *
 * Needs `RedisModule` registered with a URL (it refuses to start without one) and, like every
 * service, `ContextModule` and the correlation middleware. `@Global()` for the reason
 * `ServiceTokenModule` is: one session store per process, read by every feature that calls a
 * service, and a second instance would be a second in-process single-flight map.
 *
 * The controllers are **not** registered here: a BFF lists {@link BffSessionController} (and
 * {@link BffRegistrationController} where people register themselves) in one of its own modules,
 * so the routes a BFF serves are visible in that BFF.
 */
@Module({})
export class BffSessionModule {
    static forRootAsync(options: BffSessionModuleAsyncOptions): DynamicModule {
        return {
            module: BffSessionModule,
            global: true,
            imports: [HttpModule, ...(options.imports ?? [])],
            providers: [
                {
                    provide: BFF_SESSION_MODULE_OPTIONS,
                    useFactory: async (...args: never[]) => assertBffSessionOptions(await options.useFactory(...args)),
                    inject: options.inject ?? [],
                },
                CorrelationIdService,
                BffSessionStore,
                BffIdentityClient,
                BffSessionService,
                BffTwoFactorService,
                BffSessionGuard,
                BffCsrfGuard,
            ],
            exports: [
                BFF_SESSION_MODULE_OPTIONS,
                BffSessionService,
                BffTwoFactorService,
                BffSessionStore,
                BffSessionGuard,
                BffCsrfGuard,
            ],
        };
    }
}
