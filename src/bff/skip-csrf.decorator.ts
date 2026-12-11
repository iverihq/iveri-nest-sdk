import { SetMetadata } from '@nestjs/common';

import { SKIP_CSRF_KEY } from './bff.constant.js';

/**
 * Exempts a route from {@link BffCsrfGuard}.
 *
 * For a route no browser calls with the session cookie, such as a provider's webhook. Never for a
 * route a signed-in page posts to: the exemption is the hole the guard exists to close.
 */
export const SkipCsrf = (): MethodDecorator & ClassDecorator => SetMetadata(SKIP_CSRF_KEY, true);
