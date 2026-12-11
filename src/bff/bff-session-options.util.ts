import type { BffSessionModuleOptions } from './bff-session-module-options.interface.js';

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

    if (options.refresh.waitMs <= 0) {
        problems.push('refresh.waitMs must be positive');
    }

    if (problems.length > 0) {
        throw new Error(`BffSessionModule is misconfigured:\n- ${problems.join('\n- ')}`);
    }

    return options;
};
