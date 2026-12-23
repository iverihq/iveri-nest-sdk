import { type ApiErrorResponse, ErrorCode } from '@iveri/contracts';
import { type ArgumentsHost, BadRequestException, HttpStatus, Logger, NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { HeaderKey } from '../constant/header-key.constant.js';
import { REQUEST_CONTEXT_PROPERTY } from '../context/current-request-context.decorator.js';
import type { ErrorReportContext, ErrorReporter } from '../observability/error/error-reporter.interface.js';

import { GlobalExceptionFilter } from './global-exception.filter.js';
import { ResourceNotFoundException } from './resource-not-found.exception.js';
import { ServiceUnavailableException } from './service-unavailable.exception.js';
import { ValidationFailedException } from './validation-failed.exception.js';

const CORRELATION_ID = 'dddddddd-0000-4000-8000-000000000004';

interface Harness {
    host: ArgumentsHost;
    status: Mock;
    json: Mock;
    setHeader: Mock;
    body: () => ApiErrorResponse;
}

const buildHarness = (
    path = '/tenant/list',
    headers: Record<string, string> = { [HeaderKey.CORRELATION_ID]: CORRELATION_ID },
    originalUrl = path,
): Harness => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const setHeader = vi.fn();
    const host = {
        switchToHttp: () => ({
            getRequest: () => ({ path, originalUrl, method: 'GET', headers }),
            getResponse: () => ({ status, setHeader, headersSent: false }),
        }),
    } as unknown as ArgumentsHost;

    return { host, status, json, setHeader, body: () => json.mock.calls[0][0] as ApiErrorResponse };
};

describe('GlobalExceptionFilter', () => {
    beforeAll(() => {
        // The filter logs every exception by design; silence it so the suite output is readable.
        Logger.overrideLogger(false);
    });

    afterAll(() => {
        Logger.overrideLogger(true);
    });

    describe('DomainException', () => {
        it('renders the exception code, status and details', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch(new ResourceNotFoundException('Tenant not found', { id: 'unknown' }), harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
            expect(harness.body()).toEqual({
                success: false,
                error: {
                    code: ErrorCode.RESOURCE_NOT_FOUND,
                    message: 'Tenant not found',
                    details: { id: 'unknown' },
                    correlationId: CORRELATION_ID,
                },
                timestamp: expect.any(String) as string,
                path: '/tenant/list',
            });
        });

        it('echoes the correlation id so the caller can quote it', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch(new ValidationFailedException('nope'), harness.host);

            expect(harness.body().error.correlationId).toBe(CORRELATION_ID);
        });

        it('mints a correlation id when nothing upstream assigned one', () => {
            // A service that never registered the middleware used to answer with `""`, which a
            // caller cannot quote and support cannot search for.
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness('/tenant/list', {});

            filter.catch(new ValidationFailedException('nope'), harness.host);

            const { correlationId } = harness.body().error;
            expect(correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
            expect(harness.setHeader).toHaveBeenCalledWith(HeaderKey.CORRELATION_ID, correlationId);
        });
    });

    describe('framework exceptions', () => {
        it('lifts ValidationPipe field messages into details', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch(
                new BadRequestException(['contactId must be a UUID', 'message must be shorter']),
                harness.host,
            );

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
            expect(harness.body().error).toMatchObject({
                code: ErrorCode.VALIDATION_FAILED,
                details: { violations: ['contactId must be a UUID', 'message must be shorter'] },
            });
        });

        it('maps a plain HttpException status onto an error code', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch(new NotFoundException('Route not found'), harness.host);

            expect(harness.body().error.code).toBe(ErrorCode.RESOURCE_NOT_FOUND);
            expect(harness.body().error.message).toBe('Route not found');
        });
    });

    describe('a route that does not exist', () => {
        it('names the address without what somebody searched for, in the answer and in the log', () => {
            const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
            const address = '/api/v1/people?search=Nino&page=2';
            const harness = buildHarness('/v1/people', undefined, address);

            new GlobalExceptionFilter().catch(new NotFoundException(`Cannot GET ${address}`), harness.host);

            expect(harness.body().error.message).toBe('Cannot GET /api/v1/people');
            expect(warn).toHaveBeenCalledOnce();
            expect(JSON.stringify(warn.mock.calls)).not.toContain('Nino');
            warn.mockRestore();
        });
    });

    describe('a path that holds a secret', () => {
        const path = (value: string): string => value.replace(/(\/invitations\/)[^/]+/, '$1[code]');

        it('hides it where no route matched, though the framework leaves the prefix out of `path` there', () => {
            const rule = (value: string): string => value.replace(/^(\/api\/v1\/invitations\/)[^/]+/, '$1[code]');
            const log = vi.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
            const harness = buildHarness('/v1/invitations/s3cret/x', undefined, '/api/v1/invitations/s3cret/x?a=1');

            new GlobalExceptionFilter({ path: rule }).catch(
                new NotFoundException('Cannot GET /api/v1/invitations/s3cret/x'),
                harness.host,
            );

            expect(log.mock.calls[0][0]).toMatchObject({ path: '/api/v1/invitations/[code]/x' });
            expect(JSON.stringify(log.mock.calls)).not.toContain('s3cret');
            log.mockRestore();
        });

        it.each([
            ['refused', new ResourceNotFoundException('Invitation not found'), 'warn' as const],
            ['without a route', new NotFoundException('Cannot GET /api/v1/invitations/s3cret'), 'warn' as const],
            ['failed', new Error('connection lost'), 'error' as const],
        ])('hides it in the log of a request that is %s', (_label, exception, level) => {
            const log = vi.spyOn(Logger.prototype, level).mockReturnValue(undefined);
            const harness = buildHarness('/v1/invitations/s3cret', undefined, '/api/v1/invitations/s3cret?from=mail');

            new GlobalExceptionFilter({ path }).catch(exception, harness.host);

            expect(log).toHaveBeenCalledOnce();
            expect(log.mock.calls[0][0]).toMatchObject({ path: '/api/v1/invitations/[code]' });
            expect(JSON.stringify(log.mock.calls)).not.toContain('s3cret');
            log.mockRestore();
        });
    });

    describe('Postgres driver errors', () => {
        it('maps a unique violation to a 409 rather than a 500', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch({ driverError: { code: '23505', constraint: 'uq_tenant_slug' } }, harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
            expect(harness.body().error).toMatchObject({
                code: ErrorCode.RESOURCE_ALREADY_EXISTS,
                details: { constraint: 'uq_tenant_slug' },
            });
        });

        it('maps a foreign key violation to a 409', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch({ code: '23503', constraint: 'fk_membership_tenant' }, harness.host);

            expect(harness.body().error.code).toBe(ErrorCode.RESOURCE_CONFLICT);
        });

        it('leaves an unrecognised SQLSTATE as a 500 instead of guessing', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch({ code: '42P01' }, harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
            expect(harness.body().error.code).toBe(ErrorCode.INTERNAL_ERROR);
        });
    });

    describe('unexpected failures', () => {
        it('replaces the real message with a generic one by default', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch(new Error('connect ECONNREFUSED 10.0.3.14:5432 for user iveri_app'), harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
            expect(harness.body().error.message).toBe('An unexpected error occurred');
            expect(harness.body().error.details).toBeUndefined();
        });

        it('exposes the message and stack only when explicitly opted in', () => {
            const filter = new GlobalExceptionFilter({ exposeInternalErrors: true });
            const harness = buildHarness();

            filter.catch(new Error('connect ECONNREFUSED'), harness.host);

            expect(harness.body().error.message).toBe('connect ECONNREFUSED');
            expect(harness.body().error.details).toHaveProperty('stack');
        });

        it('handles a thrown non-Error without crashing the filter', () => {
            const filter = new GlobalExceptionFilter();
            const harness = buildHarness();

            filter.catch('something threw a string', harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
            expect(harness.body().error.message).toBe('An unexpected error occurred');
        });
    });

    describe('error reporting', () => {
        interface Captured {
            exception: unknown;
            context?: ErrorReportContext;
        }

        const stubReporter = (isEnabled = true): ErrorReporter & { captured: Captured[] } => {
            const captured: Captured[] = [];

            return {
                captured,
                isEnabled: () => isEnabled,
                capture: (exception: unknown, context?: ErrorReportContext): void => {
                    captured.push({ exception, context });
                },
            };
        };

        /** A harness whose request also carries a matched route and a resolved tenant. */
        const buildRequestHarness = (
            path = '/api/v1/captures/6f1c1a5e-0b6a-4c6e-9d1f-4a2b7c8d9e01',
            route: string | undefined = '/api/v1/captures/:captureId',
        ): Harness => {
            const json = vi.fn();
            const status = vi.fn().mockReturnValue({ json });
            const setHeader = vi.fn();
            const host = {
                switchToHttp: () => ({
                    getRequest: () => ({
                        path,
                        method: 'GET',
                        baseUrl: '',
                        ...(route ? { route: { path: route } } : {}),
                        headers: { [HeaderKey.CORRELATION_ID]: CORRELATION_ID },
                        [REQUEST_CONTEXT_PROPERTY]: { tenantId: 'aaaaaaaa-0000-4000-8000-000000000001' },
                    }),
                    getResponse: () => ({ status, setHeader, headersSent: false }),
                }),
            } as unknown as ArgumentsHost;

            return { host, status, json, setHeader, body: () => json.mock.calls[0][0] as ApiErrorResponse };
        };

        it('reports an unexpected failure', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new Error('boom'), buildRequestHarness().host);

            expect(reporter.captured).toHaveLength(1);
            expect(reporter.captured[0].exception).toBeInstanceOf(Error);
        });

        it('reports a 5xx domain exception', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new ServiceUnavailableException('Upstream is down'), buildRequestHarness().host);

            expect(reporter.captured).toHaveLength(1);
        });

        it('does not report a 4xx', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new ValidationFailedException('Bad input'), buildRequestHarness().host);
            filter.catch(new ResourceNotFoundException('Missing'), buildRequestHarness().host);

            // A 4xx is the caller getting it wrong and the system saying so correctly. Capturing
            // every typed domain exception buries the one real bug under a week of these.
            expect(reporter.captured).toHaveLength(0);
        });

        it('does not report a failing health probe', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new ServiceUnavailableException('database down'), buildRequestHarness('/health/ready').host);

            // A readiness probe answers 503 for as long as the dependency is down. Reporting
            // each one turns a single outage into thousands of identical events.
            expect(reporter.captured).toHaveLength(0);
        });

        it('reports the route pattern and never the resolved URL', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new Error('boom'), buildRequestHarness().host);

            // conduit-api's ingress URL contains the endpoint's credential, and this value
            // leaves the machine.
            expect(reporter.captured[0].context?.route).toBe('/api/v1/captures/:captureId');
        });

        it('reports the correlation id and tenant', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new Error('boom'), buildRequestHarness().host);

            expect(reporter.captured[0].context).toMatchObject({
                correlationId: CORRELATION_ID,
                tenantId: 'aaaaaaaa-0000-4000-8000-000000000001',
                method: 'GET',
            });
        });

        it('reports without a tenant when the request failed before the guard resolved one', () => {
            const reporter = stubReporter();
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new Error('boom'), buildHarness().host);

            expect(reporter.captured).toHaveLength(1);
            expect(reporter.captured[0].context?.tenantId).toBeUndefined();
        });

        it('does nothing when the reporter is disabled', () => {
            const reporter = stubReporter(false);
            const filter = new GlobalExceptionFilter({ reporter });

            filter.catch(new Error('boom'), buildRequestHarness().host);

            expect(reporter.captured).toHaveLength(0);
        });

        it('still renders the response when no reporter is configured', () => {
            // Every service registered this filter before the reporter existed; a missing one
            // must change nothing at all.
            const filter = new GlobalExceptionFilter();
            const harness = buildRequestHarness();

            filter.catch(new Error('boom'), harness.host);

            expect(harness.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
        });
    });
});
