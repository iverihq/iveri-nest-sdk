import { ErrorCode, type Maybe } from '@iveri/contracts';
import type { HttpStatus } from '@nestjs/common';

import { DomainException } from '../exception/domain.exception.js';

const KNOWN_CODES = new Set<string>(Object.values(ErrorCode));

const CODE_FOR_STATUS: Record<number, ErrorCode> = {
    400: ErrorCode.VALIDATION_FAILED,
    401: ErrorCode.UNAUTHENTICATED,
    403: ErrorCode.FORBIDDEN,
    404: ErrorCode.RESOURCE_NOT_FOUND,
    409: ErrorCode.RESOURCE_CONFLICT,
    413: ErrorCode.PAYLOAD_TOO_LARGE,
    422: ErrorCode.UNPROCESSABLE_ENTITY,
    429: ErrorCode.RATE_LIMIT_EXCEEDED,
};

/**
 * A 4xx from a service behind the BFF, relayed to the browser as that service said it.
 *
 * **The refusal is the product's answer and the browser needs all of it**: a sign-in form branches
 * on `details.reason` (`password-incorrect`, `not-self-registered`), and every product client maps
 * its refusal enum from the same field. Re-wording it in the BFF would put a second author on
 * every sentence a person reads.
 *
 * Only a 4xx is relayed. A 5xx is the BFF's dependency failing, which the browser hears as a 502
 * or 503 from the BFF itself, never with another service's internals in it.
 */
export class UpstreamRefusalException extends DomainException {
    readonly code: ErrorCode;
    readonly status: HttpStatus;

    constructor(status: number, code: ErrorCode, message: string, details?: Maybe<Record<string, unknown>>) {
        super(message, details);
        this.status = status;
        this.code = code;
    }

    /**
     * Builds the exception from a status and whatever body came with it.
     *
     * The body is narrowed, never cast: a 4xx from a proxy in between is HTML, and a code the
     * contracts do not know falls back to the one the status implies.
     */
    static fromResponse(status: number, body: unknown): UpstreamRefusalException {
        const error = readErrorBody(body);
        const code =
            error?.code !== undefined && KNOWN_CODES.has(error.code)
                ? (error.code as ErrorCode)
                : (CODE_FOR_STATUS[status] ?? ErrorCode.VALIDATION_FAILED);

        return new UpstreamRefusalException(status, code, error?.message ?? 'The request was refused', error?.details);
    }
}

interface ReadErrorBody {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
}

const readErrorBody = (body: unknown): Maybe<ReadErrorBody> => {
    if (typeof body !== 'object' || body === null) {
        return null;
    }

    const error = (body as { error?: unknown }).error;

    if (typeof error !== 'object' || error === null) {
        return null;
    }

    const { code, message, details } = error as Record<string, unknown>;

    return {
        code: typeof code === 'string' ? code : undefined,
        message: typeof message === 'string' ? message : undefined,
        details:
            typeof details === 'object' && details !== null && !Array.isArray(details)
                ? (details as Record<string, unknown>)
                : undefined,
    };
};
