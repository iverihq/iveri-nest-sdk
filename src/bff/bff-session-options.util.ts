import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';
import {
    BFF_DEFAULT_REFRESH_IDENTITY_TIMEOUT_MS,
    BFF_MAX_REFRESH_IDENTITY_TIMEOUT_MS,
    BFF_REFRESH_LOCK_MARGIN_MS,
} from './bff.constant.js';

/** How long identity may take to answer a refresh; never less than any other call to it. */
export const refreshIdentityTimeoutMs = (options: BffSessionModuleOptions): number =>
    options.refresh.identityTimeoutMs ?? Math.max(options.identityTimeoutMs, BFF_DEFAULT_REFRESH_IDENTITY_TIMEOUT_MS);

/** How long the refresh lock lives: always past the refresh it guards, whatever `lockTtlMs` says. */
export const refreshLockTtlMs = (options: BffSessionModuleOptions): number =>
    Math.max(options.refresh.lockTtlMs, refreshIdentityTimeoutMs(options) + BFF_REFRESH_LOCK_MARGIN_MS);

/**
 * Refuses options that would make the session module quietly unsafe or quietly broken.
 *
 * Thrown at startup rather than discovered on the first sign-in: each of these is a configuration
 * mistake, and a BFF that boots with one looks healthy until a person meets it.
 */
export const assertBffSessionOptions = (options: BffSessionModuleOptions): BffSessionModuleOptions => {
    const problems: string[] = [];

    if (!/^[a-z0-9][a-z0-9-]*$/.test(options.namespace)) {
        problems.push('namespace must be lowercase letters, digits and dashes, e.g. gym-web-bff');
    }

    if (!options.identityApiUrl) {
        problems.push('identityApiUrl is required');
    }

    if (!/^[A-Za-z0-9_-]+$/.test(options.cookie.name)) {
        problems.push('cookie.name may hold only letters, digits, "_" and "-"');
    }

    if (options.cookie.name.startsWith('__Host-') && !options.cookie.secure) {
        problems.push('a __Host- cookie must be Secure; browsers drop it otherwise');
    }

    if (options.allowedOrigins.length === 0) {
        problems.push('allowedOrigins must name at least one origin; an empty CSRF allowlist refuses every request');
    }

    for (const origin of options.allowedOrigins) {
        if (origin === '*' || origin.endsWith('/')) {
            problems.push(`allowedOrigins holds "${origin}": write each origin exactly, with no path or wildcard`);
        }
    }

    if (options.sessionTtlSeconds <= 0) {
        problems.push('sessionTtlSeconds must be positive');
    }

    if (options.refresh.lockTtlMs <= options.identityTimeoutMs) {
        // See BffRefreshOptions.lockTtlMs: a lock that expires mid-refresh lets a second replica
        // replay the refresh token, and identity then revokes every token the person holds.
        problems.push('refresh.lockTtlMs must exceed identityTimeoutMs');
    }

    if (options.refresh.identityTimeoutMs !== undefined) {
        if (options.refresh.identityTimeoutMs < options.identityTimeoutMs) {
            problems.push('refresh.identityTimeoutMs must not be below identityTimeoutMs');
        }

        if (options.refresh.identityTimeoutMs > BFF_MAX_REFRESH_IDENTITY_TIMEOUT_MS) {
            problems.push(`refresh.identityTimeoutMs must be at most ${BFF_MAX_REFRESH_IDENTITY_TIMEOUT_MS}`);
        }
    }

    if (options.refresh.waitMs <= 0) {
        problems.push('refresh.waitMs must be positive');
    }

    if (problems.length > 0) {
        throw new Error(`BffSessionModule is misconfigured:\n- ${problems.join('\n- ')}`);
    }

    return options;
};
